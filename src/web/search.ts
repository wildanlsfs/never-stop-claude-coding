import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

export interface SearchHit {
  id: string;
  cwd: string;
  title: string;
  mtime: number;
  snippet: string;
  hits: number;
}

interface Doc {
  id: string;
  file: string;
  cwd: string;
  title: string;
  mtime: number;
  offset: number; // bytes already indexed
  text: string; // user + assistant text, original case
  lower: string; // lowercased copy for matching
}

const MAX_MSG = 1500;
const MAX_DOC = 150_000;
const AUTOMATED = /^Condense the tool payload|^You are a Claude-Mem|^<observed_from/i;

/** Pull plain conversation text out of one transcript line (user/assistant text only; no tool I/O). */
export function extractText(line: string): { role: 'user' | 'assistant'; text: string; cwd?: string } | null {
  if (!(line.includes('"type":"user"') || line.includes('"type":"assistant"'))) return null;
  let j: any;
  try {
    j = JSON.parse(line);
  } catch {
    return null;
  }
  if ((j.type !== 'user' && j.type !== 'assistant') || j.isSidechain || j.isMeta) return null;
  const c = j.message?.content;
  const parts: string[] = [];
  if (typeof c === 'string') parts.push(c);
  else if (Array.isArray(c)) for (const p of c) if (p?.type === 'text' && typeof p.text === 'string') parts.push(p.text);
  const text = parts.join('\n').trim();
  if (!text || text.startsWith('<')) return null;
  return { role: j.type, text: text.slice(0, MAX_MSG), cwd: typeof j.cwd === 'string' ? j.cwd : undefined };
}

export function makeSnippet(text: string, terms: string[], radius = 70): string {
  const lower = text.toLowerCase();
  let at = -1;
  for (const t of terms) {
    const i = lower.indexOf(t);
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  if (at < 0) return text.slice(0, radius * 2).replace(/\s+/g, ' ');
  const from = Math.max(0, at - radius);
  const to = Math.min(text.length, at + radius + terms[0].length);
  return (from > 0 ? '…' : '') + text.slice(from, to).replace(/\s+/g, ' ') + (to < text.length ? '…' : '');
}

export function parseQuery(q: string): string[] {
  return q.toLowerCase().split(/\s+/).map((t) => t.trim()).filter((t) => t.length >= 2).slice(0, 6);
}

export class HistoryIndex {
  private docs = new Map<string, Doc>();
  private running = false;
  private lastRefresh = 0;
  total = 0;
  done = 0;
  ready = false;
  constructor(private root = path.join(os.homedir(), '.claude', 'projects')) {}

  /** Bring the index up to date. Reads only bytes appended since last time. Never throws. */
  async refresh(force = false): Promise<void> {
    if (this.running || (!force && Date.now() - this.lastRefresh < 20_000)) return;
    this.running = true;
    try {
      const files: { file: string; id: string; size: number; mtime: number }[] = [];
      for (const dir of safeReaddir(this.root)) {
        const d = path.join(this.root, dir);
        for (const f of safeReaddir(d)) {
          if (!f.endsWith('.jsonl')) continue;
          try {
            const st = fs.statSync(path.join(d, f));
            files.push({ file: path.join(d, f), id: f.slice(0, -6), size: st.size, mtime: st.mtimeMs });
          } catch {
            // vanished
          }
        }
      }
      const live = new Set(files.map((f) => f.id));
      for (const id of this.docs.keys()) if (!live.has(id)) this.docs.delete(id);
      const todo = files.filter((f) => (this.docs.get(f.id)?.offset ?? 0) !== f.size);
      if (!this.ready) {
        this.total = todo.length;
        this.done = 0;
      }
      todo.sort((a, b) => b.mtime - a.mtime); // newest first, so recent chats become searchable early
      for (const f of todo) {
        await this.indexFile(f.file, f.id, f.size, f.mtime);
        if (!this.ready) this.done++;
        await new Promise((r) => setImmediate(r)); // keep the server responsive
      }
      this.ready = true;
    } finally {
      this.lastRefresh = Date.now();
      this.running = false;
    }
  }

  private async indexFile(file: string, id: string, size: number, mtime: number) {
    let d = this.docs.get(id);
    if (!d || size < d.offset) d = { id, file, cwd: '', title: '', mtime, offset: 0, text: '', lower: '' };
    d.mtime = mtime;
    if (size === d.offset) return;
    let added = '';
    let consumed = d.offset;
    const stream = fs.createReadStream(file, { start: d.offset, encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        consumed += Buffer.byteLength(line) + 1;
        const m = extractText(line);
        if (!m) {
          if (!d.cwd) d.cwd = quickCwd(line) || d.cwd;
          continue;
        }
        if (!d.cwd && m.cwd) d.cwd = m.cwd;
        if (!d.title && m.role === 'user') d.title = m.text.slice(0, 100);
        if (d.text.length + added.length < MAX_DOC) added += (m.role === 'user' ? '» ' : '') + m.text + '\n';
      }
    } catch {
      return;
    } finally {
      rl.close();
      stream.destroy();
    }
    d.offset = Math.min(consumed, size);
    d.text += added;
    d.lower = d.text.toLowerCase();
    this.docs.set(id, d);
  }

  search(q: string, hidden: string[] = [], limit = 40): SearchHit[] {
    const terms = parseQuery(q);
    if (!terms.length) return [];
    const skip = new Set(hidden);
    const out: (SearchHit & { score: number })[] = [];
    for (const d of this.docs.values()) {
      if (skip.has(d.id) || !d.cwd || !d.title || AUTOMATED.test(d.title)) continue;
      const lowTitle = d.title.toLowerCase();
      const lowCwd = path.basename(d.cwd).toLowerCase();
      let score = 0;
      let hits = 0;
      let ok = true;
      for (const t of terms) {
        const inBody = countOf(d.lower, t, 50);
        const inTitle = lowTitle.includes(t);
        const inCwd = lowCwd.includes(t);
        if (!inBody && !inTitle && !inCwd) {
          ok = false;
          break;
        }
        hits += inBody;
        score += inBody + (inTitle ? 25 : 0) + (inCwd ? 10 : 0);
      }
      if (!ok) continue;
      const first = d.lower.indexOf(terms[0]);
      const para = first >= 0 ? d.text.slice(Math.max(0, first - 300), first + 400) : d.title;
      out.push({ id: d.id, cwd: d.cwd, title: d.title, mtime: d.mtime, snippet: makeSnippet(para, terms), hits, score: score + d.mtime / 1e13 });
    }
    return out.sort((a, b) => b.score - a.score).slice(0, limit).map(({ score: _s, ...r }) => r);
  }

  stats() {
    return { ready: this.ready, indexed: this.docs.size, done: this.done, total: this.total };
  }
}

function countOf(hay: string, needle: string, cap: number): number {
  let n = 0;
  let i = hay.indexOf(needle);
  while (i >= 0 && n < cap) {
    n++;
    i = hay.indexOf(needle, i + needle.length);
  }
  return n;
}
function quickCwd(line: string): string {
  const m = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(line);
  if (!m) return '';
  try {
    return JSON.parse(`"${m[1]}"`);
  } catch {
    return '';
  }
}
function safeReaddir(p: string): string[] {
  try {
    return fs.readdirSync(p);
  } catch {
    return [];
  }
}
