import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface SavedSession {
  key: string;
  cwd: string;
  pinned: boolean;
  tid?: string;
  sleptAt?: number;
  title?: string;
}

export interface WebState {
  token: string;
  workspaces: { name: string; path: string }[];
  hiddenHistory: string[];
  /** Sesi yang di-pin atau ditidurkan; kunci = id percakapan Claude (bisa di-resume). */
  saved: SavedSession[];
  /** Tidurkan otomatis sesi yang menganggur selama sekian jam (0 = mati). */
  autoSleepHours: number;
  devices: { hash: string; name: string; created: number; last: number; via?: string; ip?: string; who?: string; ua?: string }[];
}

const DIR = path.join(os.homedir(), '.nscc');
const FILE = path.join(DIR, 'web.json');

export function loadState(): WebState {
  try {
    const s = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (s.token) return { token: s.token, workspaces: s.workspaces ?? [], hiddenHistory: s.hiddenHistory ?? [], saved: s.saved ?? [], autoSleepHours: Number.isFinite(s.autoSleepHours) ? s.autoSleepHours : 3, devices: s.devices ?? [] };
  } catch {
    // fall through to fresh state
  }
  const fresh: WebState = { token: crypto.randomBytes(24).toString('hex'), workspaces: [], hiddenHistory: [], saved: [], autoSleepHours: 3, devices: [] };
  saveState(fresh);
  return fresh;
}

export function saveState(s: WebState): void {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(s, null, 2), { mode: 0o600 });
}
