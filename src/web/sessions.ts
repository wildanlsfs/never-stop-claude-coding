import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

export type PaneStatus = 'working' | 'waiting' | 'idle';

export interface LiveSession {
  id: string;
  status: PaneStatus;
  cwd: string;
  created: number;
  activity: number;
  cid: string;
  rid: string;
}

export interface HistorySession {
  id: string;
  cwd: string;
  title: string;
  mtime: number;
}

const PREFIX = 'nscc-';
const SAFE_ID = /^[A-Za-z0-9_-]+$/;

function tmux(args: string[]): string {
  // -u: force UTF-8 so tmux does not mangle separators when run without a locale (launchd).
  return execFileSync('tmux', ['-u', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** A numbered menu with the ❯ cursor on ANY row (e.g. /model starts on the current model) plus its key hint. */
export function isMenuScreen(tail: string): boolean {
  return /^\s*❯\s+\d+[.)]\s+\S/m.test(tail) && /esc to (cancel|exit|go back)|enter to (confirm|save|select|submit)/i.test(tail);
}

/** Heuristic: look at the last visible lines of the pane to guess what Claude Code is doing. */
/** Claude Code's first-run dialogs ("trust this folder?", "new MCP server found"): their default is NOT "yes". */
const TRUST_RE = /Is this a project you created or one you trust|Yes, I trust this folder|New MCP server[s]? found in this project|Use this (and all future )?MCP server|Continue without using this MCP server/i;
export function trustPromptShowing(id: string): boolean {
  try {
    return TRUST_RE.test(tmux(['capture-pane', '-p', '-t', PREFIX + id]));
  } catch {
    return false;
  }
}

function paneStatus(id: string): PaneStatus {
  try {
    const tail = tmux(['capture-pane', '-p', '-t', PREFIX + id])
      .split('\n')
      .filter((l) => l.trim())
      .slice(-14)
      .join('\n');
    if (/esc to interrupt/i.test(tail)) return 'working';
    if (TRUST_RE.test(tail) || isMenuScreen(tail)) return 'waiting';
    if (/Do you want to|\(y\/n\)|\[Y\/n\]|❯ 1\. |Allow .*\?/i.test(tail)) return 'waiting';
  } catch {
    // pane gone
  }
  return 'idle';
}

export function listLive(): LiveSession[] {
  try {
    // '|' is printable (tmux rewrites tabs/control chars); cwd may contain it, so split from both ends.
    const out = tmux(['list-sessions', '-F', '#{session_name}|#{session_created}|#{session_activity}|#{@cid}|#{@rid}|#{session_path}']);
    return out
      .split('\n')
      .filter((l) => l.startsWith(PREFIX))
      .map((l) => {
        const [name, created, activity, cid, rid, ...rest] = l.split('|');
        const id = name.slice(PREFIX.length);
        return { id, status: paneStatus(id), cwd: rest.join('|'), created: +created * 1000, activity: +activity * 1000, cid, rid };
      });
  } catch {
    return []; // no tmux server running yet
  }
}

export function sessionExists(id: string): boolean {
  return SAFE_ID.test(id) && listLive().some((s) => s.id === id);
}

export function createSession(cwd: string, cliPath: string, resumeId?: string): string {
  if (resumeId && !SAFE_ID.test(resumeId)) throw new Error('invalid resume id');
  const id = Math.random().toString(36).slice(2, 8);
  const cid = resumeId ? '' : crypto.randomUUID();
  const cmd = [process.execPath, cliPath, ...(resumeId ? ['--resume', resumeId] : ['--session-id', cid])]
    .map((a) => `'${a.replace(/'/g, `'\\''`)}'`)
    .join(' ');
  // Larger scrollback for this session only: bump the global default, create, then restore it.
  let prevLimit = '';
  try {
    prevLimit = tmux(['show-options', '-gv', 'history-limit']).trim();
    tmux(['set-option', '-g', 'history-limit', '30000']);
  } catch {
    // no server yet; the new-session below starts one
  }
  try {
    tmux(['new-session', '-d', '-s', PREFIX + id, '-c', cwd, '-x', '120', '-y', '32', cmd]);
  } finally {
    if (prevLimit) {
      try {
        tmux(['set-option', '-g', 'history-limit', prevLimit]);
      } catch {
        // ignore
      }
    }
  }
  tmux(['set-option', '-t', PREFIX + id, 'status', 'off']);
  if (cid) tmux(['set-option', '-t', PREFIX + id, '@cid', cid]);
  if (resumeId) tmux(['set-option', '-t', PREFIX + id, '@rid', resumeId]);
  tmux(['set-option', '-t', PREFIX + id, 'mouse', 'on']);
  return id;
}

export function killSession(id: string): void {
  if (!SAFE_ID.test(id)) throw new Error('invalid id');
  tmux(['kill-session', '-t', PREFIX + id]);
}

export function attachArgs(id: string): string[] {
  return ['attach-session', '-t', PREFIX + id];
}

async function readMeta(file: string): Promise<{ cwd: string; title: string }> {
  let cwd = '';
  let title = '';
  const stream = fs.createReadStream(file, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream });
  let n = 0;
  for await (const line of rl) {
    if (++n > 60) break;
    try {
      const j = JSON.parse(line);
      if (!cwd && typeof j.cwd === 'string') cwd = j.cwd;
      if (!title && j.type === 'user') {
        const c = j.message?.content;
        const text = typeof c === 'string' ? c : Array.isArray(c) ? c.find((p: any) => p.type === 'text')?.text : '';
        if (text && !text.startsWith('<')) title = text.slice(0, 100);
      }
      if (cwd && title) break;
    } catch {
      // skip malformed line
    }
  }
  rl.close();
  stream.destroy();
  return { cwd, title };
}

export async function listHistory(hidden: string[] = [], limit = 60): Promise<HistorySession[]> {
  const root = path.join(os.homedir(), '.claude', 'projects');
  const files: { file: string; mtime: number }[] = [];
  try {
    for (const dir of fs.readdirSync(root)) {
      const d = path.join(root, dir);
      if (!fs.statSync(d).isDirectory()) continue;
      for (const f of fs.readdirSync(d)) {
        if (f.endsWith('.jsonl')) files.push({ file: path.join(d, f), mtime: fs.statSync(path.join(d, f)).mtimeMs });
      }
    }
  } catch {
    return [];
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const out: HistorySession[] = [];
  const skip = new Set(hidden);
  for (const { file, mtime } of files) {
    if (out.length >= limit) break;
    if (skip.has(path.basename(file, '.jsonl'))) continue;
    const meta = await readMeta(file);
    // Skip automated sessions (claude-mem observers etc.), empty ones, and ones whose folder is gone.
    if (!meta.cwd || !meta.title || /^Condense the tool payload|^You are a Claude-Mem|^<observed_from/i.test(meta.title) || !fs.existsSync(meta.cwd)) continue;
    out.push({ id: path.basename(file, '.jsonl'), cwd: meta.cwd, title: meta.title, mtime });
  }
  return out;
}

/** Transcript file of a history entry (any project folder), or null. */
export function historyFile(tid: string): string | null {
  if (!SAFE_ID.test(tid)) return null;
  const root = path.join(os.homedir(), '.claude', 'projects');
  try {
    for (const d of fs.readdirSync(root)) {
      const f = path.join(root, d, tid + '.jsonl');
      if (fs.existsSync(f)) return f;
    }
  } catch {
    // no projects yet
  }
  return null;
}

export function capture(id: string, lines = 400): string {
  if (!SAFE_ID.test(id)) throw new Error('invalid id');
  return tmux(['capture-pane', '-p', '-J', '-S', `-${lines}`, '-t', PREFIX + id]);
}

/** Leave tmux copy-mode (scrollback) so the view jumps back to the live bottom. */
export function exitCopyMode(id: string): void {
  if (!SAFE_ID.test(id)) throw new Error('invalid id');
  try {
    tmux(['copy-mode', '-q', '-t', PREFIX + id]);
  } catch {
    // not in copy-mode
  }
}

// ---------- chat: transcript + input ----------
export interface ChatBlock {
  t: 'text' | 'tool' | 'result' | 'image' | 'local' | 'compact';
  text?: string;
  name?: string;
  summary?: string;
  old?: string;
  new?: string;
  err?: boolean;
}
export interface ChatMsg {
  id: string;
  role: 'user' | 'assistant';
  ts: string;
  blocks: ChatBlock[];
  /** User message waiting in Claude Code's queue (sent while it was busy). */
  queued?: boolean;
  /** The queued message was withdrawn before delivery. */
  cancel?: boolean;
}

function sessionInfo(id: string) {
  const raw = tmux(['display-message', '-p', '-t', PREFIX + id, '#{session_created}|#{session_path}']).trim();
  const bar = raw.indexOf('|');
  const out = [raw.slice(bar + 1), raw.slice(0, bar)]; // [cwd, created]
  const opt = (name: string) => {
    try {
      return tmux(['show-options', '-v', '-t', PREFIX + id, name]).trim();
    } catch {
      return '';
    }
  };
  return { cwd: out[0], created: +out[1] * 1000, cid: opt('@cid'), rid: opt('@rid') };
}

export function transcriptPath(id: string): string | null {
  if (!SAFE_ID.test(id)) return null;
  const { cwd, created, cid, rid } = sessionInfo(id);
  const dir = path.join(os.homedir(), '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  if (cid && fs.existsSync(path.join(dir, cid + '.jsonl'))) return path.join(dir, cid + '.jsonl');
  if (cid) return null; // fresh session: transcript appears at its own id once Claude writes the first line
  // A resumed session keeps writing to its own transcript: prefer it once it was touched after we started.
  if (rid) {
    try {
      const rp = path.join(dir, rid + '.jsonl');
      if (fs.statSync(rp).mtimeMs >= created - 2000) return rp;
    } catch {
      // resume may have forked into a new file; fall through
    }
  }
  // Transcripts already owned by other live sessions in the same folder must not be claimed here.
  const claimed = new Set<string>();
  try {
    // One tmux call (user options are readable in formats); no per-session pane scans.
    const out = tmux(['list-sessions', '-F', '#{session_name}|#{@cid}|#{@rid}|#{session_path}']);
    for (const l of out.split('\n')) {
      if (!l.startsWith(PREFIX)) continue;
      const [name, ocid, orid, ...rest] = l.split('|');
      if (name === PREFIX + id || rest.join('|') !== cwd) continue;
      if (ocid) claimed.add(ocid + '.jsonl');
      if (orid) claimed.add(orid + '.jsonl');
    }
  } catch {
    // no tmux server
  }
  try {
    const newest = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl') && !claimed.has(f))
      .map((f) => ({ f, m: fs.statSync(path.join(dir, f)).mtimeMs }))
      .filter((x) => x.m >= created - 2000)
      .sort((a, b) => b.m - a.m)[0];
    if (newest) return path.join(dir, newest.f);
  } catch {
    // no project dir yet
  }
  if (rid && fs.existsSync(path.join(dir, rid + '.jsonl'))) return path.join(dir, rid + '.jsonl');
  return null;
}

function toolSummary(input: any): string {
  if (!input || typeof input !== 'object') return '';
  const v = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.description ?? input.query ?? Object.values(input).find((x) => typeof x === 'string');
  return typeof v === 'string' ? v.slice(0, 160) : '';
}

/** Text of a real user message, or null for system-injected ones (they start with a tag such as <system-reminder>).
 *  Pasted text arrives wrapped in <pasted_content ...>: keep it, drop only the wrapper. */
function userText(raw: string): string | null {
  const t = raw.replace(/<\/?pasted_content\b[^>]*>/g, '').trim();
  if (!t || t.startsWith('<')) return null;
  return t;
}

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/** Slash commands run locally in Claude Code (/proxy-force, /skills, /exit …) are stored as
 *  <command-name>…</command-name> + <local-command-stdout>…</local-command-stdout>. The terminal shows
 *  them, so the chat should too: the command as a user line, its output as a muted "⎿" block. */
function localCommand(raw: string): { cmd?: string; out?: string; err?: boolean } | null {
  const name = raw.match(/<command-name>\s*([^<]*?)\s*<\/command-name>/);
  if (name) {
    const args = (raw.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1] ?? '').trim();
    return { cmd: (name[1].startsWith('/') ? name[1] : '/' + name[1]) + (args ? ' ' + args : '') };
  }
  const out = raw.match(/<local-command-(stdout|stderr)>([\s\S]*?)<\/local-command-\1>/);
  if (out) {
    const text = out[2].replace(ANSI, '').trim();
    if (!text || text === '(no content)') return null;
    return { out: text, err: out[1] === 'stderr' };
  }
  return null;
}

export function simplify(j: any): ChatMsg | null {
  if (j?.type === 'system' && j.subtype === 'local_command' && typeof j.content === 'string') {
    const lc = localCommand(j.content);
    if (!lc) return null;
    const id = j.uuid ?? 'l:' + (j.timestamp ?? '');
    if (lc.cmd) return { id, role: 'user', ts: j.timestamp ?? '', blocks: [{ t: 'text', text: lc.cmd }] };
    return { id, role: 'assistant', ts: j.timestamp ?? '', blocks: [{ t: 'local', text: lc.out!.slice(0, 4000), err: lc.err }] };
  }
  // Messages typed while Claude is working: enqueue -> (absorbed as a queued_command attachment | dequeued | removed)
  if (j?.type === 'queue-operation' && typeof j.content === 'string' && userText(j.content)) {
    const text = userText(j.content)!;
    if (j.operation === 'enqueue') return { id: 'q:' + (j.timestamp ?? ''), role: 'user', ts: j.timestamp ?? '', blocks: [{ t: 'text', text }], queued: true };
    if (j.operation === 'popAll' || (j.operation === 'remove' && !j.reason)) return { id: 'c:' + (j.timestamp ?? ''), role: 'user', ts: j.timestamp ?? '', blocks: [{ t: 'text', text }], cancel: true };
    return null;
  }
  if (j?.type === 'attachment' && j.attachment?.type === 'queued_command') {
    const a = j.attachment;
    const text = userText(typeof a.prompt === 'string' ? a.prompt : '');
    if (!text || (a.origin?.kind && a.origin.kind !== 'human')) return null;
    return { id: j.uuid ?? 'a:' + (a.timestamp ?? ''), role: 'user', ts: a.timestamp ?? j.timestamp ?? '', blocks: [{ t: 'text', text }] };
  }
  // Summary Claude Code writes after /compact (or auto-compact): collapse it to one marker, text kept for "show".
  if (j?.type === 'user' && j.isCompactSummary) {
    const c0 = j.message?.content;
    const txt = typeof c0 === 'string' ? c0 : Array.isArray(c0) ? c0.filter((x: any) => x?.type === 'text').map((x: any) => x.text).join('\n') : '';
    return { id: j.uuid ?? 'k:' + (j.timestamp ?? ''), role: 'assistant', ts: j.timestamp ?? '', blocks: [{ t: 'compact', text: txt.trim().slice(0, 12000) }] };
  }
  if ((j.type !== 'user' && j.type !== 'assistant') || j.isSidechain || j.isMeta) return null;
  const c = j.message?.content;
  const blocks: ChatBlock[] = [];
  if (j.type === 'user' && !j.isMeta) {
    const raw = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x: any) => x?.type === 'text').map((x: any) => x.text).join('\n') : '';
    const lc = raw.includes('<command-name>') || raw.includes('<local-command-std') ? localCommand(raw) : null;
    if (lc?.cmd) return { id: j.uuid ?? '', role: 'user', ts: j.timestamp ?? '', blocks: [{ t: 'text', text: lc.cmd }] };
    if (lc?.out) return { id: j.uuid ?? '', role: 'assistant', ts: j.timestamp ?? '', blocks: [{ t: 'local', text: lc.out.slice(0, 4000), err: lc.err }] };
  }
  if (typeof c === 'string') {
    const t = j.type === 'user' ? userText(c) : c.trim() && !c.trimStart().startsWith('<') ? c : null;
    if (!t) return null;
    blocks.push({ t: 'text', text: t });
  } else if (Array.isArray(c)) {
    for (const p of c) {
      if (p.type === 'text' && p.text?.trim() && (j.type === 'user' ? userText(p.text) : !p.text.trimStart().startsWith('<'))) blocks.push({ t: 'text', text: j.type === 'user' ? userText(p.text)! : p.text });
      // Kabar kemajuan yang terlihat di terminal disimpan sebagai blok thinking bertanda 'updates'.
      else if (p.type === 'thinking' && j.thinkingDisplay === 'updates' && p.thinking?.trim()) blocks.push({ t: 'text', text: p.thinking.trim() });
      else if (p.type === 'tool_use') {
        const b: ChatBlock = { t: 'tool', name: p.name, summary: toolSummary(p.input) };
        if (p.name === 'Edit' && typeof p.input?.old_string === 'string') {
          b.old = p.input.old_string.slice(0, 1200);
          b.new = String(p.input.new_string ?? '').slice(0, 1200);
        }
        blocks.push(b);
      }
      else if (p.type === 'tool_result') {
        const raw = typeof p.content === 'string' ? p.content : Array.isArray(p.content) ? p.content.map((x: any) => x.text ?? '').join('\n') : '';
        blocks.push({ t: 'result', text: raw.slice(0, 2000), err: p.is_error === true });
      } else if (p.type === 'image') blocks.push({ t: 'image' });
    }
  }
  if (!blocks.length) return null;
  return { id: j.uuid ?? '', role: j.type, ts: j.timestamp ?? '', blocks };
}

/** Read new transcript lines. `after` is a byte offset; without it, return roughly the last 300KB. */
export function readChat(id: string, after?: number): { next: number; messages: ChatMsg[]; reset?: boolean } | null {
  const file = transcriptPath(id);
  if (!file) return null;
  const size = fs.statSync(file).size;
  let reset = false;
  let start = after ?? Math.max(0, size - 8_000_000);
  if (start > size) {
    start = 0;
    reset = true;
  }
  const buf = Buffer.alloc(size - start);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, buf, 0, buf.length, start);
  } finally {
    fs.closeSync(fd);
  }
  let from = 0;
  if (after == null && start > 0) {
    const nl = buf.indexOf(0x0a);
    from = nl < 0 ? buf.length : nl + 1; // drop the partial first line
  }
  const last = buf.lastIndexOf(0x0a);
  if (last < from) return { next: start + from, messages: [], reset };
  const text = buf.subarray(from, last + 1).toString('utf8');
  const messages: ChatMsg[] = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const m = simplify(JSON.parse(line));
      if (m) messages.push(m);
    } catch {
      // skip malformed line
    }
  }
  return { next: start + last + 1, messages: after == null ? messages.slice(-150) : messages, reset };
}

export async function sendText(id: string, text: string, enter = true): Promise<void> {
  if (!SAFE_ID.test(id)) throw new Error('invalid id');
  // Typing + Enter into the trust dialog would pick its default, "No, exit", and end the session.
  if (trustPromptShowing(id)) throw new Error('Claude menunggu jawaban atas dialog tepercaya (folder / MCP server). Pilih salah satu opsinya dulu.');
  tmux(['set-buffer', '-b', 'nscc-in', '--', text]);
  tmux(['paste-buffer', '-p', '-d', '-b', 'nscc-in', '-t', PREFIX + id]); // bracketed paste keeps newlines as text
  if (enter) {
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    // Long pastes are collapsed by Claude Code into "[Pasted text #N +M lines]" and take a moment to process;
    // an Enter that arrives too early is swallowed and the message just sits in the input box.
    await wait(Math.min(1200, 180 + Math.floor(text.length / 40)));
    for (let attempt = 0; attempt < 4; attempt++) {
      tmux(['send-keys', '-t', PREFIX + id, 'Enter']);
      await wait(450);
      if (!stillInInput(id, text)) return;
    }
  }
}

/** True when the prompt box still holds the text we just pasted (i.e. Enter did not submit it). */
function stillInInput(id: string, text: string): boolean {
  try {
    const lines = tmux(['capture-pane', '-p', '-t', PREFIX + id]).split('\n').filter((l) => l.trim());
    const rule = /^[─━\-\s]{20,}$/;
    // the prompt box sits between the last two horizontal rules, just above the status line
    const ends = lines.map((l, i) => (rule.test(l) ? i : -1)).filter((i) => i >= 0);
    if (ends.length < 2) return false;
    const box = lines.slice(ends[ends.length - 2] + 1, ends[ends.length - 1]).join('\n');
    if (/\[Pasted text #\d+/.test(box) || /\[Image #\d+/.test(box)) return true;
    const probe = text.trim().split('\n').pop()!.trim().slice(0, 40);
    return probe.length >= 6 && box.includes(probe);
  } catch {
    return false;
  }
}

const KEYS = new Set(['Enter', 'Escape', 'Up', 'Down', 'Left', 'Right', 'Tab', 'BTab', 'C-c', 'C-d', 'C-l', 'C-x', 'C-s', '1', '2', '3', '4', '5', 'y', 'n']);
/** Select an option of a Claude Code menu by (part of) its label: moves from the ❯ cursor, then Enter. */
export function chooseOption(id: string, label: string): boolean {
  if (!SAFE_ID.test(id)) throw new Error('invalid id');
  if (!menuShowing(id)) return false;
  const lines = tmux(['capture-pane', '-p', '-t', PREFIX + id]).split('\n');
  const opt = (l: string) => l.replace(/^\s*[❯>]?\s*/, '').replace(/^\d+[.)]\s*/, '').trim();
  // the menu is the LAST ❯ line (earlier ones are old prompts still in the scrollback)
  let start = -1;
  lines.forEach((l, k) => { if (/^\s*❯\s+\S/.test(l)) start = k; });
  if (start < 0) return false;
  // menu = the contiguous run of non-empty lines around the cursor line that look like options
  let a = start, b = start;
  while (a > 0 && lines[a - 1].trim() && !/^[─━]+$/.test(lines[a - 1].trim()) && /^\s{2,}\S/.test(lines[a - 1])) a--;
  while (b + 1 < lines.length && lines[b + 1].trim() && /^\s{2,}\S/.test(lines[b + 1]) && !/enter to confirm|esc to/i.test(lines[b + 1])) b++;
  // Menu bernomor: baris penjelasan di bawah tiap pilihan tidak dihitung sebagai pilihan.
  const NUM = /^\s*[❯>]?\s*\d+[.)]\s+\S/;
  const idx = Array.from({ length: b - a + 1 }, (_, k) => a + k);
  const pick = idx.filter((k) => NUM.test(lines[k])).length >= 2 ? idx.filter((k) => NUM.test(lines[k])) : idx;
  const items = pick.map((k) => opt(lines[k]));
  const lc = label.toLowerCase();
  let want = items.findIndex((t) => t.toLowerCase().startsWith(lc));
  if (want < 0) want = items.findIndex((t) => t.toLowerCase().includes(lc));
  if (want < 0) return false;
  const delta = want - Math.max(0, pick.indexOf(start));
  const keys = Array(Math.abs(delta)).fill(delta > 0 ? 'Down' : 'Up');
  tmux(['send-keys', '-t', PREFIX + id, ...keys, 'Enter']);
  return true;
}

/** True when a numbered/arrow menu (a line starting with the ❯ cursor) is on screen right now. */
function menuShowing(id: string): boolean {
  try {
    const tail = tmux(['capture-pane', '-p', '-t', PREFIX + id]).split('\n').filter((l) => l.trim()).slice(-16);
    return tail.some((l) => /^\s*❯\s+(\d+[.)]\s+)?\S/.test(l) && !/^\s*❯\s*$/.test(l)) && tail.some((l) => /^\s{2,}\d+[.)]\s+\S/.test(l) || /Yes|No\b|Continue/i.test(l));
  } catch {
    return false;
  }
}

export function sendKeys(id: string, keys: string[]): void {
  if (!SAFE_ID.test(id)) throw new Error('invalid id');
  for (const k of keys) if (!KEYS.has(k)) throw new Error('key not allowed: ' + k);
  // A digit/y/n typed while no menu is open would land in the prompt box as text — refuse instead.
  if (keys.some((k) => /^[1-5yn]$/.test(k)) && !menuShowing(id)) throw new Error('Dialognya sudah tidak tampil, jadi tombol tidak dikirim.');
  tmux(['send-keys', '-t', PREFIX + id, ...keys]);
}

export function sessionCwd(id: string): string | null {
  if (!SAFE_ID.test(id)) return null;
  try {
    return sessionInfo(id).cwd || null;
  } catch {
    return null;
  }
}

export const UPLOAD_DIR = '.nscc-uploads';
const MAX_UPLOAD = 25 * 1024 * 1024;

export function safeUploadName(raw: string): string {
  const base = path.basename(String(raw || 'file')).normalize('NFKD').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '').slice(-80);
  return base || 'file';
}

/** Save an uploaded file inside the session folder and return its path relative to that folder. */
export function saveUpload(id: string, name: string, data: Buffer): { rel: string; abs: string; size: number } {
  const cwd = sessionCwd(id);
  if (!cwd) throw new Error('sesi tidak ditemukan');
  if (!data.length) throw new Error('berkas kosong');
  if (data.length > MAX_UPLOAD) throw new Error('berkas lebih dari 25 MB');
  const dir = path.join(cwd, UPLOAD_DIR);
  fs.mkdirSync(dir, { recursive: true });
  // Keep uploads out of git without touching tracked files (local-only exclude).
  try {
    const ex = path.join(cwd, '.git', 'info', 'exclude');
    if (fs.existsSync(path.join(cwd, '.git', 'info')) && !fs.readFileSync(ex, 'utf8').includes(UPLOAD_DIR)) fs.appendFileSync(ex, `\n${UPLOAD_DIR}/\n`);
  } catch {
    // not a git repo, or exclude missing
  }
  // Prune uploads older than 7 days.
  for (const f of fs.readdirSync(dir)) {
    try {
      const fp = path.join(dir, f);
      if (Date.now() - fs.statSync(fp).mtimeMs > 7 * 86_400_000) fs.unlinkSync(fp);
    } catch {
      // ignore
    }
  }
  const file = `${Date.now().toString(36)}-${safeUploadName(name)}`;
  fs.writeFileSync(path.join(dir, file), data, { mode: 0o600 });
  return { rel: `${UPLOAD_DIR}/${file}`, abs: path.join(dir, file), size: data.length };
}

/** Id percakapan Claude yang bisa di-resume untuk sesi ini (null bila belum ada percakapan tersimpan). */
export function resumableId(id: string): string | null {
  if (!SAFE_ID.test(id)) return null;
  try {
    const tp = transcriptPath(id);
    return tp && fs.existsSync(tp) ? path.basename(tp, '.jsonl') : null;
  } catch {
    return null;
  }
}
