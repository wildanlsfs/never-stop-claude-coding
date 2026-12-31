import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

const MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.pdf': 'application/pdf',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
};

export function mimeFor(file: string): string | undefined {
  return MIME[path.extname(file).toLowerCase()];
}

/** Resolve a requested path and ensure it is inside one of the roots (symlinks resolved). */
/** Path yang diketik pengguna: buang tanda kutip / escape hasil seret dari Terminal, dan pahami "~". */
export function expandPath(input: string, home = os.homedir()): string {
  let p = input.trim().replace(/^(['"])(.*)\1$/, '$2').replace(/\\(.)/g, '$1');
  if (p === '~' || p.startsWith('~/')) p = home + p.slice(1);
  return p;
}

export function resolveInside(requested: string, roots: string[]): string | null {
  try {
    const real = fs.realpathSync(path.resolve(requested));
    for (const r of roots) {
      const root = fs.realpathSync(r);
      if (real === root || real.startsWith(root + path.sep)) return real;
    }
  } catch {
    // nonexistent or unreadable
  }
  return null;
}

const IMG_EXT = /\.(png|jpe?g|gif|webp)$/i;
/**
 * Gambar di luar workspace yang boleh dipratinjau dari chat (mis. screenshot di folder scratchpad Claude di /tmp).
 * Hanya berkas gambar, hanya di bawah folder home atau folder sementara, dan tidak lewat folder tersembunyi
 * (.ssh, .aws, .config, ...) kecuali .nscc-uploads.
 */
export function resolveImage(requested: string, homeDir: string, tmpDirs: string[]): string | null {
  try {
    if (!IMG_EXT.test(requested)) return null;
    const real = fs.realpathSync(path.resolve(requested));
    if (!IMG_EXT.test(real) || !fs.statSync(real).isFile()) return null;
    const bases = [homeDir, ...tmpDirs].map((b) => { try { return fs.realpathSync(b); } catch { return ''; } }).filter(Boolean);
    const base = bases.find((b) => real.startsWith(b + path.sep));
    if (!base) return null;
    const rel = real.slice(base.length + 1).split(path.sep);
    if (rel.slice(0, -1).some((seg) => seg.startsWith('.') && seg !== '.nscc-uploads')) return null;
    return real;
  } catch {
    return null;
  }
}

export function listDir(dir: string) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.name !== '.git' && e.name !== 'node_modules' && e.name !== '.DS_Store')
    .map((e) => ({ name: e.name, dir: e.isDirectory() }))
    .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
}
