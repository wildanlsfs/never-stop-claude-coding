import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { previewStore } from './preview.js';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import * as pty from 'node-pty';
import QRCode from 'qrcode';
import { WebSocketServer } from 'ws';
import { spawnSync } from 'node:child_process';
import { Pairings, deviceNameFromUA } from './pairing.js';
import { AccountManager } from '../accounts/manager.js';
import { ConfigManager, PROVIDER_PRESETS, normalizeOpenAIBaseUrl } from '../config/manager.js';
import { expandPath, hiddenName, listDir, mimeFor, resolveInside, resolveOutside } from './files.js';
import { attachArgs, capture, createSession, exitCopyMode, killSession, listHistory, listLive, resumableId, readChat, saveUpload, sendKeys, chooseOption, sendText, sessionExists, transcriptPath, historyFile } from './sessions.js';
import { accountUsage, usageOf } from './usage.js';
import { cancelLogin, finishLogin, startLogin } from './login.js';
import { transcribe } from './voice.js';
import { HistoryIndex } from './search.js';
import { loadState, saveState } from './store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '../..');
const COOKIE = 'nscc_web';

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function cookieOf(header: string | undefined): string {
  const m = (header ?? '').split(/;\s*/).find((c) => c.startsWith(COOKIE + '='));
  return m ? decodeURIComponent(m.slice(COOKIE.length + 1)) : '';
}

