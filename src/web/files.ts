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

export function listDir(dir: string) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.name !== '.git' && e.name !== 'node_modules' && e.name !== '.DS_Store')
    .map((e) => ({ name: e.name, dir: e.isDirectory() }))
    .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
}
