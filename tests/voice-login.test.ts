import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { tinyFiles, tinyText } from '../src/web/voice.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AccountManager } from '../src/accounts/manager.js';
import { findAuthUrl, findToken } from '../src/web/login.js';

describe('akun: ubah nama & baca layar setup-token', () => {
  let tmp: string;
  let home: typeof os.homedir;
  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nscc-rename-'));
    home = os.homedir;
    os.homedir = () => tmp;
    AccountManager.addAccount('lama', 'sk-ant-oat01-aaaaaaaaaaaaaaaaaaaaaaaa');
    AccountManager.addAccount('lain', 'sk-ant-oat01-bbbbbbbbbbbbbbbbbbbbbbbb');
  });
  afterAll(() => {
    os.homedir = home;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('nama berubah, default ikut, sesi yang dipatok ke nama lama tetap mengikuti', () => {
    AccountManager.renameAccount('lama', 'baru');
    expect(AccountManager.loadStore().activeAccount).toBe('baru');
    AccountManager.useAccount('lain');
    expect(AccountManager.resolveForSession('lama')?.name).toBe('baru');
    expect(() => AccountManager.renameAccount('baru', 'lain')).toThrow(/already exists/);
  });

  it('mengambil tautan login dan token dari layar', () => {
    expect(findAuthUrl('Use the URL\nhttps://claude.ai/oauth/authorize?code=true&state=x\n')).toBe('https://claude.ai/oauth/authorize?code=true&state=x');
    const t = 'sk-ant-oat01-' + 'Ab_-9'.repeat(19);
    expect(findToken(`Your OAuth token:\n\n${t}\n\nStore this token`)).toBe(t);
    expect(findToken('sk-ant-oat01-pendek')).toBeUndefined();
  });
});

describe('TinyASR', () => {
  it('menyambung kata, menghormati join, dan membuang elipsis penutup', () => {
    const out = '[{"text":"Send"},{"text":"now","join":false}]\n[{"text":",","join":true},{"text":"please..."}]\n';
    expect(tinyText(out)).toBe('Send now, please');
    expect(tinyText('')).toBe('');
  });

  it('hanya dipakai bila semua berkas ada dan bahasanya didukung', () => {
    expect(tinyFiles('id', '/tidak/ada')).toBeUndefined();
    expect(tinyFiles('auto')).toBeUndefined();
  });
});
