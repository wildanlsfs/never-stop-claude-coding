import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveOutside } from '../src/web/files.js';
import { previewStore } from '../src/web/preview.js';

let home: string;
const put = (rel: string) => { const f = path.join(home, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'x'); return f; };
beforeAll(() => { home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nscc-files-'))); });
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

describe('berkas di luar workspace', () => {
  it('membuka berkas biasa', () => {
    const f = put('proyek/catatan.md');
    expect(resolveOutside(f, [home], home)).toBe(f);
  });
  it('menolak rahasia, folder tersembunyi, Library, dan luar dasar', () => {
    for (const rel of ['.ssh/config', 'app/.env', 'app/server.key', 'app/id_rsa', 'app/client_secret_1.json', 'Library/x.txt'])
      expect(resolveOutside(put(rel), [home], home), rel).toBeNull();
    expect(resolveOutside('/etc/hosts', [home], home)).toBeNull();
    fs.symlinkSync(path.join(home, '.ssh/config'), path.join(home, 'tautan.txt'));
    expect(resolveOutside(path.join(home, 'tautan.txt'), [home], home)).toBeNull();
  });
});

describe('pratinjau HTML', () => {
  it('hanya melayani berkas di folder token', () => {
    const page = put('web/index.html'); put('web/a.css'); put('web/.env'); put('lain.txt');
    const store = previewStore();
    const url = store.add(path.join(home, 'web'), page);
    const token = url.split('/')[2];
    expect(url.endsWith('/index.html')).toBe(true);
    expect(store.resolve(token, 'a.css')).toBe(path.join(home, 'web/a.css'));
    expect(store.resolve(token, '../lain.txt')).toBeNull();
    expect(store.resolve(token, '.env')).toBeNull();
    expect(store.resolve('salah', 'index.html')).toBeNull();
  });
});
