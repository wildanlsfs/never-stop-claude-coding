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

// Nama yang hampir pasti rahasia: tidak boleh dibuka dari luar workspace.
const SECRET_NAME = /^id_(rsa|dsa|ecdsa|ed25519)|\.(pem|key|p12|pfx|ppk|keystore|jks|kdbx|mobileprovision|env)$|(credential|secret|service.?account).*\.(json|ya?ml|txt|csv|ini)$/i;

export const hiddenName = (n: string) => (n.startsWith('.') && n !== '.nscc-uploads') || SECRET_NAME.test(n);

/**
 * Berkas / folder di luar workspace yang boleh DIBACA karena disebut di chat. Hanya di bawah `bases`, tidak lewat
 * nama tersembunyi (.ssh, .env, ...), berkas kunci/kredensial, atau ~/Library.
 */
export function resolveOutside(requested: string, bases: string[], home = os.homedir()): string | null {
  try {
    const real = fs.realpathSync(path.resolve(requested));
    const real_ = (b: string) => { try { return fs.realpathSync(b); } catch { return ''; } };
    const base = bases.map(real_).find((b) => b && real.startsWith(b + path.sep));
    if (!base) return null;
    if (real.startsWith(path.join(real_(home), 'Library') + path.sep)) return null;
    return real.slice(base.length + 1).split(path.sep).some(hiddenName) ? null : real;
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
