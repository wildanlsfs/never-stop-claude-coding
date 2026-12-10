import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface UsageStats {
  model: string;
  /** Tokens in the context window right now (last request: fresh + cached input). */
  context: number;
  /** Size of the context window used for the percentage. */
  window: number;
  turns: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Transcript id (file name without .jsonl). */
  tid: string;
  /** false while totals are still being counted in the background (context is already right). */
  complete: boolean;
}

interface Entry {
  offset: number; // bytes fully consumed (always ends on a newline)
  turns: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  pendingId: string;
  pending: any; // usage of the message currently being streamed (written several times under one id)
  model: string;
  context: number;
  peak: number;
  busy: boolean;
}

const entries = new Map<string, Entry>();
// Background counting runs one file at a time, after the HTTP response has gone out.
const queue: (() => Promise<void>)[] = [];
let draining = false;
function enqueue(job: () => Promise<void>) {
  queue.push(job);
  if (draining) return;
  draining = true;
  setTimeout(async () => {
    while (queue.length) await queue.shift()!().catch(() => {});
    draining = false;
  }, 0);
}
const TAIL = 768 * 1024;
const CHUNK = 192 * 1024;

const ctxOf = (u: any) => (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);

function windowFor(model: string, peak: number): number {
  return /\[1m\]|-1m\b/i.test(model) || peak > 200_000 ? 1_000_000 : 200_000;
}

function blank(): Entry {
  return { offset: 0, turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, pendingId: '', pending: null, model: '', context: 0, peak: 0, busy: false };
}

function flush(e: Entry) {
  if (!e.pending) return;
  e.turns++;
  e.input += e.pending.input_tokens ?? 0;
  e.output += e.pending.output_tokens ?? 0;
  e.cacheRead += e.pending.cache_read_input_tokens ?? 0;
  e.cacheWrite += e.pending.cache_creation_input_tokens ?? 0;
  e.pending = null;
  e.pendingId = '';
}

function feed(e: Entry, line: string) {
  if (!line.includes('"usage"') || !line.includes('"assistant"')) return;
  let j: any;
  try {
    j = JSON.parse(line);
  } catch {
    return;
  }
  const m = j?.message;
  if (j?.type !== 'assistant' || !m?.usage || m.model === '<synthetic>') return;
  const id = m.id ?? j.uuid ?? '';
  if (e.pending && id !== e.pendingId) flush(e);
  e.pendingId = id;
  e.pending = m.usage;
  e.model = m.model || e.model;
  e.context = ctxOf(m.usage);
  if (e.context > e.peak) e.peak = e.context;
}

/** Newest usage line near the end of the file: enough to show the current context right away. */
function readTail(file: string, size: number): Pick<Entry, 'model' | 'context' | 'peak'> | null {
  const fd = fs.openSync(file, 'r');
  try {
    const start = Math.max(0, size - TAIL);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift(); // first line may be cut in half
    const probe = blank();
    for (const l of lines) feed(probe, l);
    return probe.model ? { model: probe.model, context: probe.context, peak: probe.peak } : null;
  } finally {
    fs.closeSync(fd);
  }
}

/** Count totals from `offset` onward in chunks, yielding to the event loop between chunks. */
async function catchUp(file: string, e: Entry) {
  if (e.busy) return;
  e.busy = true;
  try {
    const size = fs.statSync(file).size;
    if (size < e.offset) Object.assign(e, blank(), { busy: true }); // file was rewritten
    const fd = fs.openSync(file, 'r');
    try {
      let rest = '';
      while (e.offset < size) {
        const buf = Buffer.alloc(Math.min(CHUNK, size - e.offset));
        const n = fs.readSync(fd, buf, 0, buf.length, e.offset);
        if (!n) break;
        const text = rest + buf.toString('utf8', 0, n);
        const cut = text.lastIndexOf('\n');
        if (cut < 0) {
          rest = text; // no newline yet: keep reading
          e.offset += n;
          continue;
        }
        const complete = text.slice(0, cut);
        // advance only past whole lines so a half-written last line is re-read next time
        e.offset += n - Buffer.byteLength(text.slice(cut + 1));
        rest = '';
        for (const l of complete.split('\n')) feed(e, l);
        await new Promise((r) => setImmediate(r));
      }
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    e.busy = false;
  }
}

/** Token statistics for a transcript. Never waits for a full scan: returns what is known now and counts in the background. */
export function usageOf(file: string | null): UsageStats | null {
  if (!file) return null;
  try {
    const size = fs.statSync(file).size;
    let e = entries.get(file);
    if (!e) entries.set(file, (e = blank()));
    if (e.offset < size && !e.busy) {
      e.busy = true; // reserved until the queued job runs
      enqueue(async () => {
        e!.busy = false;
        await catchUp(file, e!);
      });
    }
    const tail = e.model ? null : readTail(file, size); // nothing counted yet: use the tail for context
    const model = e.model || tail?.model || '';
    if (!model) return null;
    const context = e.model ? e.context : tail!.context;
    const peak = Math.max(e.peak, tail?.peak ?? 0);
    const pend = e.pending;
    return {
      model,
      context,
      window: windowFor(model, peak),
      turns: e.turns + (pend ? 1 : 0),
      input: e.input + (pend?.input_tokens ?? 0),
      output: e.output + (pend?.output_tokens ?? 0),
      cacheRead: e.cacheRead + (pend?.cache_read_input_tokens ?? 0),
      cacheWrite: e.cacheWrite + (pend?.cache_creation_input_tokens ?? 0),
      tid: file.replace(/^.*\//, '').replace(/\.jsonl$/, ''),
      complete: e.offset >= size,
    };
  } catch {
    return null;
  }
}

export interface AccountUsage {
  /** Seconds since the status line last refreshed the numbers. */
  age: number;
  fiveHour: { pct: number; resetsAt: number } | null;
  sevenDay: { pct: number; resetsAt: number } | null;
}

/** Subscription quota as cached by the Claude Code status line (null on API-key logins or when never written). */
export function accountUsage(): AccountUsage | null {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'state', 'usage.json'), 'utf8'));
    const win = (w: any) => (w && typeof w.used_percentage === 'number' ? { pct: w.used_percentage, resetsAt: Number(w.resets_at) * 1000 || 0 } : null);
    const fiveHour = win(d.rate_limits?.five_hour);
    const sevenDay = win(d.rate_limits?.seven_day);
    if (!fiveHour && !sevenDay) return null;
    return { age: Math.max(0, Math.round(Date.now() / 1000 - (Number(d.ts) || 0))), fiveHour, sevenDay };
  } catch {
    return null;
  }
}
