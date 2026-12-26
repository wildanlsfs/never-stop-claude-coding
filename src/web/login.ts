/** Perbarui token akun lewat `claude setup-token` di tmux tersembunyi; token tidak pernah dikirim ke browser. */
import { execFileSync } from 'node:child_process';

// Awalan sengaja bukan "nscc-" supaya tidak muncul di daftar sesi.
const NAME = 'nsccauth-login';
const tmux = (args: string[]) => execFileSync('tmux', ['-u', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const screen = () => tmux(['capture-pane', '-p', '-J', '-S', '-200', '-t', NAME]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const findAuthUrl = (text: string) => /https:\/\/\S*\/oauth\/authorize\?\S+/.exec(text)?.[0];
export const findToken = (text: string) => /sk-ant-oat\d\d-[A-Za-z0-9_-]{40,}/.exec(text)?.[0];

let expiry: NodeJS.Timeout | undefined;

export function cancelLogin(): void {
  if (expiry) clearTimeout(expiry);
  try {
    tmux(['kill-session', '-t', NAME]);
  } catch {
    // sudah tidak ada
  }
}

export async function startLogin(command = 'claude setup-token'): Promise<string> {
  cancelLogin();
  // Lebar 600 supaya URL dan token tidak terpotong ke baris berikutnya; BROWSER=true: tautannya dibuka pengguna sendiri.
  tmux(['new-session', '-d', '-s', NAME, '-x', '600', '-y', '50', `env BROWSER=/usr/bin/true ${command}; sleep 120`]);
  expiry = setTimeout(cancelLogin, 10 * 60_000);
  expiry.unref();
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    const url = findAuthUrl(screen());
    if (url) return url;
  }
  cancelLogin();
  throw new Error('Tautan login tidak muncul. Pastikan perintah `claude setup-token` jalan di terminal.');
}

export async function finishLogin(code: string): Promise<string> {
  try {
    screen();
  } catch {
    throw new Error('Proses login sudah berakhir. Mulai lagi.');
  }
  tmux(['send-keys', '-t', NAME, '-l', '--', code]);
  await sleep(400);
  tmux(['send-keys', '-t', NAME, 'Enter']);
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    const text = screen();
    const token = findToken(text);
    if (token) {
      cancelLogin();
      return token;
    }
    if (/OAuth error|Invalid code|Request failed/i.test(text)) break;
  }
  cancelLogin();
  throw new Error('Kode ditolak atau token tidak muncul. Mulai lagi dan salin kodenya utuh.');
}
