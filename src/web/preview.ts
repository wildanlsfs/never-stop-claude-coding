/** Tautan pratinjau HTML: token acak → satu folder, hanya berkas biasa di dalamnya. */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hiddenName, resolveInside } from './files.js';

const TTL = 60 * 60_000;

export function previewStore() {
  const map = new Map<string, { root: string; until: number }>();
  return {
    add(root: string, file: string): string {
      for (const [k, v] of map) if (v.until < Date.now()) map.delete(k);
      const token = randomBytes(24).toString('base64url');
      map.set(token, { root, until: Date.now() + TTL });
      return `/preview/${token}/${path.relative(root, file).split(path.sep).map(encodeURIComponent).join('/')}`;
    },
    resolve(token: string, rel: string): string | null {
      const p = map.get(token);
      if (!p || p.until < Date.now()) return null;
      const f = resolveInside(path.join(p.root, rel), [p.root]);
      if (!f || !fs.statSync(f).isFile()) return null;
      return path.relative(fs.realpathSync(p.root), f).split(path.sep).some(hiddenName) ? null : f;
    },
  };
}