export async function startWebServer(opts: { port: number; host: string; publicUrl?: string }) {
  const state = loadState();
  const cliPath = path.join(projectRoot, 'dist/cli/index.js');
  const roots = () => state.workspaces.map((w) => w.path);
  const sha = (v: string) => crypto.createHash('sha256').update(v).digest('hex');
  /** Dari mana perangkat terhubung (jalur akses), siapa (akun Tailscale bila ada), dan alamat IP-nya. */
  const originOf = (req: Pick<Request, 'headers' | 'socket'>) => {
    const h = req.headers;
    const host = String(h.host ?? '');
    const first = (v: unknown) => String(v ?? '').split(',')[0].trim();
    const via = h['cf-ray'] || h['cf-connecting-ip'] ? 'Cloudflare Tunnel' : h['tailscale-user-login'] ? 'Tailscale' : /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host) && !h['x-forwarded-for'] ? 'Laptop ini (lokal)' : h['x-forwarded-for'] ? 'Jaringan (proxy)' : 'Jaringan lokal';
    const who = String(h['tailscale-user-name'] || h['tailscale-user-login'] || '').slice(0, 80) || undefined;
    const ip = (first(h['cf-connecting-ip']) || first(h['x-forwarded-for']) || req.socket.remoteAddress || '').replace(/^::ffff:/, '').slice(0, 45) || undefined;
    return { via, who, ip, ua: String(h['user-agent'] ?? '').slice(0, 200) };
  };
  const authed = (cookie: string | undefined, req?: Pick<Request, 'headers' | 'socket'>) => {
    const c = cookieOf(cookie);
    if (!c) return false;
    if (safeEqual(c, state.token)) return true;
    const h = sha(c);
    const d = state.devices.find((x) => safeEqual(x.hash, h));
    if (d && Date.now() - d.last > 60_000) {
      d.last = Date.now(); // "terakhir terlihat", presisi 1 menit
      if (req) Object.assign(d, originOf(req));
      saveState(state);
    }
    return Boolean(d);
  };
  const pairings = new Pairings();
  const historyIndex = new HistoryIndex();
  historyIndex.refresh(true).catch(() => {});

  /** Public https base of this server as the phone sees it (Tailscale Serve), if known. */
  function remoteBase(req?: Request): string | null {
    if (opts.publicUrl) return opts.publicUrl.replace(/\/+$/, '');
    try {
      const out = spawnSync('tailscale', ['serve', 'status', '--json'], { encoding: 'utf8', timeout: 4000 }).stdout;
      const key = Object.keys(JSON.parse(out || '{}').Web ?? {})[0];
      if (key) return `https://${key.endsWith(':443') ? key.slice(0, -4) : key}`;
    } catch {
      // tailscale missing
    }
    const host = req?.headers.host;
    if (host && !/^(localhost|127\.|\[::1\])/.test(host)) return `${req!.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http'}://${host}`;
    return null;
  }
  async function createPairing(req?: Request) {
    const base = remoteBase(req);
    if (!base) return null;
    const p = pairings.create();
    const url = `${base}/#p=${p.code}`;
    const svg = await QRCode.toString(url, { type: 'svg', margin: 2, errorCorrectionLevel: 'M', color: { dark: '#0d1117', light: '#ffffff' } });
    return { id: p.id, url, svg, expires: p.expires, base };
  }
  function issueDevice(req: Request, res: Response, name?: string) {
    const token = crypto.randomBytes(32).toString('hex');
    const cutoff = Date.now() - 90 * 86_400_000;
    // keep the list tidy: drop devices unseen for 90 days, and keep a single "this laptop" entry
    state.devices = state.devices.filter((d) => d.last > cutoff && !(name === 'Laptop ini' && d.name === 'Laptop ini'));
    state.devices.push({ hash: sha(token), name: name || deviceNameFromUA(String(req.headers['user-agent'] ?? '')), created: Date.now(), last: Date.now(), ...originOf(req) });
    saveState(state);
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    res.setHeader('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=7776000${secure}`);
  }

  // Brute-force guard for /auth and /pair: per client IP and globally (tunnels make the server reachable from the internet).
  const fails = new Map<string, number[]>();
  const clientKey = (req: Request) => String(req.headers['cf-connecting-ip'] ?? String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() ?? '') || req.socket.remoteAddress || '?';
  const recent = (k: string) => {
    const now = Date.now();
    const list = (fails.get(k) ?? []).filter((t) => now - t < 600_000);
    fails.set(k, list);
    return list;
  };
  const blocked = (req: Request) => recent(clientKey(req)).length >= 8 || recent('*').length >= 40;
  const fail = (req: Request) => {
    recent(clientKey(req)).push(Date.now());
    recent('*').push(Date.now());
  };
  const tooMany = (res: Response) => res.status(429).json({ error: 'terlalu banyak percobaan, coba lagi 10 menit lagi' });

  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => (/\/upload$/.test(req.path) ? next() : express.json({ limit: '5mb' })(req, res, next)));

  // Login: exchange the master token (or a one-time QR code) for a per-device HttpOnly cookie.
  app.post('/auth', (req, res) => {
    if (blocked(req)) return tooMany(res);
    if (typeof req.body?.token === 'string' && safeEqual(req.body.token, state.token)) {
      issueDevice(req, res);
      return res.json({ ok: true });
    }
    fail(req);
    res.status(401).json({ error: 'token salah' });
  });
  // Laptop convenience: a browser on this machine (Host=localhost, not via the Tailscale proxy) logs in without typing the token.
  app.post('/auth/local', (req, res) => {
    const host = String(req.headers.host ?? '');
    const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host) && !['x-forwarded-for', 'x-forwarded-host', 'forwarded', 'x-real-ip', 'cf-connecting-ip', 'cf-ray', 'tailscale-user-login'].some((h) => req.headers[h]);
    const origin = req.headers.origin;
    const sameOrigin = Boolean(origin) && new URL(String(origin)).host === host;
    if (!local || !sameOrigin) return res.status(403).json({ error: 'hanya dari laptop ini' });
    issueDevice(req, res, 'Laptop ini');
    res.json({ ok: true });
  });
  app.post('/pair', (req, res) => {
    if (blocked(req)) return tooMany(res);
    const name = deviceNameFromUA(String(req.headers['user-agent'] ?? ''));
    if (typeof req.body?.code === 'string' && pairings.consume(req.body.code, name)) {
      issueDevice(req, res, name);
      return res.json({ ok: true });
    }
    fail(req);
    res.status(401).json({ error: 'kode kedaluwarsa atau sudah dipakai' });
  });

  // Version of the UI files, so an installed PWA can tell when an update is available.
  const uiVersion = () => {
    const dir = path.join(__dirname, 'public');
    let v = 0;
    try {
      for (const f of fs.readdirSync(dir)) v = Math.max(v, Math.floor(fs.statSync(path.join(dir, f)).mtimeMs));
    } catch {
      // ignore
    }
    return v;
  };
  app.get('/version', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ v: uiVersion() });
  });
  // index.html points at app.js/app.css with ?v=<version>. CDNs such as Cloudflare override Cache-Control for .js/.css
  // (default 4h), so without a changing URL a phone keeps running the old UI after an update.
  const serveIndex = (_req: Request, res: Response) => {
    try {
      const v = uiVersion();
      const html = fs
        .readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8')
        .replace('href="app.css"', `href="app.css?v=${v}"`)
        .replace('src="app.js"', `src="app.js?v=${v}"`);
      res.setHeader('Cache-Control', 'no-cache');
      res.type('html').send(html);
    } catch {
      res.status(500).send('UI belum dibuild. Jalankan npm run build.');
    }
  };
  app.get(['/', '/index.html'], serveIndex);
  app.use(
    express.static(path.join(__dirname, 'public'), {
      index: 'index.html',
      etag: true,
      setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'), // always revalidate: updates reach the phone on next load
    }),
  );
  app.use('/vendor/xterm', express.static(path.join(projectRoot, 'node_modules/@xterm/xterm')));
  app.use('/vendor/xterm-fit', express.static(path.join(projectRoot, 'node_modules/@xterm/addon-fit')));
  app.use('/vendor/pdfjs', express.static(path.join(projectRoot, 'node_modules/pdfjs-dist')));
  app.use('/vendor/monaco', express.static(path.join(projectRoot, 'node_modules/monaco-editor/min')));

  const guard = (req: Request, res: Response, next: NextFunction) =>
    authed(req.headers.cookie, req) ? next() : res.status(401).json({ error: 'unauthorized' });
  const previews = previewStore();
  // Tanpa cookie: iframe ber-sandbox punya origin kosong, jadi aksesnya lewat token acak berumur pendek.
  app.get('/preview/:token/*', (req, res) => {
    const f = previews.resolve(req.params.token, (req.params as Record<string, string>)['0']);
    if (!f) return res.status(404).type('text/plain').send('Pratinjau kedaluwarsa atau berkas tidak ada. Muat ulang.');
    res.setHeader('Content-Security-Policy', 'sandbox allow-scripts allow-forms allow-popups allow-modals');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (/\.(woff2?|ttf|otf)$/i.test(f)) res.setHeader('Access-Control-Allow-Origin', '*');
    res.sendFile(f, { dotfiles: 'allow' }, (e) => { if (e && !res.headersSent) res.status(404).end(); });
  });
  const api = express.Router();
  api.use(guard);

  api.post('/pair/new', async (req, res) => {
    const p = await createPairing(req);
    if (!p) return res.status(409).json({ error: 'Alamat akses HP belum diketahui. Jalankan: tailscale serve --bg --https=8443 3457' });
    res.json(p);
  });
  api.get('/pair/:id', (req, res) => res.json(pairings.status(req.params.id)));
  api.get('/devices', (req, res) => {
    const mine = cookieOf(req.headers.cookie) ? sha(cookieOf(req.headers.cookie)) : '';
    res.json(
      state.devices
        .map((d) => ({ id: d.hash.slice(0, 12), name: d.name, created: d.created, last: d.last, via: d.via ?? '', ip: d.ip ?? '', who: d.who ?? '', mobile: /Android|iPhone|iPad|Mobile/.test(d.ua ?? d.name), current: d.hash === mine }))
        .sort((a, b) => b.last - a.last),
    );
  });
  api.patch('/devices/:id', (req, res) => {
    const d = state.devices.find((x) => x.hash.slice(0, 12) === req.params.id);
    const name = String(req.body?.name ?? '').trim().slice(0, 40);
    if (!d) return res.status(404).json({ error: 'perangkat tidak ditemukan' });
    if (!name) return res.status(400).json({ error: 'nama kosong' });
    d.name = name;
    saveState(state);
    res.json({ ok: true });
  });
  api.delete('/devices/:id', (req, res) => {
    state.devices = state.devices.filter((d) => d.hash.slice(0, 12) !== req.params.id);
    saveState(state);
    res.json({ ok: true });
  });

  // ---- pengaturan: akun Claude + provider/model fallback (tidak pernah mengirim token/API key ke browser) ----
  const NAME_OK = /^[\w .-]{1,40}$/;
  const settingsView = () => {
    const store = AccountManager.loadStore();
    const cfg = ConfigManager.loadConfig();
    const now = Date.now();
    return {
      allDisabled: store.accounts.length > 0 && store.accounts.every((a) => a.disabled),
      accounts: store.accounts.map((a) => ({ name: a.name, active: a.name === store.activeAccount, disabled: Boolean(a.disabled), cooldownUntil: a.cooldownUntil && a.cooldownUntil > now ? a.cooldownUntil : 0, limits: a.limits ?? null })),
      now,
      fallback: { provider: cfg.fallback.provider, baseUrl: cfg.fallback.baseUrl, model: cfg.fallback.model, hasKey: Boolean(cfg.fallback.apiKey), enabled: cfg.fallback.enabled, forceFallback: cfg.fallback.forceFallback },
      presets: Object.keys(PROVIDER_PRESETS),
    };
  };
  api.get('/settings', (_req, res) => res.json(settingsView()));
  api.post('/settings/accounts', (req, res) => {
    const { name, token } = req.body ?? {};
    if (typeof name !== 'string' || !NAME_OK.test(name.trim()) || typeof token !== 'string' || token.trim().length < 20) return res.status(400).json({ error: 'Nama atau token tidak valid' });
    AccountManager.addAccount(name.trim(), token.trim());
    res.json(settingsView());
  });
  api.post('/settings/accounts/default', (req, res) => {
    try {
      AccountManager.useAccount(String(req.body?.name ?? ''), true);
      res.json(settingsView());
    } catch (e: any) {
      res.status(404).json({ error: e.message });
    }
  });
  api.post('/settings/accounts/:name/enabled', (req, res) => {
    if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: 'enabled harus true/false' });
    try {
      AccountManager.setEnabled(req.params.name, req.body.enabled);
      res.json(settingsView());
    } catch (e: any) {
      res.status(404).json({ error: e.message });
    }
  });
  api.post('/settings/accounts/:name/rename', (req, res) => {
    const to = req.body?.to;
    if (typeof to !== 'string' || !NAME_OK.test(to.trim())) return res.status(400).json({ error: 'Nama hanya boleh huruf, angka, spasi, titik, dan strip (maks 40)' });
    try {
      AccountManager.renameAccount(req.params.name, to);
      res.json(settingsView());
    } catch (e: any) {
      res.status(400).json({ error: e.message });
    }
  });
  const hasAccount = (name: string) => AccountManager.loadStore().accounts.some((a) => a.name === name);
  api.post('/settings/accounts/:name/login/start', async (req, res) => {
    if (!hasAccount(req.params.name)) return res.status(404).json({ error: 'akun tidak ada' });
    try {
      res.json({ url: await startLogin() });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });
  api.post('/settings/accounts/:name/login/finish', async (req, res) => {
    const code = String(req.body?.code ?? '').trim();
    if (!/^[\w#.~-]{10,600}$/.test(code)) return res.status(400).json({ error: 'Kode tidak valid' });
    if (!hasAccount(req.params.name)) return res.status(404).json({ error: 'akun tidak ada' });
    try {
      AccountManager.addAccount(req.params.name, await finishLogin(code));
      res.json(settingsView());
    } catch (e: any) {
      res.status(400).json({ error: e.message });
    }
  });
  api.delete('/settings/login', (_req, res) => {
    cancelLogin();
    res.json({ ok: true });
  });
  api.delete('/settings/accounts/:name', (req, res) => {
    AccountManager.removeAccount(req.params.name);
    res.json(settingsView());
  });
  api.put('/settings/fallback', (req, res) => {
    const b = req.body ?? {};
    try {
      if (typeof b.preset === 'string') ConfigManager.applyPreset(b.preset);
      const f: Record<string, unknown> = {};
      if (typeof b.baseUrl === 'string' && /^https?:\/\//.test(b.baseUrl.trim())) f.baseUrl = b.baseUrl.trim();
      if (typeof b.model === 'string' && b.model.trim()) f.model = b.model.trim();
      if (typeof b.apiKey === 'string' && b.apiKey.trim()) f.apiKey = b.apiKey.trim();
      if (typeof b.enabled === 'boolean') f.enabled = b.enabled;
      if (typeof b.forceFallback === 'boolean') f.forceFallback = b.forceFallback;
      if (Object.keys(f).length) ConfigManager.saveConfig({ fallback: f as any });
      res.json(settingsView());
    } catch (e: any) {
      res.status(400).json({ error: e.message });
    }
  });
  api.get('/settings/models', async (_req, res) => {
    const cfg = ConfigManager.loadConfig();
    try {
      const r = await fetch(`${normalizeOpenAIBaseUrl(cfg.fallback.baseUrl)}/models`, {
        headers: cfg.fallback.apiKey ? { Authorization: `Bearer ${cfg.fallback.apiKey}` } : {},
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) return res.status(502).json({ error: `Provider menjawab HTTP ${r.status}` });
      const d: any = await r.json();
      const list: any[] = d.data || d.models || (Array.isArray(d) ? d : []);
      res.json({ current: cfg.fallback.model, models: list.map((m) => String(m.id || m.name || m)).sort() });
    } catch (e: any) {
      res.status(502).json({ error: `Tidak bisa mengambil daftar model: ${e.message}` });
    }
  });

  api.get('/workspaces', (_req, res) => res.json(state.workspaces));
  api.post('/workspaces', (req, res) => {
    const p = expandPath(String(req.body?.path ?? ''));
    if (!path.isAbsolute(p) || !fs.existsSync(p) || !fs.statSync(p).isDirectory()) return res.status(400).json({ error: 'folder tidak ditemukan' });
    const real = fs.realpathSync(p);
    if (!state.workspaces.some((w) => w.path === real)) {
      state.workspaces.push({ name: path.basename(real), path: real });
      saveState(state);
    }
    res.json(state.workspaces);
  });
  api.delete('/workspaces', (req, res) => {
    state.workspaces = state.workspaces.filter((w) => w.path !== req.body?.path);
    saveState(state);
    res.json(state.workspaces);
  });

  // ---- pin & tidur: catatan sesi bertahan walau proses tmux mati (juga setelah Mac restart) ----
  const matchLive = (live: ReturnType<typeof listLive>, r: { key: string; tid?: string }) => live.find((s) => s.id === r.tid || s.cid === r.key || s.rid === r.key);
  api.get('/sessions', (_req, res) => {
    const live = listLive();
    res.json(live.map((s) => ({ ...s, pinned: state.saved.some((r) => r.pinned && matchLive([s], r)) })));
  });
  api.get('/sleeping', (_req, res) => {
    const live = listLive();
    res.json(state.saved.filter((r) => !matchLive(live, r)));
  });
  api.post('/sessions/:id/pin', (req, res) => {
    const s = listLive().find((x) => x.id === req.params.id);
    if (!s) return res.status(404).json({ error: 'sesi tidak ada' });
    const want = req.body?.pinned !== false;
    const key = resumableId(s.id) || s.cid || s.rid;
    const i = state.saved.findIndex((r) => r.tid === s.id || r.key === key);
    if (want) {
      if (i >= 0) Object.assign(state.saved[i], { pinned: true, tid: s.id, key: key || state.saved[i].key, cwd: s.cwd });
      else state.saved.push({ key, cwd: s.cwd, pinned: true, tid: s.id });
    } else if (i >= 0) state.saved.splice(i, 1);
    saveState(state);
    res.json({ ok: true, pinned: want });
  });
  /** Simpan catatan lalu matikan proses; null bila sesi belum punya percakapan yang bisa dilanjutkan. */
  const sleepSession = (s: ReturnType<typeof listLive>[number]): boolean => {
    const key = resumableId(s.id);
    if (!key) return false;
    const i = state.saved.findIndex((r) => r.tid === s.id || r.key === key || r.key === s.cid || r.key === s.rid);
    const rec = { key, cwd: s.cwd, pinned: i >= 0 ? state.saved[i].pinned : false, sleptAt: Date.now() };
    if (i >= 0) state.saved[i] = rec; else state.saved.push(rec);
    saveState(state);
    killSession(s.id);
    return true;
  };
  api.post('/sessions/:id/sleep', (req, res) => {
    const s = listLive().find((x) => x.id === req.params.id);
    if (!s) return res.status(404).json({ error: 'sesi tidak ada' });
    try {
      if (!sleepSession(s)) return res.status(409).json({ error: 'Sesi ini belum punya percakapan tersimpan, jadi tidak bisa dilanjutkan lagi. Gunakan Matikan saja.' });
      res.json({ ok: true });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });
  api.get('/autosleep', (_req, res) => res.json({ hours: state.autoSleepHours }));
  api.post('/autosleep', (req, res) => {
    const h = Number(req.body?.hours);
    if (![0, 1, 3, 6, 12, 24].includes(h)) return res.status(400).json({ error: 'nilai tidak valid' });
    state.autoSleepHours = h;
    saveState(state);
    res.json({ hours: h });
  });
  // Jeda otomatis: sesi yang siap (bukan bekerja / menunggu jawaban) dan sudah diam lebih dari N jam.
  const autoSleepTimer = setInterval(() => {
    const h = state.autoSleepHours;
    if (!h) return;
    for (const s of listLive()) {
      if (s.status !== 'idle' || Date.now() - s.activity < h * 3_600_000) continue;
      if (state.saved.some((r) => r.pinned && matchLive([s], r))) continue; // sesi berbintang tidak ikut dijeda otomatis
      try {
        if (sleepSession(s)) console.log(`[auto-sleep] sesi ${s.id} (${s.cwd}) dijeda setelah ${h} jam menganggur`);
      } catch {
        // coba lagi di putaran berikut
      }
    }
  }, Number(process.env.NSCC_AUTOSLEEP_TICK_MS) || 300_000);
  autoSleepTimer.unref();
  api.post('/sleeping/:key/wake', (req, res) => {
    const rec = state.saved.find((r) => r.key === req.params.key);
    if (!rec) return res.status(404).json({ error: 'sesi tidak tercatat' });
    if (matchLive(listLive(), rec)) return res.status(409).json({ error: 'sesi ini sudah hidup' });
    const cwd = resolveInside(rec.cwd, roots());
    if (!cwd) return res.status(403).json({ error: 'folder bukan workspace lagi' });
    try {
      rec.tid = createSession(cwd, cliPath, rec.key);
      delete rec.sleptAt;
      saveState(state);
      res.json({ id: rec.tid });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });
  api.delete('/sleeping/:key', (req, res) => {
    state.saved = state.saved.filter((r) => r.key !== req.params.key);
    saveState(state);
    res.json({ ok: true });
  });
  api.post('/sessions', (req, res) => {
    const cwd = resolveInside(String(req.body?.cwd ?? ''), roots());
    if (!cwd) return res.status(403).json({ error: 'folder bukan workspace' });
    try {
      res.json({ id: createSession(cwd, cliPath, req.body?.resume) });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });
  api.delete('/sessions/:id', (req, res) => {
    try {
      const s = listLive().find((x) => x.id === req.params.id);
      if (s) { state.saved = state.saved.filter((r) => !matchLive([s], r)); saveState(state); } // dimatikan = dihapus, bukan tidur
      killSession(req.params.id);
      res.json({ ok: true });
    } catch (e: any) {
      res.status(404).json({ error: e.message });
    }
  });
  api.get('/sessions/:id/capture', (req, res) => {
    try {
      res.type('text/plain').send(capture(req.params.id));
    } catch (e: any) {
      res.status(404).json({ error: e.message });
    }
  });
  api.get('/sessions/:id/chat', (req, res) => {
    if (!sessionExists(req.params.id)) return res.status(404).json({ error: 'sesi tidak ada' });
    const after = req.query.after !== undefined ? Number(req.query.after) : undefined;
    const out = readChat(req.params.id, Number.isFinite(after) ? after : undefined);
    res.json(out ?? { next: null, messages: [], pending: true });
  });
  api.post('/sessions/:id/upload', express.raw({ type: () => true, limit: '26mb' }), (req, res) => {
    if (!sessionExists(req.params.id)) return res.status(404).json({ error: 'sesi tidak ada' });
    try {
      const name = decodeURIComponent(String(req.query.name ?? 'file'));
      res.json(saveUpload(req.params.id, name, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)));
    } catch (e: any) {
      res.status(400).json({ error: e.message });
    }
  });
  api.post('/transcribe', express.raw({ type: () => true, limit: '15mb' }), async (req, res) => {
    const lang = req.query.lang === 'en' ? 'en' : req.query.lang === 'auto' ? 'auto' : 'id';
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'rekaman kosong' });
    try {
      res.json({ text: await transcribe(req.body, lang) });
    } catch (e: any) {
      console.error('[voice]', e.message);
      res.status(500).json({ error: /belum terpasang/.test(e.message) ? e.message : 'Suara gagal diproses' });
    }
  });
  api.post('/sessions/:id/input', async (req, res) => {
    const text = req.body?.text;
    if (!sessionExists(req.params.id)) return res.status(404).json({ error: 'sesi sudah tidak ada (mungkin sudah dimatikan atau Mac restart)' });
    if (typeof text !== 'string' || !text.length) return res.status(400).json({ error: 'pesan kosong' });
    if (text.length > 20000) return res.status(413).json({ error: `pesan terlalu panjang (${text.length.toLocaleString('id-ID')} karakter, batas 20.000). Lampirkan sebagai berkas saja` });
    try {
      await sendText(req.params.id, text, req.body?.enter !== false);
      res.json({ ok: true });
    } catch (e: any) {
      res.status(/dialog tepercaya/.test(e.message) ? 409 : 500).json({ error: e.message });
    }
  });
  api.post('/sessions/:id/keys', (req, res) => {
    const keys = req.body?.keys;
    if (!sessionExists(req.params.id) || !Array.isArray(keys) || keys.length > 10) return res.status(400).json({ error: 'input tidak valid' });
    try {
      sendKeys(req.params.id, keys.map(String));
      res.json({ ok: true });
    } catch (e: any) {
      res.status(400).json({ error: e.message });
    }
  });
  api.post('/sessions/:id/choose', (req, res) => {
    const label = req.body?.label;
    if (!sessionExists(req.params.id) || typeof label !== 'string' || !label.trim() || label.length > 120) return res.status(400).json({ error: 'input tidak valid' });
    try {
      res.json({ ok: chooseOption(req.params.id, label.trim()) });
    } catch (e: any) {
      res.status(400).json({ error: e.message });
    }
  });
  api.post('/sessions/:id/bottom', (req, res) => {
    try {
      exitCopyMode(req.params.id);
      res.json({ ok: true });
    } catch (e: any) {
      res.status(404).json({ error: e.message });
    }
  });
  // Folder picker for adding workspaces (directories only; the user already has shell access anyway).
  api.get('/browse', (req, res) => {
    const want = expandPath(String(req.query.path || os.homedir()));
    try {
      const dir = fs.realpathSync(want);
      const dirs = fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => !e.name.startsWith('.') && e.name !== 'node_modules')
        .filter((e) => {
          if (e.isDirectory()) return true;
          if (!e.isSymbolicLink()) return false;
          try {
            return fs.statSync(path.join(dir, e.name)).isDirectory();
          } catch {
            return false; // pintasan putus
          }
        })
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b));
      const htdocs = ['/Applications/XAMPP/xamppfiles/htdocs', '/opt/lampp/htdocs'].find((d) => fs.existsSync(d));
      const shortcuts = [{ name: 'Home', path: os.homedir() }, ...(htdocs ? [{ name: 'XAMPP htdocs', path: htdocs }] : [])];
      res.json({ path: dir, parent: path.dirname(dir) === dir ? null : path.dirname(dir), dirs, shortcuts });
    } catch (e: any) {
      res.status(400).json({ error: 'tidak bisa membuka folder' });
    }
  });
  // Token/context statistics for the home screen: live sessions by tmux id, history by transcript id.
  api.get('/stats', async (_req, res) => {
    const live: Record<string, any> = {};
    for (const s of listLive()) {
      const u = usageOf(transcriptPath(s.id));
      if (u) live[s.id] = u;
    }
    const hist: Record<string, any> = {};
    for (const h of (await listHistory(state.hiddenHistory)).slice(0, 20)) {
      const u = usageOf(historyFile(h.id));
      if (u) hist[h.id] = u;
    }
    res.json({ live, hist, account: accountUsage() });
  });
  api.get('/history', async (_req, res) => res.json(await listHistory(state.hiddenHistory)));
  api.get('/history/search', async (req, res) => {
    historyIndex.refresh().catch(() => {}); // pick up newly written messages without blocking this request
    const q = String(req.query.q ?? '').slice(0, 200);
    res.json({ ...historyIndex.stats(), results: historyIndex.search(q, state.hiddenHistory) });
  });
  api.delete('/history/:id', (req, res) => {
    if (/^[A-Za-z0-9_-]+$/.test(req.params.id) && !state.hiddenHistory.includes(req.params.id)) {
      state.hiddenHistory.push(req.params.id);
      saveState(state);
    }
    res.json({ ok: true });
  });

  // Which of these path-looking strings from a chat message really exist inside a workspace? (~ and relative paths allowed)
  const TMP_DIRS = ['/tmp', '/private/tmp', os.tmpdir(), '/private/var/folders'];
  const outside = (p: string) => resolveOutside(p, [os.homedir(), ...TMP_DIRS, '/Applications/XAMPP/xamppfiles/htdocs']);
  api.post('/resolve', (req, res) => {
    const cwd = String(req.body?.cwd ?? '');
    const list: unknown[] = Array.isArray(req.body?.paths) ? req.body.paths.slice(0, 60) : [];
    const out: Record<string, { abs: string; dir: boolean; img?: boolean } | null> = {};
    for (const p of list) {
      if (typeof p !== 'string' || p.length > 400) continue;
      const full = p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : path.resolve(cwd, p);
      const abs = resolveInside(full, roots());
      try {
        const found = abs ?? outside(full);
        out[p] = found ? { abs: found, dir: fs.statSync(found).isDirectory(), img: /\.(png|jpe?g|gif|webp)$/i.test(found) } : null;
      } catch {
        out[p] = null;
      }
    }
    res.json(out);
  });
  api.get('/tree', (req, res) => {
    const asked = String(req.query.path ?? '');
    const inside = resolveInside(asked, roots());
    const dir = inside ?? outside(asked);
    if (!dir) return res.status(403).json({ error: 'di luar workspace' });
    try {
      res.json(inside ? listDir(dir) : listDir(dir).filter((e) => !hiddenName(e.name)));
    } catch (e: any) {
      res.status(400).json({ error: e.message });
    }
  });
  /** Alirkan berkas dari disk (mendukung Range, agar video bisa digeser dan unduhan besar bisa dilanjutkan). */
  const sendFile = (req: Request, res: Response, f: string, type: string, attachment: boolean) => {
    const size = fs.statSync(f).size;
    res.setHeader('Content-Type', type);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (attachment) {
      const nm = path.basename(f);
      res.setHeader('Content-Disposition', `attachment; filename="${nm.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(nm)}`);
    }
    // Browsers (iOS Safari especially) only play and seek video/audio through Range requests.
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (m && (m[1] || m[2])) {
      let start = m[1] ? Number(m[1]) : size - Number(m[2]);
      let end = m[1] && m[2] ? Number(m[2]) : size - 1;
      start = Math.max(0, start);
      end = Math.min(end, size - 1);
      if (start > end || start >= size) {
        res.setHeader('Content-Range', `bytes */${size}`);
        return res.status(416).end();
      }
      res.status(206).setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
      res.setHeader('Content-Length', end - start + 1);
      return fs.createReadStream(f, { start, end }).on('error', () => res.destroy()).pipe(res);
    }
    res.setHeader('Content-Length', size);
    return fs.createReadStream(f).on('error', () => res.destroy()).pipe(res);
  };
  api.post('/preview', (req, res) => {
    const asked = String(req.body?.path ?? '');
    const f = resolveInside(asked, roots()) || outside(asked);
    if (!f || !/\.html?$/i.test(f)) return res.status(403).json({ error: 'tidak bisa dipratinjau' });
    // Dasar = workspace yang memuat berkas, agar "../aset" tetap jalan; di luar itu, folder berkasnya saja.
    const root = roots().map((r) => { try { return fs.realpathSync(r); } catch { return ''; } })
      .find((r) => r && f.startsWith(r + path.sep)) ?? path.dirname(f);
    res.json({ url: previews.add(root, f) });
  });
  api.get('/file', (req, res) => {
    const reqPath = String(req.query.path ?? '');
    const inside = resolveInside(reqPath, roots());
    const f = inside || outside(reqPath);
    if (!f || !fs.statSync(f).isFile()) return res.status(403).json({ error: 'di luar workspace' });
    if (!inside) res.setHeader('X-Nscc-Readonly', '1');
    // SVG bisa membawa skrip: jangan biarkan berjalan di origin nscc.
    if (/\.svg$/i.test(f)) res.setHeader('Content-Security-Policy', 'sandbox');
    // ?download=1: berkas apa pun (apk, zip, dll.), tanpa batas ukuran, selalu sebagai unduhan
    if (req.query.download) return sendFile(req, res, f, 'application/octet-stream', true);
    const mime = mimeFor(f);
    if (mime) return sendFile(req, res, f, mime, false);
    if (fs.statSync(f).size > 2 * 1024 * 1024) return res.status(413).json({ error: 'file terlalu besar untuk dibuka sebagai teks. Gunakan tombol Unduh.' });
    res.type('text/plain').send(fs.readFileSync(f, 'utf8'));
  });
  api.put('/file', (req, res) => {
    const f = resolveInside(String(req.body?.path ?? ''), roots());
    if (!f || typeof req.body?.content !== 'string') return res.status(403).json({ error: 'ditolak' });
    fs.writeFileSync(f, req.body.content);
    res.json({ ok: true });
  });
  app.use('/api', api);

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '', 'http://x');
    const origin = req.headers.origin;
    const sameOrigin = !origin || new URL(origin).host === req.headers.host;
    const id = url.searchParams.get('id') ?? '';
    if (url.pathname !== '/ws' || !sameOrigin || !authed(req.headers.cookie, req) || !sessionExists(id)) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const term = pty.spawn('tmux', attachArgs(id), {
        name: 'xterm-256color',
        cols: 120,
        rows: 32,
        env: { ...process.env, TERM: 'xterm-256color' } as Record<string, string>,
      });
      term.onData((d) => ws.readyState === ws.OPEN && ws.send(d));
      term.onExit(() => ws.close());
      ws.on('message', (raw) => {
        const msg = raw.toString();
        if (msg.startsWith('\u0000')) {
          try {
            const { cols, rows } = JSON.parse(msg.slice(1));
            if (cols > 0 && rows > 0) term.resize(Math.floor(cols), Math.floor(rows));
          } catch {
            // ignore bad resize
          }
        } else {
          term.write(msg);
        }
      });
      ws.on('close', () => term.kill()); // detaches only; the tmux session keeps running
    });
  });

  await new Promise<void>((resolve) => server.listen(opts.port, opts.host, resolve));
  return { token: state.token, port: opts.port, host: opts.host, createPairing: () => createPairing(), setPublicUrl: (u: string) => { opts.publicUrl = u; } };
}
