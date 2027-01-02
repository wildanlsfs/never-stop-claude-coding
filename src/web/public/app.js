/* nscc web UI — tanpa build step. Dirancang HP-dulu (touch), tetap nyaman di desktop. */
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const coarse = matchMedia('(pointer:coarse)').matches;
const base = (p) => p.split('/').filter(Boolean).pop() || p;
const store = { get: (k, d) => { try { return JSON.parse(localStorage.getItem('nscc.' + k)) ?? d; } catch { return d; } }, set: (k, v) => localStorage.setItem('nscc.' + k, JSON.stringify(v)) };

const state = { ws: [], live: [], sleep: [], hist: [], stats: { live: {}, hist: {}, account: null } };

// ---------- util ----------
function toast(msg, err = false, action) {
  const t = document.createElement('div'); t.className = 'toast' + (err ? ' err' : '') + (action ? ' act' : '');
  const m = document.createElement('span'); m.textContent = msg; t.append(m);
  if (action) { const b = document.createElement('button'); b.textContent = action.label; b.onclick = () => { t.remove(); action.run(); }; t.append(b); }
  $('#toasts').append(t); setTimeout(() => t.remove(), action ? 12000 : err ? 7000 : 2600);
}
function ago(ms) {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return 'baru saja'; if (s < 3600) return Math.floor(s / 60) + ' mnt lalu';
  if (s < 86400) return Math.floor(s / 3600) + ' jam lalu'; return Math.floor(s / 86400) + ' hari lalu';
}
const STATUS = { working: 'bekerja…', waiting: 'menunggu Anda', idle: 'siap' };

async function api(path, method = 'GET', body) {
  const r = await fetch('/api' + path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  if (r.status === 401) { showLogin(); throw new Error('unauthorized'); }
  return r;
}
const json = async (...a) => (await api(...a)).json();

// ---------- modal ----------
function sheet(html, bind) {
  $('#sheet').innerHTML = html; $('#modal').hidden = false;
  bind?.($('#sheet'));
}
function closeSheet() { $('#modal').hidden = true; $('#sheet').innerHTML = ''; }
$('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeSheet(); });
function ask(title, text, okLabel = 'Ya') {
  return new Promise((res) => sheet(`<h3>${esc(title)}</h3><div class="path">${esc(text)}</div><div class="foot"><button data-r="0">Batal</button><button class="primary" data-r="1">${esc(okLabel)}</button></div>`, (s) => {
    s.onclick = (e) => { const r = e.target.dataset.r; if (r !== undefined) { closeSheet(); res(r === '1'); } };
  }));
}

// ---------- viewport (keyboard HP) ----------
const vv = window.visualViewport;
function fitViewport() {
  const h = vv ? vv.height * vv.scale : innerHeight;
  document.documentElement.style.setProperty('--vh', h + 'px');
  $('#app').style.transform = vv && vv.offsetTop ? `translateY(${vv.offsetTop}px)` : '';
  if (!vv || vv.offsetTop === 0) window.scrollTo(0, 0);
}
vv?.addEventListener('resize', fitViewport); vv?.addEventListener('scroll', fitViewport); fitViewport();

// ---------- tabs ----------
const tabs = new Map();
let current = null;
let dockTarget = null; // bila terisi, berkas dibuka di panel kanan sesi, bukan sebagai tab
function openTab(key, title, build, opts = {}) {
  if (dockTarget) {
    const d = dockTarget; dockTarget = null;
    return d.show(key, title, build);
  }
  if (tabs.has(key)) return showTab(key);
  const pane = document.createElement('div'); pane.className = 'pane'; $('#view').append(pane);
  const tab = document.createElement('div'); tab.className = 'tab'; tab.setAttribute('role', 'tab');
  tab.innerHTML = `<span class="lbl"></span>` + (opts.pinned ? '' : '<button class="x" aria-label="Tutup">✕</button>');
  tab.querySelector('.lbl').textContent = title;
  if (opts.pinned) { tab.classList.add('pinned'); tab.title = title; tab.setAttribute('aria-label', title.replace(/^\S+\s/, '')); }
  tab.onclick = (e) => { if (e.target.closest('.x')) closeTab(key); else showTab(key); };
  $('#tabs').append(tab);
  const entry = { pane, tab, dirty: false, dispose() {}, setTitle: (t) => (tab.querySelector('.lbl').textContent = t) };
  tabs.set(key, entry);
  const d = build(pane, entry); if (typeof d === 'function') entry.dispose = d;
  showTab(key);
}
function showTab(key) {
  current = key;
  for (const [k, t] of tabs) { t.pane.classList.toggle('on', k === key); t.tab.classList.toggle('on', k === key); }
  tabs.get(key)?.tab.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  tabs.get(key)?.pane.dispatchEvent(new Event('shown'));
  updateKeys();
  closeSide();
  renderLive();
  if (key === 'home') { renderHome(); refreshStats(true); }
}
function updateKeys() {
  const e = tabs.get(current);
  $('#keys').hidden = !(current?.startsWith('t:') && e?.mode === 'term' && (coarse || innerWidth <= 760));
}
async function closeTab(key) {
  const t = tabs.get(key); if (!t) return;
  if (t.dirty && !(await ask('Perubahan belum disimpan', 'Tutup tanpa menyimpan?', 'Tutup'))) return;
  t.dispose(); t.pane.remove(); t.tab.remove(); tabs.delete(key);
  if (current === key) showTab([...tabs.keys()].pop() || 'home');
}

// ---------- sidebar ----------
const openSide = () => { $('#side').classList.add('open'); $('#scrim').classList.add('on'); };
function closeSide() { $('#side').classList.remove('open'); $('#scrim').classList.remove('on'); }
$('#menu').onclick = openSide; $('#closeSide').onclick = closeSide; $('#scrim').onclick = closeSide;

// ---------- geser untuk membuka/menutup panel (HP) ----------
// Panel mengikuti jari; lepas: buka bila sudah lewat ±40% atau geseran cepat. Mulai dari tepi layar (44px) atau dari bilah Chat/Terminal.
(function swipePanel() {
  const side = $('#side'), scrim = $('#scrim'), EDGE = 44;
  const mobile = () => matchMedia('(max-width:760px)').matches;
  const isRight = () => document.documentElement.dataset.panel === 'kanan';
  let g = null;
  const W = () => side.getBoundingClientRect().width || 320;
  const pos = (d) => { // d>0 = ke arah membuka; mengembalikan geser dalam px untuk sisi kiri (negatif = tersembunyi)
    const w = W(); return g.open ? Math.max(-w, Math.min(0, d)) : Math.max(-w, Math.min(0, -w + d));
  };
  const reset = () => { side.style.transition = ''; side.style.transform = ''; scrim.style.opacity = ''; };
  document.addEventListener('touchstart', (e) => {
    g = null;
    if (!mobile() || store.get('swipe', 'on') === 'off' || e.touches.length !== 1 || !$('#modal').hidden) return;
    const t = e.touches[0], open = side.classList.contains('open');
    const fromEdge = isRight() ? innerWidth - t.clientX <= EDGE : t.clientX <= EDGE;
    const onBar = !!e.target.closest?.('.seg');
    if (!open && !fromEdge && !onBar) return;
    g = { x: t.clientX, y: t.clientY, t: performance.now(), open, lock: null, d: 0 };
  }, { passive: true });
  document.addEventListener('touchmove', (e) => {
    if (!g) return;
    const t = e.touches[0], dx = t.clientX - g.x, dy = t.clientY - g.y, d = isRight() ? -dx : dx;
    if (!g.lock) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      if (Math.abs(dx) < Math.abs(dy) * 1.4 || (!g.open && d < 0) || (g.open && d > 0 && Math.abs(d) < 8)) { g = null; return; }
      g.lock = 'x'; side.style.transition = 'none'; scrim.classList.add('on'); closeKbd();
    }
    if (e.cancelable) e.preventDefault();
    g.d = d; g.t2 = performance.now(); g.v = d / Math.max(1, g.t2 - g.t);
    const eq = pos(d), w = W();
    side.style.transform = `translateX(${isRight() ? -eq : eq}px)`;
    scrim.style.opacity = String(Math.max(0, Math.min(1, (w + eq) / w)));
  }, { passive: false });
  const finish = (cancelled) => {
    if (!g) return;
    const was = g; g = null;
    if (was.lock !== 'x') return;
    const w = W(), eq = (was.open ? Math.max(-w, Math.min(0, was.d)) : Math.max(-w, Math.min(0, -w + was.d))), p = (w + eq) / w;
    const fling = Math.abs(was.v) > 0.6 && Math.abs(was.d) > 90; // lemparan cepat DAN cukup jauh; geseran pendek tidak dihitung
    const open = cancelled ? was.open : fling ? was.v > 0 : p > 0.4;
    reset(); open ? openSide() : closeSide();
  };
  document.addEventListener('touchend', () => finish(false));
  document.addEventListener('touchcancel', () => finish(true));
  const closeKbd = () => { const a = document.activeElement; if (a && /INPUT|TEXTAREA/.test(a.tagName)) a.blur(); };
  // petunjuk sekali saja
  setTimeout(() => { if (mobile() && store.get('swipe', 'on') !== 'off' && !store.get('swipeHint', false)) { store.set('swipeHint', true); toast(`Tip: geser dari tepi ${isRight() ? 'kanan' : 'kiri'} layar untuk membuka panel sesi`); } }, 4000);
})();

const labelFor = (s) => {
  const same = state.live.filter((x) => x.cwd === s.cwd).length > 1;
  return base(s.cwd) + (same ? ' · ' + s.id.slice(0, 3) : '');
};
const hue = (str) => { let h = 0; for (const c of str) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };
const STAR = (on) => `<svg class="star${on ? ' on' : ''}" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M12 2.8l2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.6l-5.8 3.1 1.1-6.5-4.7-4.6 6.5-.9z" fill="${on ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"/></svg>`;
let sideFilter = '';
function renderLive() {
  const box = $('#secLive'), all = state.live;
  const cur = current?.startsWith('t:') ? current.slice(2) : null;
  if (all.length < 7) sideFilter = '';
  const q = sideFilter.trim().toLowerCase();
  const byPin = (a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
  const list = (q ? all.filter((s) => (labelFor(s) + ' ' + s.cwd).toLowerCase().includes(q)) : [...all]).sort(byPin);
  const zz = state.sleep.filter((r) => !q || (base(r.cwd) + ' ' + r.cwd).toLowerCase().includes(q)).sort(byPin);
  const waiting = all.filter((s) => s.status === 'waiting').length;
  $('#liveCount').textContent = all.length;
  const wc = $('#waitCount'); wc.hidden = !waiting; wc.textContent = '⚠ ' + waiting; wc.title = waiting + ' sesi menunggu jawaban Anda';
  $('#sideFilter').hidden = all.length < 7;
  const html = list.map((s) => { const nm = labelFor(s); return `<div class="row ${s.status}${s.id === cur ? ' on' : ''}" data-open="${s.id}" role="button" tabindex="0" title="${esc(nm)} — ${STATUS[s.status]}" ${s.id === cur ? 'aria-current="true"' : ''}><span class="av" style="--h:${hue(nm)}"><b>${esc(nm.trim().charAt(0).toUpperCase() || '?')}</b><i class="dot ${s.status}"></i></span><div class="grow"><div class="t">${s.pinned ? '★ ' : ''}${esc(nm)}</div><small>${STATUS[s.status]}</small></div><button class="xkill pin${s.pinned ? ' on' : ''}" data-pin="${s.id}" data-on="${s.pinned ? 0 : 1}" title="${s.pinned ? 'Lepas pin' : 'Pin ke atas'}" aria-label="${s.pinned ? 'Lepas pin' : 'Pin'} ${esc(nm)}">${STAR(s.pinned)}</button><button class="xkill" data-sleep="${s.id}" title="Jeda (hemat RAM, bisa dilanjutkan)" aria-label="Jeda ${esc(nm)}">⏸</button><button class="xkill" data-kill="${s.id}" title="Matikan sesi" aria-label="Matikan sesi ${esc(nm)}">✕</button></div>`; }).join('') || `<div class="empty">${q ? 'Tidak ada yang cocok.' : 'Belum ada sesi.'}</div>`;
  const zhtml = zz.map((r) => { const nm = base(r.cwd); return `<div class="row zz" data-wake="${esc(r.key)}" role="button" tabindex="0" title="Ketuk untuk melanjutkan: ${esc(r.cwd)}"><span class="av" style="--h:${hue(nm)}"><b>${esc(nm.trim().charAt(0).toUpperCase() || '?')}</b><i class="dot zz"></i></span><div class="grow"><div class="t">${r.pinned ? '★ ' : ''}${esc(nm)}</div><small>⏸ dijeda · ketuk untuk lanjut</small></div><button class="xkill" data-forget="${esc(r.key)}" title="Hapus dari daftar" aria-label="Hapus ${esc(nm)} dari daftar">✕</button></div>`; }).join('');
  const full = html + (zhtml ? `<div class="zzh">⏸ Dijeda · ${zz.length}</div>` + zhtml : '');
  if (box.dataset.h !== full) {
    const f = box.contains(document.activeElement) ? document.activeElement.dataset?.open : null;
    box.innerHTML = full; box.dataset.h = full;
    if (f) box.querySelector(`[data-open="${f}"]`)?.focus();
  }
  for (const s of all) { const e = tabs.get('t:' + s.id); if (e) { e.setTitle(labelFor(s)); e.tab.classList.toggle('waiting', s.status === 'waiting'); } }
  $('#menu').classList.toggle('alert', waiting > 0); $('#menu').dataset.n = waiting || '';
}
$('#sf').addEventListener('input', (e) => { sideFilter = e.target.value; renderLive(); });
$('#manageBtn').onclick = () => { const on = $('#side').classList.toggle('manage'); $('#manageBtn').textContent = on ? 'Selesai' : 'Kelola'; };
$('#secLive').addEventListener('keydown', (e) => {
  const r = e.target.closest?.('.row[data-open],.row[data-wake]'); if (!r || e.target !== r) return;
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); r.dataset.wake ? wakeSession(r.dataset.wake) : openTerm(r.dataset.open); }
  else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); (e.key === 'ArrowDown' ? r.nextElementSibling : r.previousElementSibling)?.focus(); }
});
async function fillTree(dir, box, onFile) {
  const r = await api('/tree?path=' + encodeURIComponent(dir)); const items = await r.json();
  if (!Array.isArray(items)) { box.innerHTML = '<div class="empty">gagal</div>'; return; }
  box.innerHTML = '';
  for (const it of items) {
    const full = dir + '/' + it.name;
    const n = document.createElement('div'); n.className = 'n'; n.textContent = (it.dir ? '▸ ' : fileIcon(it.name) + ' ') + it.name;
    const kids = document.createElement('div'); kids.className = 'kids'; kids.hidden = true;
    n.onclick = async () => {
      if (!it.dir) return onFile(full, n);
      kids.hidden = !kids.hidden; n.textContent = (kids.hidden ? '▸ ' : '▾ ') + it.name;
      if (!kids.hidden && !kids.childElementCount) await fillTree(full, kids, onFile);
    };
    box.append(n, kids);
  }
  if (!items.length) box.innerHTML = '<div class="empty">kosong</div>';
}
$('#side').addEventListener('click', async (e) => {
  const t = e.target;
  if (t.closest('[data-act=home]')) return showTab('home');
  if (t.closest('[data-act=pair]')) return showPair();
  if (t.closest('[data-act=reload]')) return hardReload();
  if (t.closest('[data-act=notify]')) return toggleNotify();
  if (t.closest('[data-act=settings]')) return settingsTab();
  if (t.closest('[data-act=look]')) return lookTab();
  if (t.closest('[data-act=newsess]')) return chooseFolder();
  if (sessAct(t)) return;
  const k = t.closest('[data-kill]'); if (k) return killSession(k.dataset.kill);
  const row = t.closest('[data-open]'); if (row) openTerm(row.dataset.open);
});

// pilih folder untuk sesi baru: workspace yang ada, atau folder lain
function chooseFolder() {
  closeSide();
  sheet(`<h3>Sesi baru di folder…</h3><div class="list">${state.ws.map((w, i) => `<div class="row" data-new="${i}"><span>📁</span><div class="grow"><div class="t">${esc(w.name)}</div><small>${esc(w.path)}</small></div></div>`).join('') || '<div class="empty">Belum ada folder.</div>'}</div><div class="foot"><button data-c="1">Batal</button><button class="primary" data-other="1">Folder lain…</button></div>`, (sh) => {
    sh.onclick = (e) => {
      const r = e.target.closest('[data-new]');
      if (r) { closeSheet(); return newSession(state.ws[r.dataset.new].path); }
      if (e.target.dataset.c) return closeSheet();
      if (e.target.dataset.other) { closeSheet(); pickFolder(); }
    };
  });
}

// ---------- workspace picker ----------
async function pickFolder(start) {
  async function show(p) {
    const r = await api('/browse' + (p ? '?path=' + encodeURIComponent(p) : '')); const d = await r.json();
    if (!r.ok) return toast(d.error, true);
    sheet(`<h3>Pilih folder workspace</h3><div class="path">${esc(d.path)}</div>
      <div class="pathbar"><input id="pth" type="text" placeholder="Ketik / tempel path, lalu Enter" autocapitalize="off" autocomplete="off" spellcheck="false"><button data-jump="1">Buka</button></div>
      <div class="hero">${(d.shortcuts || []).map((c) => `<button data-go="${esc(c.path)}">${esc(c.name)}</button>`).join('')}</div>
      <div class="list">${d.parent ? '<div class="row" data-go="' + esc(d.parent) + '">⬆ ..</div>' : ''}${d.dirs.map((n) => `<div class="row" data-go="${esc(d.path.replace(/\/$/, '') + '/' + n)}">📁 <div class="grow t">${esc(n)}</div></div>`).join('') || '<div class="empty">Tidak ada subfolder.</div>'}</div>
      <div class="foot"><button data-c="1">Batal</button><button class="primary" data-pick="${esc(d.path)}">Pilih folder ini</button></div>`, (s) => {
      const inp = $('#pth', s), jump = () => { if (inp.value.trim()) show(inp.value.trim()); };
      inp.onkeydown = (e) => { if (e.key === 'Enter') jump(); };
      s.onclick = async (e) => {
        if (e.target.dataset.jump) return jump();
        const go = e.target.closest('[data-go]'); if (go) return show(go.dataset.go);
        if (e.target.dataset.c) return closeSheet();
        if (e.target.dataset.pick) {
          const r2 = await api('/workspaces', 'POST', { path: e.target.dataset.pick });
          if (!r2.ok) return toast((await r2.json()).error, true);
          state.ws = await r2.json(); closeSheet(); renderHome(); toast('Folder ditambahkan'); newSession(e.target.dataset.pick);
        }
      };
    });
  }
  show(start);
}

// ---------- sesi ----------
async function newSession(cwd, resume) {
  let r = await api('/sessions', 'POST', { cwd, resume });
  if (r.status === 403) {
    if (!(await ask('Folder belum jadi workspace', `${cwd}\nTambahkan sebagai workspace lalu lanjut?`, 'Tambahkan'))) return;
    const w = await api('/workspaces', 'POST', { path: cwd });
    if (!w.ok) return toast((await w.json()).error, true);
    state.ws = await w.json();
    r = await api('/sessions', 'POST', { cwd, resume });
  }
  const j = await r.json(); if (!r.ok) return toast(j.error || 'gagal membuat sesi', true);
  await refreshLive(); openTerm(j.id);
}
async function killSession(id) {
  if (!(await ask('Matikan sesi?', 'Proses nscc/claude di sesi ini akan dihentikan.', 'Matikan'))) return;
  await api('/sessions/' + id, 'DELETE'); closeTab('t:' + id); await refreshLive(); renderHome();
}
async function pinSession(id, pinned) {
  const r = await api(`/sessions/${id}/pin`, 'POST', { pinned }); const j = await r.json().catch(() => ({}));
  if (!r.ok) return toast(j.error || 'Gagal mengubah pin', true);
  toast(pinned ? 'Di-pin: selalu di atas daftar' : 'Pin dilepas'); await refreshLive(); renderHome();
}
async function sleepSession(id) {
  const s = state.live.find((x) => x.id === id);
  const warn = s?.status === 'working' ? 'Claude sedang bekerja, pekerjaannya akan terputus. ' : '';
  if (!(await ask('Jeda sesi?', warn + 'Proses dihentikan agar RAM lega. Percakapan tetap tersimpan dan bisa dilanjutkan lagi kapan saja. Proses latar (mis. dev server) ikut berhenti.', 'Jeda'))) return;
  const r = await api(`/sessions/${id}/sleep`, 'POST'); const j = await r.json().catch(() => ({}));
  if (!r.ok) return toast(j.error || 'Gagal menjeda', true);
  closeTab('t:' + id); toast('Sesi dijeda ⏸'); await refreshLive(); renderHome();
}
async function wakeSession(key) {
  toast('Melanjutkan sesi…');
  const r = await api(`/sleeping/${encodeURIComponent(key)}/wake`, 'POST'); const j = await r.json().catch(() => ({}));
  if (!r.ok) return toast(j.error || 'Gagal melanjutkan', true);
  await refreshLive(); renderHome(); openTerm(j.id);
}
async function forgetSleeping(key) {
  if (!(await ask('Hapus dari daftar?', 'Catatan sesi yang dijeda ini dihapus dari daftar. Percakapannya tetap ada di Riwayat sesi.', 'Hapus'))) return;
  await api(`/sleeping/${encodeURIComponent(key)}`, 'DELETE'); await refreshLive(); renderHome();
}
/** Tombol pin / jeda / lanjut: dipakai sidebar dan Beranda. */
function sessAct(t) {
  let b;
  if ((b = t.closest('[data-pin]'))) { pinSession(b.dataset.pin, b.dataset.on === '1'); return true; }
  if ((b = t.closest('[data-sleep]'))) { sleepSession(b.dataset.sleep); return true; }
  if ((b = t.closest('[data-wake]'))) { wakeSession(b.dataset.wake); return true; }
  if ((b = t.closest('[data-forget]'))) { forgetSleeping(b.dataset.forget); return true; }
  return false;
}
function openTerm(id) {
  const s = state.live.find((x) => x.id === id);
  if (!s) { toast('Sesi tidak ditemukan', true); return refreshLive(); }
  termTab(id, labelFor(s));
}
// ---------- notifikasi ----------
let swReg = null;
async function notifyOn() {
  if (!('Notification' in window) || !('serviceWorker' in navigator)) return false;
  swReg = swReg || await navigator.serviceWorker.register('/sw.js').catch(() => null);
  return Boolean(swReg) && Notification.permission === 'granted' && store.get('notify', false);
}
async function toggleNotify() {
  if (!('Notification' in window) || !('serviceWorker' in navigator)) return toast('Browser ini tidak mendukung notifikasi. Di iPhone: Bagikan → Tambah ke Layar Utama dulu.', true);
  if (store.get('notify', false)) { store.set('notify', false); renderNotifyBtn(); return toast('Notifikasi dimatikan'); }
  const p = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
  if (p !== 'granted') return toast('Izin notifikasi ditolak', true);
  store.set('notify', true); await notifyOn(); renderNotifyBtn(); toast('Notifikasi aktif');
}
function renderNotifyBtn() { const b = $('#notifyBtn'); if (!b) return; const on = store.get('notify', false); b.innerHTML = `<span class="ic">${on ? '🔔' : '🔕'}</span><span class="lb">Notif. ${on ? 'aktif' : 'mati'}</span>`; b.title = on ? 'Notifikasi aktif (ketuk untuk mematikan)' : 'Notifikasi mati (ketuk untuk mengaktifkan)'; }
navigator.serviceWorker?.addEventListener('message', (e) => { if (e.data?.open) openTerm(e.data.open); });
const waitSince = new Map(), workSince = new Map(), notified = new Set();
async function maybeNotify(s) {
  const now = Date.now(), visible = !document.hidden;
  if (s.status === 'waiting') { if (!waitSince.has(s.id)) waitSince.set(s.id, now); } else waitSince.delete(s.id);
  if (s.status === 'working') { if (!workSince.has(s.id)) workSince.set(s.id, now); }
  let kind = null;
  if (s.status === 'waiting' && now - waitSince.get(s.id) >= 5000 && !notified.has(s.id + ':w')) { kind = 'w'; notified.add(s.id + ':w'); }
  if (s.status !== 'waiting') notified.delete(s.id + ':w');
  if (s.status === 'idle' && workSince.has(s.id)) { const long = now - workSince.get(s.id) > 20000; workSince.delete(s.id); if (long) kind = kind || 'd'; }
  if (!kind || visible || !(await notifyOn())) return;
  // teks tetap: tidak membocorkan isi percakapan ke layar kunci
  swReg.showNotification(kind === 'w' ? 'Claude menunggu Anda' : 'Claude selesai', { body: labelFor(s), tag: s.id + kind, data: { id: s.id }, vibrate: [80] });
}

// Membaca dialog Claude Code dari isi layar terminal -> struktur {title, body, detail, opts, kind}.
// Dipakai chat dan kartu "Perlu jawaban" di Beranda, jadi keduanya selalu sama.
const RULE = /^[\s─━═\-_│┃╭╮╰╯┌┐└┘▔▁▂▕▏]+$/;
function readDialog(t) {
  const lines = t.split('\n').slice(-40).map((l) => l.replace(/\s+$/, ''));
  const trust = /Is this a project you created or one you trust|Yes, I trust this folder/i.test(t);
  const mcp = !trust && /MCP server/i.test(t) && /Continue without using this MCP server|Use this (and all future )?MCP server/i.test(t);
  // pilihan = blok baris berindentasi di sekitar baris ❯ TERAKHIR (yang sebelumnya adalah prompt lama di scrollback)
  const cur = lines.map((l, k) => (/^\s*❯\s+\S/.test(l) ? k : -1)).filter((k) => k >= 0).pop() ?? -1;
  let a = cur, b = cur;
  if (cur >= 0) {
    while (a > 0 && /^\s{2,}\S/.test(lines[a - 1]) && lines[a - 1].trim()) a--;
    while (b + 1 < lines.length && /^\s{2,}\S/.test(lines[b + 1]) && !/enter to confirm|esc to|tab to amend/i.test(lines[b + 1])) b++;
  }
  const label = (l) => l.replace(/^\s*[❯>]?\s*/, '').replace(/^\d+[.)]\s*/, '').trim();
  const good = (o) => /^(yes|use this)(?!.*(always|all future|auto mode|don.t ask|allow all|during this session|all edits|for this session))/i.test(o);
  const bad = (o) => /^(no\b|continue without|deny|reject)/i.test(o);
  // Menu bernomor ("1. Pilihan" + baris penjelasan di bawahnya): hanya baris bernomor yang jadi tombol.
  const NUM = /^\s*[❯>]?\s*\d+[.)]\s+\S/;
  const run = cur < 0 ? [] : lines.slice(a, b + 1);
  const numbered = run.filter((l) => NUM.test(l));
  // "Nama   penjelasan" (kolom dipisah ≥2 spasi, mis. menu model): nama jadi tombol, penjelasan jadi teks kecil
  const scrolls = run.some((l) => /[↑↓]\s*\d+ more/.test(l)) || /^\s*[↑↓]\s*\d+ more/m.test(lines.slice(Math.max(0, cur - 8), cur + 9).join('\n'));
  const opts = (numbered.length >= 2 || (scrolls && numbered.length) ? numbered : run).map(label).filter(Boolean).map((o) => {
    const [name, ...rest] = o.split(/\s{2,}/);
    const cur = /[✔✓]\s*$/.test(name);
    const lb = name.replace(/\s*[✔✓]\s*$/, '').trim();
    return { label: lb, desc: rest.join(' ').trim(), cur, rank: good(lb) ? 0 : bad(lb) ? 2 : 1 };
  });
  // pertanyaan = baris tak kosong tepat di atas pilihan; detail = baris di atasnya sampai batas kotak
  if (numbered.length >= 2) { const f = lines.findIndex((l, k) => k >= a && NUM.test(l)); if (f > a) a = f; }
  let q = a - 1; while (cur >= 0 && q >= 0 && (!lines[q].trim() || RULE.test(lines[q]))) q--;
  const det = [];
  const unbox = (l) => l.replace(/^\s*[│┃]\s?/, '').replace(/\s?[│┃]\s*$/, '');
  if (cur >= 0) for (let k = q - 1; k >= 0 && det.length < 8; k--) {
    const l = lines[k];
    if (/^\s*[╭┌]/.test(l)) break;                       // batas atas kotak
    if (RULE.test(l)) { if (det.length) break; continue; }  // garis penutup kotak/pemisah di bawah detail dilewati
    if (!l.trim()) { if (det.length) break; continue; }
    det.unshift(unbox(l));
  }
  const ind = Math.min(...det.map((l) => l.match(/^\s*/)[0].length), 99);
  let detail = det.map((l) => l.slice(ind === 99 ? 0 : ind)).join('\n');
  let title = cur >= 0 && q >= 0 ? lines[q].trim() : '', body = '', kind = 'ask';
  if (trust) {
    kind = 'trust'; title = 'Percayai folder ini?';
    body = 'Claude Code bisa membaca, mengubah, dan menjalankan berkas di folder ini. Pilih "Yes" hanya untuk folder Anda sendiri.';
    const w = lines.findIndex((l) => /Accessing workspace/i.test(l)); detail = w >= 0 ? (lines.slice(w + 1).find((l) => l.trim()) || '').trim() : '';
  } else if (mcp) {
    kind = 'mcp'; title = 'MCP server baru ditemukan';
    body = 'Server MCP bisa menjalankan kode di Mac Anda. Izinkan hanya bila Anda mengenal proyek ini.';
    detail = (lines.find((l) => /MCP server/i.test(l) && !/Continue without|Use this/i.test(l)) || '').trim();
  } else if (opts.length >= 2 && !/[?:]$/.test(title) && det.length && det[0].trim().length <= 40) {
    // "Select model" + baris penjelasan di bawahnya
    detail = [...det.slice(1), title].map((l) => l.trim()).filter((l) => l && !RULE.test(l)).join('\n');
    title = det[0].trim();
  } else if (opts.length >= 2 && title && title.length <= 60 && !RULE.test(title)) {
    // judul pendek tanpa tanda tanya (mis. "Select model") tetap dipakai apa adanya
    detail = detail.split('\n').filter((l) => l.trim() && !RULE.test(l) && l.trim() !== title).join('\n');
  } else if (!title || title.length > 140 || !/[?:]$/.test(title)) {
    // bukan pertanyaan yang jelas: tampilkan beberapa baris terakhir apa adanya
    detail = detail || lines.filter((l) => l.trim() && !RULE.test(l)).slice(-6).join('\n');
    title = 'Claude butuh jawaban Anda';
  }
  if (/proceed|allow|permission/i.test(title) && kind === 'ask') kind = 'perm';
  const esc_ = cur >= 0 && /esc to (cancel|exit|go back)/i.test(lines.slice(b + 1).join('\n'));
  // daftar terpotong (layar terminal pendek): sediakan tombol gulung
  const near = lines.slice(Math.max(0, cur - 8), cur + 9).join('\n');
  const up = cur >= 0 && /^\s*↑\s*\d+ more/m.test(near), down = cur >= 0 && /^\s*↓\s*\d+ more/m.test(near);
  if (cur >= 0 && opts.length && /^\s*(Select model|⌕ Search models.*)\s*$/m.test(t)) { title = 'Select model'; detail = up || down ? 'Daftarnya terpotong. Pakai ▲ ▼ untuk melihat model lain.' : ''; }
  return { kind, title, body, detail, opts, cancel: esc_, up, down };
}
const dkey = (d) => d.kind + d.title + d.detail + d.opts.map((o) => o.label + (o.cur ? '*' : '')).join('|') + !!d.up + !!d.down;
function dialogHtml(d) {
  const sorted = [...d.opts].sort((x, y) => x.rank - y.rank); // yang aman/ya di atas, penolakan di bawah
  const btn = (o) => `<button data-choose="${esc(o.label)}" title="${esc(o.label)}" class="${o.rank === 0 ? 'primary' : o.rank === 2 ? 'danger' : ''}">${esc(o.label.length > 90 ? o.label.slice(0, 88) + '…' : o.label)}${o.cur ? ' <i class="cur">dipakai</i>' : ''}${o.desc ? `<small>${esc(o.desc)}</small>` : ''}</button>`;
  const list = sorted.length >= 2 || d.up || d.down;
  const nav = (k, t) => `<button class="cancel" data-k="${k}">${t}</button>`;
  const opts = list ? (d.up ? nav('Up', '▲ sebelumnya') : '') + sorted.map(btn).join('') + (d.down ? nav('Down', '▼ berikutnya') : '')
    : '<button class="primary" data-k="1">1 · Ya</button><button data-k="2">2</button><button data-k="3">3</button><button data-k="Enter">Enter</button><button data-k="Escape" class="danger">Esc</button>';
  return `<div class="dlg k-${d.kind}"><div class="dt"><span class="dot waiting"></span>${esc(d.title)}</div>${d.body ? `<p class="db">${esc(d.body)}</p>` : ''}${d.detail ? `<pre class="dd">${esc(d.detail)}</pre>` : ''}<div class="dopts${list ? '' : ' dfb'}">${opts}${d.cancel && list ? '<button class="cancel" data-k="Escape">Batal (Esc)</button>' : ''}</div></div>`;
}
const dlgs = new Map(); // id -> dialog yang sedang menunggu (untuk kartu di Beranda)
async function refreshDialogs() {
  const waiting = state.live.filter((x) => x.status === 'waiting');
  for (const id of [...dlgs.keys()]) if (!waiting.some((x) => x.id === id)) dlgs.delete(id);
  let changed = false;
  await Promise.all(waiting.map(async (x) => {
    try { const t = await (await api(`/sessions/${x.id}/capture`)).text(); const d = readDialog(t); const k = dkey(d); if (dlgs.get(x.id)?.k !== k) { dlgs.set(x.id, { ...d, k }); changed = true; } } catch {}
  }));
  return changed;
}
async function refreshLive() {
  const prev = new Map(state.live.map((s) => [s.id, s.status]));
  [state.live, state.sleep] = await Promise.all([json('/sessions'), json('/sleeping')]);
  renderLive();
  let waiting = 0;
  for (const s of state.live) {
    maybeNotify(s);
    if (s.status === 'waiting') { waiting++; if (prev.get(s.id) && prev.get(s.id) !== 'waiting' && current !== 't:' + s.id) { toast(`${labelFor(s)} menunggu jawaban Anda`, true, { label: 'Jawab', run: () => openTerm(s.id) }); navigator.vibrate?.(60); } }
  }
  document.title = (waiting ? `(${waiting}) ` : '') + 'nscc';
  await refreshDialogs();
  if (current === 'home') { renderHome(); refreshStats(); }
}

// ---------- beranda ----------
function renderHomeForce() { const a = document.activeElement; if (a?.id === 'hq') a.blur(); renderHome(); $('#hq')?.focus(); }
let histQuery = '', searchTimer = null, searchSeq = 0;
const hl = (text, terms) => { let h = esc(text); for (const t of terms) h = h.replace(new RegExp('(' + t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'ig'), '<mark>$1</mark>'); return h; };
async function runSearch(q, keep) {
  const my = ++searchSeq; const out = $('#hres'); if (!out) return;
  if (!keep) out.innerHTML = '<div class="empty">Mencari…</div>';
  let d; try { d = await json('/history/search?q=' + encodeURIComponent(q)); } catch { return; }
  if (my !== searchSeq || !$('#hres')) return;
  const terms = q.toLowerCase().split(/\s+/).filter((t) => t.length >= 2);
  const note = d.ready ? '' : `<div class="empty">⏳ Masih mengindeks percakapan lama (${d.done}/${d.total}). Hasil bisa belum lengkap.</div>`;
  $('#hres').innerHTML = note + (d.results.length ? d.results.map((h) => `<div class="row hit" data-resume="${h.id}" data-cwd="${esc(h.cwd)}"><div class="grow"><div class="t">${hl(h.title, terms)}</div><div class="snip">${hl(h.snippet, terms)}</div><small>${esc(base(h.cwd))} · ${ago(h.mtime)} · ${h.hits}× cocok</small></div><span class="badge">lanjutkan</span></div>`).join('') : '<div class="empty">Tidak ada yang cocok.</div>');
}
const fmtN = (n) => n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(n >= 1e5 ? 0 : 1) + 'k' : String(n);
let statsBusy = false, statsAt = 0;
async function refreshStats(force) {
  if (statsBusy || (!force && Date.now() - statsAt < 20000)) return; statsBusy = true; statsAt = Date.now();
  try { state.stats = await json('/stats'); state.stats.account ??= null; if (current === 'home') renderHome(); if (Object.values({ ...state.stats.live, ...state.stats.hist }).some((u) => !u.complete)) setTimeout(() => refreshStats(true), 3000); } catch {} finally { statsBusy = false; }
}
function until(ms) {
  const m = Math.max(0, Math.round((ms - Date.now()) / 60000));
  if (m < 60) return m + ' mnt';
  if (m < 2880) return Math.floor(m / 60) + ' j ' + (m % 60) + ' mnt';
  return Math.floor(m / 1440) + ' hr ' + Math.floor((m % 1440) / 60) + ' j';
}
const DAYS = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];
function clockAt(ms) {
  const d = new Date(ms), n = new Date(), hm = d.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', hour12: false }).replace('.', ':');
  const day0 = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day0(d) - day0(n)) / 86400000);
  return (diff === 0 ? 'hari ini' : diff === 1 ? 'besok' : DAYS[d.getDay()] + ' ' + d.getDate() + '/' + (d.getMonth() + 1)) + ' pukul ' + hm;
}
function countdown(ms) {
  let t = Math.max(0, Math.ceil((ms - Date.now()) / 1000));
  const d = Math.floor(t / 86400), h = Math.floor((t % 86400) / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60, p = (x) => String(x).padStart(2, '0');
  return d ? `${d}h ${h}j ${p(m)}m` : h ? `${h}j ${p(m)}m ${p(sec)}d` : `${p(m)}:${p(sec)}`;
}
// satu timer untuk semua hitung mundur di halaman: <span data-cd="epochMs" data-done="teks">
setInterval(() => {
  for (const el of document.querySelectorAll('[data-cd]')) {
    const ms = Number(el.dataset.cd);
    if (ms <= Date.now()) { if (el.dataset.done !== undefined && el.textContent !== el.dataset.done) { el.textContent = el.dataset.done; el.classList.add('ready'); el.dispatchEvent(new CustomEvent('cd-done', { bubbles: true })); } continue; }
    el.textContent = countdown(ms);
    el.classList.toggle('soon', ms - Date.now() < 60000);
  }
}, 1000);
function accountCard(a) {
  if (!a) return '';
  const one = (label, w) => {
    if (!w) return '';
    const pct = Math.min(100, Math.round(w.pct)), lvl = pct >= 85 ? 'bad' : pct >= 65 ? 'warn' : 'ok';
    const reset = w.resetsAt && w.resetsAt > Date.now() ? 'reset ' + until(w.resetsAt) + ' lagi' : 'sudah reset';
    return `<div class="stat"><div class="srow"><span>${label} <b>${pct}%</b> terpakai</span><span class="${lvl}">sisa ${100 - pct}%</span></div><div class="sbar"><i class="${lvl}" style="width:${pct}%"></i></div><div class="srow dim"><span>${reset}</span></div></div>`;
  };
  const stale = a.age > 900 ? `<small class="stale">data ${Math.round(a.age / 60)} mnt lalu (diperbarui saat ada sesi Claude yang aktif)</small>` : '';
  return `<h2>Akun Claude</h2><div class="card acct">${one('Batas 5 jam', a.fiveHour)}${one('Batas mingguan', a.sevenDay)}${stale}</div>`;
}
function statBar(u) {
  if (!u) return '<div class="stat none">belum ada data token</div>';
  const pct = Math.min(100, Math.round(u.context / u.window * 100)), left = Math.max(0, u.window - u.context);
  const lvl = pct >= 85 ? 'bad' : pct >= 65 ? 'warn' : 'ok';
  const model = u.model.replace(/^claude-/, '');
  return `<div class="stat"><div class="sbar"><i class="${lvl}" style="width:${pct}%"></i></div>
    <div class="srow"><span>Konteks <b>${fmtN(u.context)}</b> / ${fmtN(u.window)} (${pct}%)</span><span class="${lvl}">sisa ${fmtN(left)}</span></div>
    <div class="srow dim"><span>${esc(model)} · ${u.turns} balasan</span><span>${u.complete ? '' : '⏳ '}↓${fmtN(u.input + u.cacheRead + u.cacheWrite)} ↑${fmtN(u.output)}</span></div></div>`;
}
function renderHome() {
  const pane = tabs.get('home')?.pane; if (!pane) return;
  if (document.activeElement?.id === 'hq') return; // jangan ganggu saat sedang mengetik
  const box = pane.firstElementChild; const top = box.scrollTop;
  const ORD = { waiting: 0, working: 1, idle: 2 };
  const sorted = [...state.live].sort((x, y) => (y.pinned ? 1 : 0) - (x.pinned ? 1 : 0) || (ORD[x.status] ?? 3) - (ORD[y.status] ?? 3));
  const attn = sorted.filter((s) => s.status === 'waiting').map((s) => { const d = dlgs.get(s.id); return `<div class="card attn" data-sid="${s.id}"><div class="h"><span class="grow">${esc(labelFor(s))}</span><button class="sm" data-open="${s.id}">Buka sesi</button></div>${d ? dialogHtml(d) : '<small>Membaca layar…</small>'}</div>`; }).join('');
  const zzs = [...state.sleep].sort((x, y) => (y.pinned ? 1 : 0) - (x.pinned ? 1 : 0)).map((r) => `<div class="card zz"><div class="h"><span>⏸</span><div class="grow">${r.pinned ? '★ ' : ''}${esc(base(r.cwd))}</div><span class="badge">dijeda</span></div><small>${esc(r.cwd)}</small><div class="acts"><button class="primary" data-wake="${esc(r.key)}">▶ Lanjutkan</button><button class="danger" data-forget="${esc(r.key)}">Hapus</button></div></div>`).join('');
  const ws = state.ws.map((w, i) => `<div class="card"><div class="h"><span>📁</span><div class="grow">${esc(w.name)}</div></div><small>${esc(w.path)}</small><div class="acts"><button class="primary" data-new="${i}">▶ Sesi baru</button><button class="danger" data-rm="${i}">Hapus</button></div></div>`).join('');
  const hist = state.hist.slice(0, 20).map((h) => `<div class="row" data-resume="${h.id}" data-cwd="${esc(h.cwd)}"><div class="grow"><div class="t">${esc(h.title)}</div><small>${esc(base(h.cwd))} · ${ago(h.mtime)}</small>${statBar(state.stats.hist[h.id])}</div><span class="badge">lanjutkan</span><button class="sm" data-hide="${h.id}" title="Sembunyikan dari riwayat">✕</button></div>`).join('');
  const html = `<div class="hero"><button class="primary" data-addws="1">＋ Tambah folder</button></div>
    <div id="attnBox"></div>
    ${accountCard(state.stats.account)}
    ${state.live.length ? '' : '<div class="empty">Belum ada sesi. Mulai dari folder di bawah.</div>'}
    ${zzs ? `<h2>⏸ Sesi dijeda <span class="cnt">${state.sleep.length}</span></h2><div class="grid">${zzs}</div>` : ''}
    <h2>Folder</h2>${ws ? `<div class="grid">${ws}</div>` : '<div class="empty">Belum ada folder. Tekan “Tambah folder”.</div>'}
    <h2>Riwayat sesi</h2>
    <div class="searchbox"><input type="search" id="hq" placeholder="🔍 Cari di semua percakapan…" value="${esc(histQuery)}" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="search"></div>
    <div id="hres">${histQuery ? '' : (hist || '<div class="empty">Belum ada riwayat.</div>')}</div>`;
  const attnHtml = attn ? `<h2 class="alert">⚠ Perlu jawaban Anda <span class="cnt bad">${state.live.filter((x) => x.status === 'waiting').length}</span></h2><div class="grid attng">${attn}</div>` : '';
  // Kartu "Perlu jawaban" punya wadah sendiri: tidak ikut digambar ulang saat angka token/hitung mundur berubah.
  const oldAb = $('#attnBox', box);
  const setAttn = () => { const el = $('#attnBox', box); if (el && el.dataset.h !== attnHtml && !homePress) { el.innerHTML = attnHtml; el.dataset.h = attnHtml; } };
  // Gambar ulang hanya bila isi berubah: tombol di bawah jari/kursor tidak boleh hilang di tengah ketukan.
  if (box.dataset.h === html || homePress) { setAttn(); return; }
  const hasFocus = box.contains(document.activeElement);
  if (hasFocus && document.activeElement.tagName !== 'BODY' && /INPUT|TEXTAREA/.test(document.activeElement.tagName)) return;
  box.innerHTML = html; box.dataset.h = html;
  if (oldAb && oldAb.dataset.h === attnHtml) $('#attnBox', box).replaceWith(oldAb); else setAttn();
  if (histQuery) runSearch(histQuery, true);
  box.scrollTop = top;
}
let homePress = false; // true selama jari/mouse menekan di Beranda: jangan gambar ulang di bawah ketukan
function buildHome(pane) {
  const box = document.createElement('div'); box.className = 'home'; pane.append(box);
  box.addEventListener('pointerdown', () => { homePress = true; });
  for (const ev of ['pointerup', 'pointercancel']) window.addEventListener(ev, () => { homePress = false; });
  box.addEventListener('input', (e) => {
    if (e.target.id !== 'hq') return;
    histQuery = e.target.value.trim(); clearTimeout(searchTimer);
    if (!histQuery) { searchSeq++; const o = $('#hres'); if (o) o.innerHTML = ''; return renderHomeForce(); }
    searchTimer = setTimeout(() => runSearch(histQuery), 250);
  });
  box.addEventListener('click', async (e) => {
    const t = e.target;
    const sid = t.closest('[data-sid]')?.dataset.sid;
    if (sid && t.dataset.choose) { const r = await api(`/sessions/${sid}/choose`, 'POST', { label: t.dataset.choose }); const j = await r.json().catch(() => ({})); if (!r.ok || !j.ok) toast('Dialog sudah berubah, tidak ada yang dikirim', true); else { dlgs.delete(sid); toast('Terkirim ✓'); } setTimeout(refreshLive, 700); return; }
    if (sid && t.dataset.k) { const r = await api(`/sessions/${sid}/keys`, 'POST', { keys: t.dataset.k.split(',') }); if (!r.ok) toast((await r.json().catch(() => ({}))).error || 'Gagal mengirim tombol', true); else dlgs.delete(sid); setTimeout(refreshLive, 700); return; }
    if (t.dataset.kill) return killSession(t.dataset.kill);
    if (t.dataset.new !== undefined) return newSession(state.ws[t.dataset.new].path);
    if (t.dataset.rm !== undefined) {
      const w = state.ws[t.dataset.rm];
      if (await ask('Hapus folder dari daftar?', `${w.path}\n(Folder tidak dihapus, hanya dari daftar. Sesi yang berjalan tidak terpengaruh.)`, 'Hapus')) { state.ws = await json('/workspaces', 'DELETE', { path: w.path }); renderHome(); }
      return;
    }
    if (sessAct(t)) return;
    if (t.dataset.addws) return pickFolder();
    if (t.dataset.hide) { await api('/history/' + t.dataset.hide, 'DELETE'); state.hist = state.hist.filter((h) => h.id !== t.dataset.hide); return renderHome(); }
    const r = t.closest('[data-resume]'); if (r) return newSession(r.dataset.cwd, r.dataset.resume);
    const o = t.closest('[data-open]'); if (o) return openTerm(o.dataset.open);
  });
}

// ---------- terminal ----------
const KEYS = [
  ['⌨', 'kbd'], ['Esc', '\x1b'], ['Tab', '\t'], ['⇧Tab', '\x1b[Z'], ['Ctrl', 'ctrl'], ['Alt', 'alt'], '|',
  ['↑', '\x1b[A'], ['↓', '\x1b[B'], ['←', '\x1b[D'], ['→', '\x1b[C'], '|',
  ['Enter', '\r'], ['^C', '\x03'], ['^D', '\x04'], ['^L', '\x0c'], '|',
  ['/', '/'], ['-', '-'], ['~', '~'], ['|', '|'], ['`', '`'], ['Tempel', 'paste'],
];
const mods = { ctrl: false, alt: false };
let activeTerm = null; // { send, focus, blurKb }
function buildKeys() {
  const bar = $('#keys');
  bar.innerHTML = KEYS.map((k) => (k === '|' ? '<span class="sep"></span>' : `<button data-k="${esc(k[1])}" ${k[1] === 'ctrl' || k[1] === 'alt' ? `id="mod-${k[1]}"` : ''}>${esc(k[0])}</button>`)).join('');
  // pointerdown + preventDefault: tombol tidak mencuri fokus, jadi keyboard HP tidak menutup.
  bar.addEventListener('pointerdown', async (e) => {
    const b = e.target.closest('button'); if (!b) return; e.preventDefault();
    const k = b.dataset.k; if (!activeTerm) return;
    if (k === 'ctrl' || k === 'alt') { mods[k] = !mods[k]; b.classList.toggle('on', mods[k]); return; }
    if (k === 'kbd') return activeTerm.toggleKb();
    if (k === 'paste') { try { activeTerm.send(await navigator.clipboard.readText(), true); } catch { toast('Izin clipboard ditolak / tidak tersedia', true); } return; }
    activeTerm.send(k);
  });
}
function applyMods(d) {
  if (mods.ctrl && d.length === 1) {
    const c = d.toUpperCase().charCodeAt(0);
    if (c >= 64 && c <= 95) d = String.fromCharCode(c - 64); else if (d === ' ') d = '\0';
  }
  if (mods.alt && !d.startsWith('\x1b')) d = '\x1b' + d;
  if (mods.ctrl || mods.alt) { mods.ctrl = mods.alt = false; $('#mod-ctrl')?.classList.remove('on'); $('#mod-alt')?.classList.remove('on'); }
  return d;
}


// ---------- chat ----------
function mdInline(t) {
  return esc(t).replace(/`([^`\n]+)`/g, '<code>$1</code>').replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|[\s(])\*([^*\s][^*\n]*?)\*(?=[\s).,;:!?]|$)/g, '$1<i>$2</i>').replace(/~~([^~\n]+)~~/g, '<s>$1</s>')
    // satu kali jalan: [teks](url), [teks](path berkas), atau URL polos
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|\[([^\]\n]+)\]\(([^)\n:]+(?::\d+)?)\)|(^|[\s(>])(https?:\/\/[^\s<]+)/g, (m, label, url, flabel, file, pre, bare) => {
      if (url) return extLink(url, label);
      if (file) return `<code data-ref="${file}">${flabel}</code>`;
      const [u, rest] = splitUrl(bare);
      return pre + extLink(u, u) + rest;
    });
}
const extLink = (url, label) => `<a href="${url}" target="_blank" rel="noopener">${label}</a>`;
// Titik, koma, kurung tutup, atau kutip di ujung kalimat bukan bagian dari alamat.
function splitUrl(raw) {
  let u = raw;
  for (;;) {
    const ent = u.match(/&(quot|#39|lt|gt);.*$/);
    if (ent) { u = u.slice(0, ent.index); continue; }
    const c = u.slice(-1);
    if (/[.,;:!?'"*_~]/.test(c) && !u.endsWith('&amp;')) { u = u.slice(0, -1); continue; }
    const open = { ')': '(', ']': '[', '}': '{' }[c];
    if (open && u.split(c).length > u.split(open).length) { u = u.slice(0, -1); continue; }
    return [u, raw.slice(u.length)];
  }
}
const TBL_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const tblCells = (l) => { let t = l.trim(); if (t.startsWith('|')) t = t.slice(1); if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1); return t.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|')); };
function mdText(seg) {
  const lines = seg.split('\n'), out = []; let buf = [];
  const flush = () => { if (buf.length) { out.push(buf.join('\n')); buf = []; } };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.includes('|') && i + 1 < lines.length && TBL_SEP.test(lines[i + 1]) && lines[i + 1].includes('-') && tblCells(l).length >= 2) {
      const head = tblCells(l), al = tblCells(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : ''));
      const rows = []; let k = i + 2;
      while (k < lines.length && lines[k].includes('|') && lines[k].trim()) rows.push(tblCells(lines[k++]));
      const cell = (tag, c, x) => `<${tag}${al[x] ? ` style="text-align:${al[x]}"` : ''}>${mdInline(c)}</${tag}>`;
      flush();
      out.push(`<div class="tbl"><table><thead><tr>${head.map((c, x) => cell('th', c, x)).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${head.map((_, x) => cell('td', r[x] ?? '', x)).join('')}</tr>`).join('')}</tbody></table></div>`);
      i = k - 1; continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { buf.push('<hr>'); continue; }
    const h = l.match(/^(#{1,6}) +(.+)$/); if (h) { buf.push(`<b class="h h${Math.min(h[1].length, 4)}">${mdInline(h[2])}</b>`); continue; }
    const q = l.match(/^> ?(.*)$/); if (q) { buf.push(`<span class="quote">${mdInline(q[1])}</span>`); continue; }
    const li = l.match(/^(\s*)[-*] (.+)$/); if (li) { buf.push(`${li[1]}• ${mdInline(li[2])}`); continue; }
    buf.push(mdInline(l));
  }
  flush();
  return out.join('\n').replace(/\n(<div class="tbl">)/g, '$1').replace(/(<\/table><\/div>)\n/g, '$1');
}
// Salin ke clipboard. navigator.clipboard hanya ada di HTTPS/localhost; untuk sisanya pakai cara lama.
async function copyText(text) {
  try { if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; } } catch {}
  try {
    const ta = document.createElement('textarea'); ta.value = text; ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;font-size:16px'; document.body.append(ta);
    ta.focus(); ta.select(); ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy'); ta.remove(); return ok;
  } catch { return false; }
}
const cblockHtml = (label, body, prose) => `<div class="cblock${prose ? ' prose' : ''}"><div class="chead"><span>${esc(label)}</span><button class="copy" data-copy="1" aria-label="Salin ke clipboard">📋 Salin</button></div><pre class="code">${esc(body)}</pre></div>`;
// Draf pesan (mis. untuk client) yang Claude tulis di antara dua garis "---", diawali kata seperti "draf/pesan/kirim".
// Ditampilkan apa adanya (format WhatsApp *tebal* tetap), supaya yang terlihat = yang tersalin.
function splitDraft(seg) {
  const lines = seg.split('\n'), idx = lines.map((l, k) => (/^\s*-{3,}\s*$/.test(l) ? k : -1)).filter((k) => k >= 0);
  for (let n = 0; n + 1 < idx.length; n++) {
    const a = idx[n], b = idx[n + 1];
    if (b - a < 4) continue;
    const before = lines.slice(Math.max(0, a - 3), a).join(' ');
    if (!/draf|draft|pesan|kirim|contoh|whatsapp|\bwa\b|grup|klien|client/i.test(before)) continue;
    return [lines.slice(0, a).join('\n'), lines.slice(a + 1, b).join('\n').replace(/^\n+|\n+$/g, ''), lines.slice(b + 1).join('\n')];
  }
  return null;
}
function md(src) {
  const parts = String(src).split(/```/);
  return parts.map((seg, i) => {
    if (i % 2) {
      const nl = seg.indexOf('\n'), lang = (nl >= 0 ? seg.slice(0, nl) : '').trim().toLowerCase(), body = nl >= 0 ? seg.slice(nl + 1) : seg;
      // tanpa bahasa / teks biasa (mis. draf pesan ke client): baris dibungkus agar enak dibaca; kode asli tetap gulir ke samping
      const prose = !lang || /^(text|txt|md|markdown|plain|plaintext|pesan|message)$/.test(lang);
      return cblockHtml(lang || 'teks', body.replace(/\n$/, ''), prose);
    }
    const d = splitDraft(seg);
    return d ? mdText(d[0]) + cblockHtml('draf pesan', d[1], true) + mdText(d[2]) : mdText(seg);
  }).join('');
}
const TOOL_ICON = { Bash: '⌘', Read: '📖', Edit: '✏️', Write: '📝', Grep: '🔎', Glob: '🔎', WebFetch: '🌐', WebSearch: '🌐', Task: '🤖', Agent: '🤖' };
function diffHtml(o, n) {
  const side = (t, cls, sign) => String(t).split('\n').map((l) => `<div class="${cls}">${sign} ${esc(l)}</div>`).join('');
  return `<div class="diff">${side(o, 'del', '−')}${side(n, 'add', '+')}</div>`;
}
function toolHtml(b) {
  const head = `<div class="tool"><span>${TOOL_ICON[b.name] || '🔧'} ${esc(b.name)}</span><small>${esc(b.summary || '')}</small></div>`;
  return b.old !== undefined ? head + `<details class="res" open><summary>perubahan</summary>${diffHtml(b.old, b.new)}</details>` : head;
}
function resultHtml(b) {
  return `<details class="res${b.err ? ' err' : ''}"><summary>${b.err ? '⚠ error' : 'hasil'}</summary><pre>${esc(b.text || '')}</pre></details>`;
}
function renderMsg(m) {
  const el = document.createElement('div'); el.className = 'msg-' + m.role;
  let html = '', run = [];
  const flush = () => {
    if (!run.length) return;
    const tools = run.filter((x) => x.t === 'tool').length;
    const inner = run.map((x) => (x.t === 'tool' ? toolHtml(x) : resultHtml(x))).join('');
    const failed = run.some((x) => x.err);
    html += tools >= 3 ? `<details class="group${failed ? ' err' : ''}"><summary>🔧 ${tools} langkah${failed ? ' · ada error' : ''}</summary>${inner}</details>` : inner;
    run = [];
  };
  for (const b of m.blocks) {
    if (b.t === 'tool' || b.t === 'result') { run.push(b); continue; }
    flush();
    if (b.t === 'text') html += `<div class="bubble ${m.role}">${md(b.text)}</div>`;
    else if (b.t === 'image') html += `<div class="tool"><span>🖼 gambar</span></div>`;
    else if (b.t === 'compact') html += `<details class="compact"><summary>🗜 Percakapan diringkas (compact) — ketuk untuk lihat ringkasan</summary><div class="cbody">${esc(b.text || '')}</div></details>`;
    else if (b.t === 'local') html += `<div class="local${b.err ? ' err' : ''}"><span>⎿</span><div>${esc(b.text || '')}</div></div>`;
  }
  flush();
  el.innerHTML = html;
  if (m.role === 'assistant') {
    const texts = m.blocks.filter((b) => b.t === 'text');
    el.querySelectorAll('.bubble.assistant').forEach((bub, k) => {
      const raw = (texts[k]?.text || '').trim(); if (raw.length < 60) return;
      const row = document.createElement('div'); row.className = 'bfoot';
      row.innerHTML = '<button class="copy sm" data-copyall="1" aria-label="Salin seluruh balasan">📋 Salin balasan</button>';
      row.firstChild._raw = raw; bub.append(row);
    });
  }
  return el;
}
function buildChat(id, pane, getStatus, send) {
  const box = document.createElement('div'); box.className = 'chat';
  box.innerHTML = `<div class="feed"><div class="msg">Memuat percakapan…</div></div>
    <button class="jump" hidden>⬇ <span></span></button>
    <div class="ask" hidden></div>
    <div class="tray" hidden></div>
    <div class="vstat" hidden></div>
    <div class="composer"><label class="clip" aria-label="Lampirkan berkas" title="Lampirkan gambar / berkas">📎<input type="file" multiple></label><textarea rows="1" placeholder="Pesan… ketik / untuk perintah" enterkeyhint="send" autocapitalize="sentences"></textarea><button class="mic" data-mic="1" aria-label="Bicara" title="Dengar terus: bicara, lalu ucapkan kirim atau hapus">🎤</button><button class="primary" data-send="1" aria-label="Kirim">➤</button></div>
    <div class="drop" hidden>Lepaskan untuk melampirkan</div>
    <div class="quick" hidden><button data-q="Escape" data-key="work">⏹ Esc / Stop</button><button data-q="C-c" data-key="work">^C</button><button data-q="BTab" data-key="slash">⇧Tab mode</button><button data-q="/clear" data-cmd="/clear">/clear</button><button data-q="/compact" data-cmd="/compact">/compact</button><button data-t="/proxy-account" data-cmd="/proxy-account">👤 /proxy-account</button><button data-t="/proxy-model" data-cmd="/proxy-model">🔀 /proxy-model</button><button data-t="/proxy-force" data-cmd="/proxy-force">🚨 /proxy-force</button></div>`;
  const feed = $('.feed', box), ta = $('textarea', box), ask = $('.ask', box);
  let next = null, empty = true, stick = true, closed = false, timer, busy = false, unseen = 0;
  // Langkah tool berurutan (tiap langkah = pesan terpisah di transkrip) digabung jadi satu grup.
  let run = null;
  // Path berkas di balasan Claude jadi tautan ke pratinjau panel kanan (hanya yang benar-benar ada di workspace).
  const refCache = new Map();
  const PATH_RE = /(?:~\/|\.{1,2}\/|\/)?[\w@+-][\w.@+-]*(?:\/[\w.@+-]+)+\/?|\b[\w@+-][\w.@+-]*\.(?:pdf|mp4|m4v|mov|webm|mp3|m4a|wav|ogg|png|jpe?g|gif|webp|svg|md|txt|json|html?|css|js|mjs|ts|tsx|jsx|py|php|dart|sh|ya?ml|csv|sql|env)\b/g;
  const looksPath = (t) => t.length < 300 && (t.includes('/') || /\.[A-Za-z0-9]{1,5}$/.test(t)) && !/^(https?:)?\/\//.test(t) && (/^[~\/.\w@+-][\w.@+\/~()\[\]-]*$/.test(t) || /^~?\/[^\n<>|*?"]+\.[A-Za-z0-9]{1,5}$/.test(t));
  // "berkas.ts:12" atau titik di akhir kalimat tidak ikut jadi nama berkas
  const cleanRef = (t) => t.replace(/(:\d+){1,2}$/, '').replace(/[.]+$/, '');
  async function linkify(el) {
    const cwd = state.live.find((x) => x.id === id)?.cwd; if (!cwd) return;
    const slots = [];
    el.querySelectorAll('.bubble.assistant').forEach((b) => {
      b.querySelectorAll('code').forEach((c) => { const t = cleanRef((c.dataset.ref || c.textContent).trim()); if (!c.closest('pre, a') && looksPath(t)) slots.push({ node: c, text: t }); });
      const w = document.createTreeWalker(b, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.parentElement.closest('pre, a, code, .fref') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT) });
      for (let n; (n = w.nextNode());) { PATH_RE.lastIndex = 0; if (PATH_RE.test(n.nodeValue)) slots.push({ node: n }); }
    });
    if (!slots.length) return;
    const want = new Set();
    for (const s of slots) { if (s.text) want.add(s.text); else for (const m of s.node.nodeValue.matchAll(PATH_RE)) want.add(cleanRef(m[0])); }
    const need = [...want].filter((p) => !refCache.has(cwd + '\n' + p));
    if (need.length) { try { const r = await json('/resolve', 'POST', { cwd, paths: need }); for (const p of need) refCache.set(cwd + '\n' + p, r[p] || null); } catch { return; } }
    const info = (p) => refCache.get(cwd + '\n' + p);
    // Gambar yang disebut Claude (screenshot, hasil render, dst.): tampil langsung di bawah balon, tanpa buka Finder.
    const shown = new Set();
    const addThumb = (node, r) => {
      const b = node.closest('.bubble'); if (!b || !r.img || shown.has(b.dataset.tk + r.abs)) return;
      b.dataset.tk = b.dataset.tk || Math.random().toString(36).slice(2); shown.add(b.dataset.tk + r.abs);
      let box = b.querySelector('.athumbs'); if (!box) { box = document.createElement('div'); box.className = 'athumbs'; const ft = b.querySelector('.bfoot'); ft ? b.insertBefore(box, ft) : b.append(box); }
      const a = document.createElement('a'); a.className = 'athumb fref'; a.dataset.p = r.abs; a.title = base(r.abs);
      a.innerHTML = `<img loading="lazy" src="${fileUrl(r.abs)}" alt="${esc(base(r.abs))}"><small>${esc(base(r.abs))}</small>`;
      box.append(a);
    };
    const mk = (text, r, tag) => { const a = document.createElement(tag); a.className = 'fref'; a.dataset.p = r.abs; a.dataset.dir = r.dir ? '1' : ''; a.textContent = text; a.title = 'Buka pratinjau'; return a; };
    for (const s of slots) {
      if (!s.node.isConnected) continue;
      if (s.text) { const r = info(s.text); if (r) { addThumb(s.node, r); s.node.replaceWith(mk(s.node.textContent, r, 'code')); } continue; }
      const val = s.node.nodeValue, frag = document.createDocumentFragment(); let last = 0, hit = false;
      for (const m of val.matchAll(PATH_RE)) {
        const name = cleanRef(m[0]), r = info(name); if (!r) continue;
        hit = true; addThumb(s.node.parentElement, r); frag.append(val.slice(last, m.index), mk(name, r, 'span')); last = m.index + name.length;
      }
      if (hit) { frag.append(val.slice(last)); s.node.replaceWith(frag); }
    }
  }
  feed.addEventListener('click', async (e) => {
    const ca = e.target.closest('[data-copyall]');
    if (ca) {
      const ok = await copyText(ca._raw || ca.closest('.bubble')?.innerText || '');
      ca.textContent = ok ? '✓ Tersalin' : '⚠ Gagal'; ca.classList.toggle('done', ok);
      if (!ok) toast('Browser menolak menyalin. Tahan lalu pilih teksnya manual.', true);
      clearTimeout(ca._t); ca._t = setTimeout(() => { ca.textContent = '📋 Salin balasan'; ca.classList.remove('done'); }, 1800);
      return;
    }
    const cb = e.target.closest('[data-copy]');
    if (cb) {
      const pre = cb.closest('.cblock')?.querySelector('pre'); if (!pre) return;
      const ok = await copyText(pre.textContent);
      cb.textContent = ok ? '✓ Tersalin' : '⚠ Gagal'; cb.classList.toggle('done', ok);
      if (!ok) toast('Browser menolak menyalin. Tahan lalu pilih teksnya manual.', true);
      clearTimeout(cb._t); cb._t = setTimeout(() => { cb.textContent = '📋 Salin'; cb.classList.remove('done'); }, 1800);
      return;
    }
    const a = e.target.closest('.fref'); if (!a) return;
    e.preventDefault(); pane._dock?.open(a.dataset.p, !!a.dataset.dir);
  });
  function decorate(el) {
    linkify(el).catch(() => {});
    const cwd = state.live.find((x) => x.id === id)?.cwd; if (!cwd) return el;
    el.querySelectorAll('.bubble.user').forEach((b) => {
      b.innerHTML = b.innerHTML.replace(/@(?:&quot;|")?((?:\/[^\n"<]*?)?\.nscc-uploads\/[\w.-]+)(?:&quot;|")?/g, (_, rel) => {
        const nm = rel.split('/').pop().replace(/^[a-z0-9]+-/, ''), url = fileUrl(rel.startsWith('/') ? rel : cwd + '/' + rel);
        return /\.(png|jpe?g|gif|webp)$/i.test(rel) ? `<a class="thumb" href="${url}" target="_blank"><img src="${url}" alt="${esc(nm)}"></a>` : `<a class="chip" href="${url}" target="_blank">📄 ${esc(nm)}</a>`;
      });
    });
    return el;
  }
  // Pesan yang masih antre di Claude Code (dikirim saat Claude sibuk): tampil sebagai gelembung "antre" sampai terserap.
  const queuedEls = [];
  const textOf = (m) => m.blocks.map((b) => b.text || '').join('\n').trim();
  function dropQueued(text) { const i = queuedEls.findIndex((q) => q.text === text); if (i >= 0) { queuedEls[i].el.remove(); queuedEls.splice(i, 1); } }
  function addMsg(m) {
    if (m.cancel) { dropQueued(textOf(m)); return; }
    if (m.queued) {
      run = null;
      const el = decorate(renderMsg(m)); el.classList.add('queued');
      el.insertAdjacentHTML('beforeend', '<div class="qnote">⏳ Antre · menunggu Claude selesai <button class="qnow" data-qnow="1">Kirim sekarang</button><button class="qcancel" data-qcancel="1">Batalkan</button></div>');
      feed.append(el); queuedEls.push({ text: textOf(m), el }); return;
    }
    if (m.role === 'user') dropQueued(textOf(m));
    if (!m.blocks.every((b) => b.t === 'tool' || b.t === 'result')) { run = null; return feed.append(decorate(renderMsg(m))); }
    if (!run) {
      const box = document.createElement('details'); box.className = 'group'; box.open = true;
      box.innerHTML = '<summary></summary><div></div>'; feed.append(box); run = { box, inner: box.lastChild, sum: box.firstChild, tools: 0, err: false, auto: true };
      box.addEventListener('toggle', () => { if (!run || run.box !== box) return; });
    }
    for (const b of m.blocks) { run.inner.insertAdjacentHTML('beforeend', b.t === 'tool' ? toolHtml(b) : resultHtml(b)); if (b.t === 'tool') run.tools++; if (b.err) run.err = true; }
    run.sum.textContent = `🔧 ${run.tools} langkah${run.err ? ' · ada error' : ''}`;
    run.box.classList.toggle('err', run.err);
    if (run.auto && run.tools >= 3) { run.box.open = false; run.auto = false; }
  }
  const jump = $('.jump', box);
  const syncJump = () => { jump.hidden = stick; $('span', jump).textContent = unseen ? `${unseen} baru` : 'terbaru'; };
  feed.addEventListener('scroll', () => { stick = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80; if (stick) unseen = 0; syncJump(); }, { passive: true });
  const toBottom = () => { if (stick) feed.scrollTop = feed.scrollHeight; };
  jump.onclick = () => { stick = true; unseen = 0; feed.scrollTo({ top: feed.scrollHeight, behavior: 'smooth' }); syncJump(); };
  async function poll() {
    if (closed || busy) return; busy = true;
    try {
      const r = await api(`/sessions/${id}/chat` + (next != null ? `?after=${next}` : '')); const d = await r.json();
      if (d.pending) { if (empty) feed.innerHTML = '<div class="msg">Belum ada percakapan. Ketik pesan pertama di bawah.</div>'; }
      else {
        if (d.reset) { feed.innerHTML = ''; empty = true; run = null; queuedEls.length = 0; }
        if (d.messages.length) { if (empty) { feed.innerHTML = ''; empty = false; } for (const m of d.messages) { addMsg(m); if (!stick && m.role === 'assistant') unseen++; } toBottom(); syncJump(); }
        else if (empty && next == null) feed.innerHTML = '<div class="msg">Belum ada percakapan. Ketik pesan pertama di bawah.</div>';
        next = d.next;
      }
      const st = getStatus(); syncQuick();
      let typing = $('.typing', feed);
      if (st === 'working' && !typing) { typing = document.createElement('div'); typing.className = 'typing'; typing.textContent = 'Claude sedang bekerja…'; feed.append(typing); toBottom(); }
      else if (st !== 'working' && typing) typing.remove();
      else if (typing) feed.append(typing);
      if (st === 'waiting') {
        const t = await (await api(`/sessions/${id}/capture`)).text();
        ask.hidden = false;
        const dd = readDialog(t), k = dkey(dd);
        if (ask.dataset.k !== k) { ask.innerHTML = dialogHtml(dd); ask.dataset.k = k; }
      } else { ask.hidden = true; ask.dataset.k = ''; }
    } catch {}
    busy = false;
  }
  const loop = () => { if (closed) return; if (!document.hidden && !pane.hidden && box.offsetParent) poll(); timer = setTimeout(loop, getStatus() === 'idle' ? 2500 : 1200); };
  loop();
  // ---- lampiran ----
  const tray = $('.tray', box), fileIn = $('input[type=file]', box), drop = $('.drop', box);
  const atts = []; // { name, label, rel, abs, url, image, state: 'up'|'ok'|'err' }
  const cnt = {}; // penomoran per jenis: gambar 1, file md 1, ...
  const sizeTxt = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');
  const tok = (a) => `[${a.label}]`;
  function drawTray() {
    tray.hidden = !atts.length;
    tray.innerHTML = atts.map((a, i) => `<div class="att ${a.state}">${a.image ? `<img src="${a.url}" alt="">` : '<span class="ic">📄</span>'}<div class="nm">${esc(a.label)} · ${esc(a.name)}<small>${a.state === 'up' ? 'mengunggah…' : a.state === 'err' ? esc(a.msg || 'gagal') + ' · ketuk ↻ untuk coba lagi' : sizeTxt(a.size)}</small></div>${a.state === 'err' ? `<button data-retryatt="${i}" aria-label="Coba lagi">↻</button>` : ''}<button data-rmatt="${i}" aria-label="Hapus">✕</button></div>`).join('');
  }
  function labelFor(f, name) {
    const kind = f.type.startsWith('image/') ? 'gambar' : 'file ' + ((/\.([A-Za-z0-9]{1,5})$/.exec(name) || [])[1] || '').toLowerCase();
    const k = kind.trim();
    cnt[k] = (cnt[k] || 0) + 1;
    return `${k} ${cnt[k]}`;
  }
  async function upload(a) {
    a.state = 'up'; drawTray();
    for (let t = 0; t < 3; t++) {
      try {
        const r = await fetch(`/api/sessions/${id}/upload?name=${encodeURIComponent(a.name)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: a.file });
        if (r.status === 401) { showLogin(); throw new Error('Sesi login habis, masuk lagi'); }
        const j = await r.json().catch(() => ({}));
        if (!r.ok) { if (r.status < 500) { a.state = 'err'; a.msg = j.error || 'ditolak (' + r.status + ')'; return drawTray(); } throw new Error(j.error || 'server ' + r.status); }
        a.rel = j.rel; a.abs = j.abs || j.rel; a.state = 'ok'; return drawTray();
      } catch (err) { a.msg = err.message === 'Failed to fetch' ? 'jaringan putus' : err.message; if (t < 2) await new Promise((r) => setTimeout(r, 900 * (t + 1))); }
    }
    a.state = 'err'; drawTray();
  }
  async function attach(files) {
    const jobs = [];
    for (const f of files) {
      if (f.size > 25 * 1024 * 1024) { toast(`${f.name || 'berkas'} lebih dari 25 MB`, true); continue; }
      const name = f.name && f.name !== 'image.png' ? f.name : `${f.type.startsWith('image/') ? 'gambar' : 'berkas'}-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.${(f.type.split('/')[1] || 'bin').replace('jpeg', 'jpg').split('+')[0]}`;
      const a = { name, file: f, label: labelFor(f, name), size: f.size, image: f.type.startsWith('image/'), url: f.type.startsWith('image/') ? URL.createObjectURL(f) : '', state: 'up' };
      atts.push(a);
      // rujukan langsung masuk ke kolom ketik, di posisi kursor: "[gambar 1]"
      const pos = ta.selectionStart ?? ta.value.length, before = ta.value.slice(0, pos), sp = before && !/\s$/.test(before) ? ' ' : '';
      ta.setRangeText(sp + tok(a) + ' ', pos, ta.selectionEnd ?? pos, 'end');
      jobs.push(upload(a));
    }
    grow(); syncQuick(); drawTray();
    await Promise.all(jobs);
  }
  async function submit(text) {
    text = text.trim();
    if (atts.some((a) => a.state === 'up')) { toast('Tunggu unggahan selesai, pesan Anda tidak hilang.'); return false; }
    const bad = atts.filter((a) => a.state === 'err');
    if (bad.length) { toast(`${bad.map((a) => a.label).join(', ')} gagal diunggah. Ketuk ↻ untuk coba lagi atau ✕ untuk membuang. Pesan Anda tidak hilang.`, true); return false; }
    const ok = atts.filter((a) => a.state === 'ok');
    if (!text && !ok.length) return;
    // Path absolut: Claude bisa saja sudah pindah folder dari cwd awal sesi, jadi path relatif tidak ketemu.
    const ref = (a) => (/\s/.test(a.abs) ? `@"${a.abs}"` : '@' + a.abs);
    let full = text, extra = [];
    for (const a of ok) {
      if (full.includes(tok(a))) full = full.split(tok(a)).join(`${a.label} (${ref(a)})`);
      else extra.push(`${a.label}: ${ref(a)}`);
    }
    if (extra.length) full = (full ? full + '\n\n' : 'Lihat lampiran ini:\n') + extra.join('\n');
    let r, why = '';
    try { r = await api(`/sessions/${id}/input`, 'POST', { text: full }); } catch (e) { why = e.message === 'unauthorized' ? 'Sesi login habis, masuk lagi' : 'Server tidak terjangkau (jaringan putus atau nscc sedang restart)'; }
    if (r && !r.ok) { const j = await r.json().catch(() => ({})); why = j.error || (r.status === 502 || r.status === 503 || r.status === 504 ? 'Server sedang restart, coba lagi sebentar lagi' : 'Server menolak (kode ' + r.status + ')'); }
    if (why) { checkVersion(); toast('Gagal mengirim: ' + why + '. Pesan Anda tidak hilang.', true); return false; }
    atts.length = 0; for (const k in cnt) delete cnt[k]; drawTray();
    stick = true; unseen = 0; syncJump(); setTimeout(poll, 400);
    return true;
  }
  fileIn.addEventListener('change', () => { const fs = [...fileIn.files]; if (!fs.length) return; toast(fs.length === 1 ? `Mengunggah ${fs[0].name || 'berkas'}…` : `Mengunggah ${fs.length} berkas…`); attach(fs); fileIn.value = ''; });
  tray.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.retryatt !== undefined) return upload(atts[+b.dataset.retryatt]);
    if (b.dataset.rmatt !== undefined) { const [a] = atts.splice(+b.dataset.rmatt, 1); if (a) { ta.value = ta.value.split(tok(a) + ' ').join('').split(tok(a)).join(''); grow(); syncQuick(); } drawTray(); }
  });
  ta.addEventListener('paste', (e) => { const fs = [...(e.clipboardData?.files || [])]; if (fs.length) { e.preventDefault(); attach(fs); } });
  let dragN = 0;
  box.addEventListener('dragenter', (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) { dragN++; drop.hidden = false; } });
  box.addEventListener('dragleave', () => { if (--dragN <= 0) { dragN = 0; drop.hidden = true; } });
  box.addEventListener('dragover', (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault(); });
  box.addEventListener('drop', (e) => { dragN = 0; drop.hidden = true; if (e.dataTransfer?.files?.length) { e.preventDefault(); attach([...e.dataTransfer.files]); } });
  const grow = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 160) + 'px'; };
  // Baris tombol disembunyikan: muncul saat mengetik "/" (disaring sesuai ketikan) dan Esc/^C saat Claude bekerja.
  const quick = $('.quick', box);
  function syncQuick() {
    const v = ta.value, slash = v.startsWith('/') && !/\s/.test(v), working = getStatus() === 'working';
    let n = 0;
    for (const b of quick.children) {
      const show = b.dataset.cmd ? slash && b.dataset.cmd.startsWith(v.toLowerCase()) : b.dataset.key === 'work' ? working || (slash && v === '/') : slash && v === '/';
      b.hidden = !show; if (show) n++;
    }
    quick.hidden = n === 0; box.classList.toggle('noquick', n === 0);
  }
  box._syncQuick = syncQuick; syncQuick();
  ta.addEventListener('input', () => { grow(); syncQuick(); });
  ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !coarse) { e.preventDefault(); $('[data-send]', box).click(); } });
  // ---- suara jadi teks (whisper.cpp di Mac): dengar terus, potong tiap jeda bicara ----
  const micBtn = $('.mic', box), vstat = $('.vstat', box);
  let mic = null, pending = 0, chain = Promise.resolve();
  const micUI = () => {
    micBtn.classList.toggle('rec', Boolean(mic)); micBtn.textContent = mic ? '⏹' : '🎤'; vstat.hidden = !mic && !pending;
    vstat.textContent = (mic ? (mic.talking ? '🔴 Mendengar Anda…' : '🎙 Siap. Ucapkan “kirim” atau “hapus” setelah jeda') : 'Mikrofon mati') + (pending ? ' · menulis…' : '');
  };
  // termasuk salah dengar yang umum ("kiraim sen"); boleh diucapkan dua kali ("kirim send")
  const SEND_RE = /^((kirim|kirin|kiraim|kirem|kerim|kerem|kirimkan|send|sen|sent)( |$)){1,2}((pesan|sekarang)$)?$/;
  const CLEAR_RE = /^((hapus|happus|apus|clear|klir|klear)( |$)){1,2}(semua$)?$/;
  async function heard(text) {
    const cmd = text.toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
    // hanya perintah bila SELURUH ucapan cuma kata itu, jadi "kirim email ke tim" tetap jadi teks
    if (SEND_RE.test(cmd)) { if (ta.value.trim() || atts.length) await sendNow(); else toast('Belum ada teks untuk dikirim'); return; }
    if (CLEAR_RE.test(cmd)) { ta.value = ''; grow(); syncQuick(); toast('Teks dikosongkan'); return; }
    // tebakan khas Whisper saat yang terdengar hanya derau
    if (!cmd || /^(terima kasih( sudah menonton)?|thank you( for watching)?|you)$/.test(cmd)) return;
    ta.value = (ta.value && !/\s$/.test(ta.value) ? ta.value + ' ' : ta.value) + text + ' ';
    grow(); syncQuick(); ta.scrollTop = ta.scrollHeight;
  }
  function segment(blob) {
    pending++; micUI();
    const req = fetch(`/api/transcribe?lang=${store.get('voiceLang', 'id')}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: blob });
    // hasil dipakai berurutan sesuai urutan bicara
    chain = chain.then(async () => {
      try {
        const r = await req;
        if (r.status === 401) { showLogin(); throw new Error('Sesi login habis, masuk lagi'); }
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error || 'server ' + r.status);
        if (!closed) await heard(j.text || '');
      } catch (e) { toast('Suara gagal: ' + e.message, true); stopMic(); }
      pending--; micUI();
    });
  }
  function stopMic() {
    if (!mic) return;
    const m = mic; mic = null;
    clearInterval(m.tick); m.cut(m.voiced > 200); m.stream.getTracks().forEach((t) => t.stop()); m.ac.close(); m.lock?.release().catch(() => {});
    micUI();
  }
  async function startMic() {
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) return toast('Mikrofon hanya bisa dipakai lewat alamat https atau localhost', true);
    const ac = new AudioContext(); // harus dibuat saat ketukan, sebelum await
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); } catch { ac.close(); return toast('Izin mikrofon ditolak. Aktifkan di pengaturan browser.', true); }
    await ac.resume();
    const an = ac.createAnalyser(); an.fftSize = 2048; ac.createMediaStreamSource(stream).connect(an);
    const buf = new Float32Array(an.fftSize);
    const m = { stream, ac, voiced: 0, talking: false };
    let mr, start, lastVoice, floor = 0.005;
    const record = () => {
      const r = new MediaRecorder(stream), chunks = [];
      r.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      r.onstop = () => { if (r.keep && chunks.length) segment(new Blob(chunks)); };
      r.start(); mr = r; start = Date.now(); m.voiced = 0; m.talking = false;
    };
    m.cut = (keep) => { if (mr.state !== 'inactive') { mr.keep = keep; mr.stop(); } };
    m.tick = setInterval(() => {
      // pindah sesi/tab: matikan, supaya "kirim" tidak pernah terkirim ke obrolan yang tidak terlihat
      if (document.hidden || pane.hidden || !box.offsetParent) return stopMic();
      an.getFloatTimeDomainData(buf);
      const rms = Math.sqrt(buf.reduce((a, v) => a + v * v, 0) / buf.length), now = Date.now();
      if (rms > Math.max(0.015, floor * 3)) { m.voiced += 60; lastVoice = now; if (!m.talking && m.voiced > 200) { m.talking = true; micUI(); } }
      else floor = floor * 0.95 + rms * 0.05;
      const done = m.talking && (now - lastVoice > 1100 || now - start > 45000);
      if (done || (!m.talking && now - start > 8000)) { m.cut(done); record(); micUI(); } // hening panjang dibuang
    }, 60);
    mic = m; record(); micUI();
    try { m.lock = await navigator.wakeLock?.request('screen'); } catch {} // layar HP tidak tidur selama mendengar
  }
  const toggleMic = () => (mic ? stopMic() : startMic());
  const sendNow = async () => { const v = ta.value; ta.value = ''; grow(); const sent = await submit(v); if (sent === false && !ta.value) { ta.value = v; grow(); } syncQuick(); };
  box.addEventListener('click', async (e) => {
    const t = e.target;
    if (t.closest('[data-mic]')) return toggleMic();
    if (t.closest('[data-qnow]')) { await api(`/sessions/${id}/keys`, 'POST', { keys: ['C-x', 'C-s'] }); toast('Dikirim sekarang'); return setTimeout(poll, 600); }
    if (t.closest('[data-qcancel]')) { await api(`/sessions/${id}/keys`, 'POST', { keys: ['Escape'] }); toast('Esc dikirim, antrean dibatalkan'); return setTimeout(poll, 600); }
    if (t.closest('[data-attach]')) return fileIn.click();
    if (t.dataset.send) { const v = ta.value; ta.value = ''; grow(); const sent = await submit(v); if (sent === false && !ta.value) { ta.value = v; grow(); } syncQuick(); ta.focus(); return; }
    if (t.dataset.choose) { const r = await api(`/sessions/${id}/choose`, 'POST', { label: t.dataset.choose }); const j = await r.json().catch(() => ({})); if (!r.ok || !j.ok) toast('Dialog sudah berubah, tidak ada yang dikirim', true); ask.hidden = true; setTimeout(poll, 600); return; }
    if (t.dataset.k) { const r = await api(`/sessions/${id}/keys`, 'POST', { keys: t.dataset.k.split(',') }); if (!r.ok) toast((await r.json().catch(() => ({}))).error || 'Gagal mengirim tombol', true); ask.hidden = true; setTimeout(poll, 500); return; }
    if (t.dataset.t) { ta.value = ''; grow(); syncQuick(); await submit(t.dataset.t); toast('Pilih di tab Terminal'); return pane.dispatchEvent(new Event('gototerm')); }
    const q = t.dataset.q; if (!q) return;
    if (q.startsWith('/')) { ta.value = ''; grow(); syncQuick(); return submit(q); }
    await api(`/sessions/${id}/keys`, 'POST', { keys: [q] }); toast(q === 'Escape' ? 'Esc dikirim' : 'Terkirim');
  });
  return { el: box, poll, focus: () => ta.focus(), dispose() { closed = true; clearTimeout(timer); stopMic(); } };
}

function termTab(id, title) {
  openTab('t:' + id, title, (pane, entry) => {
    const sess = state.live.find((x) => x.id === id);
    pane.classList.add('split');
    const main = document.createElement('div'); main.className = 'smain'; pane.append(main);
    const dock = buildDock(sess?.cwd, pane); pane._dock = dock;
    pane.append(dock.resizer, dock.el);
    const wrap = document.createElement('div'); wrap.className = 'termwrap'; wrap.hidden = true;
    entry.mode = store.get('mode', 'chat');
    const seg = document.createElement('div'); seg.className = 'seg';
    seg.innerHTML = '<button data-m="chat">💬 Chat</button><button data-m="term">⌨ Terminal</button><span class="grow"></span><button data-m="files" title="Berkas &amp; pratinjau">📁 Berkas</button><button data-m="more" aria-label="Alat">⋯</button>';
    const chat = buildChat(id, pane, () => state.live.find((x) => x.id === id)?.status || 'idle', (d) => d);
    main.append(seg, chat.el);
    const banner = document.createElement('div'); banner.className = 'conn'; banner.textContent = 'Menyambung ulang…'; banner.hidden = true;
    const fab = document.createElement('div'); fab.className = 'fab';
    fab.innerHTML = '<button data-f="bottom" title="Ke bawah">⬇</button><button data-f="tools" title="Alat">⋯</button>';
    main.append(banner, wrap, fab);
    const setMode = (m) => {
      entry.mode = m; if (m === 'chat' || m === 'term') store.set('mode', m);
      chat.el.hidden = m !== 'chat'; wrap.hidden = m !== 'term'; fab.hidden = m !== 'term';
      seg.querySelectorAll('[data-m]').forEach((b) => b.dataset.m !== 'files' && b.classList.toggle('on', b.dataset.m === m));
      updateKeys(); if (m === 'term') { sendSize(); if (!coarse) term.focus(); } else if (!coarse) chat.focus();
    };
    pane.addEventListener('gototerm', () => setMode('term'));
    seg.addEventListener('click', (e) => { const m = e.target.dataset.m; if (m === 'files') return dock.toggle(); if (m === 'more') return fab.querySelector('[data-f=tools]').click(); if (m) setMode(m); });

    let fontSize = store.get('font', coarse ? 13 : 14);
    const term = new Terminal({ fontSize, cursorBlink: true, scrollback: 0, allowProposedApi: true, macOptionIsMeta: true, theme: termTheme() });
    const onTheme = () => { term.options.theme = termTheme(); }; window.addEventListener('themechange', onTheme);
    const fit = new FitAddon.FitAddon(); term.loadAddon(fit); term.open(wrap);

    let ws, closed = false, retry = 0, scrolled = false, chain = Promise.resolve(), pending = 0, lastSize = '';
    const wsSend = (d) => ws && ws.readyState === 1 && ws.send(d);
    const sendSize = () => {
      try { fit.fit(); } catch { return; }
      const sz = term.cols + 'x' + term.rows; if (sz === lastSize) return; lastSize = sz;
      wsSend('\u0000' + JSON.stringify({ cols: term.cols, rows: term.rows }));
    };
    function connect() {
      ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?id=${id}`);
      ws.onopen = () => { retry = 0; banner.hidden = true; term.reset(); lastSize = ''; sendSize(); };
      ws.onmessage = (e) => term.write(e.data);
      ws.onclose = async () => {
        if (closed) return;
        // sesi sudah mati? maka berhenti mencoba.
        let alive = true; try { alive = (await json('/sessions')).some((s) => s.id === id); } catch {}
        if (!alive) { banner.hidden = false; banner.textContent = 'Sesi berakhir.'; return; }
        banner.hidden = false; banner.textContent = 'Menyambung ulang…';
        setTimeout(connect, Math.min(1000 * 2 ** retry++, 8000));
      };
    }
    connect();

    // Input. Bila pengguna scroll ke riwayat (tmux copy-mode), keluar dulu supaya ketikan masuk ke prompt.
    function send(d, raw) {
      if (!raw) d = applyMods(d);
      if (scrolled || pending) {
        scrolled = false; pending++;
        chain = chain.then(() => api(`/sessions/${id}/bottom`, 'POST')).catch(() => {}).then(() => { wsSend(d); pending--; });
      } else wsSend(d);
    }
    term.onData((d) => send(d));

    // Scroll sentuh: xterm.js 6.0 tidak menangani sentuh, jadi ubah geseran jari menjadi roda mouse SGR untuk tmux.
    let ty = 0, acc = 0, moved = false, vel = 0, lastT = 0, raf = 0, touching = false;
    const lineH = () => Math.max(10, wrap.clientHeight / term.rows);
    const wheel = (up) => { wsSend(`\x1b[<${up ? 64 : 65};1;1M`); if (up) scrolled = true; };
    const pump = (dy) => {
      acc += dy; const step = lineH() * 2; // 1 klik roda ≈ 5 baris di tmux
      while (acc >= step) { wheel(true); acc -= step; }
      while (acc <= -step) { wheel(false); acc += step; }
    };
    wrap.addEventListener('touchstart', (e) => {
      cancelAnimationFrame(raf);
      if (e.touches.length !== 1) { touching = false; return; }
      touching = true; moved = false; ty = e.touches[0].clientY; acc = 0; vel = 0; lastT = performance.now();
    }, { passive: true });
    wrap.addEventListener('touchmove', (e) => {
      if (!touching) return; e.preventDefault();
      const y = e.touches[0].clientY, now = performance.now(), dy = y - ty;
      if (Math.abs(dy) > 0) moved = true;
      vel = dy / Math.max(1, now - lastT); ty = y; lastT = now; pump(dy);
    }, { passive: false });
    wrap.addEventListener('touchend', () => {
      if (!touching) return; touching = false;
      if (!moved) { term.focus(); return; } // ketuk = fokus (munculkan keyboard)
      const tick = () => { vel *= 0.94; if (Math.abs(vel) < 0.03) return; pump(vel * 16); raf = requestAnimationFrame(tick); };
      if (Math.abs(vel) > 0.2) raf = requestAnimationFrame(tick);
    });

    // Ukuran: ikuti wadah, kirim ke tmux hanya jika kolom/baris berubah.
    let rt; const ro = new ResizeObserver(() => { clearTimeout(rt); rt = setTimeout(sendSize, 60); }); ro.observe(wrap);
    const vis = () => { if (!document.hidden && ws && ws.readyState > 1 && !closed) { retry = 0; connect(); } };
    document.addEventListener('visibilitychange', vis);

    const setFont = (n) => { fontSize = Math.max(9, Math.min(24, n)); store.set('font', fontSize); term.options.fontSize = fontSize; sendSize(); };
    const api_ = {
      send, toggleKb() { const ta = term.textarea; if (document.activeElement === ta) ta.blur(); else term.focus(); },
    };
    pane.addEventListener('shown', () => { activeTerm = api_; if (entry.mode === 'term') { sendSize(); if (!coarse) term.focus(); } else chat.poll(); });
    activeTerm = api_;
    setMode(entry.mode);

    fab.addEventListener('click', async (e) => {
      const f = e.target.closest('[data-f]')?.dataset.f;
      if (f === 'bottom') { scrolled = false; await api(`/sessions/${id}/bottom`, 'POST'); }
      if (f === 'tools') sheet(`<h3>Alat terminal</h3>
        <div class="foot" style="justify-content:space-between;align-items:center"><span>Ukuran font: <b id="fs">${fontSize}</b></span><span><button data-t="a-">A−</button> <button data-t="a+">A+</button></span></div>
        <button class="wide" data-t="text">📋 Lihat layar sebagai teks</button>
        <button class="wide" data-t="paste">📥 Tempel dari clipboard</button>
        <button class="wide danger" data-t="kill">⏹ Matikan sesi ini</button>
        <div class="foot"><button class="primary" data-t="x">Tutup</button></div>`, (s) => {
        s.onclick = async (ev) => {
          const t = ev.target.dataset.t; if (!t) return;
          if (t === 'a-' || t === 'a+') { setFont(fontSize + (t === 'a+' ? 1 : -1)); $('#fs').textContent = fontSize; return; }
          closeSheet();
          if (t === 'text') textTab(id);
          if (t === 'paste') { try { send(await navigator.clipboard.readText(), true); } catch { toast('Izin clipboard ditolak', true); } }
          if (t === 'kill') killSession(id);
        };
      });
    });
    return () => { chat.dispose(); closed = true; cancelAnimationFrame(raf); ro.disconnect(); document.removeEventListener('visibilitychange', vis); ws?.close(); window.removeEventListener('themechange', onTheme); term.dispose(); if (activeTerm === api_) activeTerm = null; };
  });
}
// Panel kanan tiap sesi: pohon berkas folder sesi + pratinjau (editor / gambar / PDF)
function buildDock(cwd, pane) {
  const el = document.createElement('aside'); el.className = 'dock';
  el.innerHTML = `<div class="dhead"><button class="sm" data-d="back" hidden>←</button><div class="grow dtitle">${esc(cwd ? base(cwd) : 'Berkas')}</div><button class="sm" data-d="refresh" title="Muat ulang">↻</button><button class="sm" data-d="close" aria-label="Tutup panel">✕</button></div><div class="dtree"></div><div class="dprev" hidden></div>`;
  const resizer = document.createElement('div'); resizer.className = 'resizer';
  const tree = $('.dtree', el), prev = $('.dprev', el), back = $('[data-d=back]', el), title = $('.dtitle', el);
  const saved = +store.get('dockw', 0); if (saved) el.style.width = saved + 'px';
  let cur = null;
  const loadTree = () => { if (!cwd) { tree.innerHTML = '<div class="empty">Folder sesi tidak diketahui.</div>'; return; } tree.innerHTML = '<div class="empty">Memuat…</div>'; fillTree(cwd, tree, (p, n) => { tree.querySelectorAll('.n.sel').forEach((x) => x.classList.remove('sel')); n.classList.add('sel'); open(p); }); };
  async function clearPrev() {
    if (!cur) return true;
    if (cur.entry.dirty && !(await ask('Perubahan belum disimpan', 'Tutup berkas tanpa menyimpan?', 'Tutup'))) return false;
    cur.dispose(); prev.innerHTML = ''; cur = null; return true;
  }
  async function open(p) {
    if (!(await clearPrev())) return;
    tree.hidden = true; prev.hidden = false; back.hidden = false; title.textContent = base(p);
    dockTarget = { show(key, ttl, build) {
      const holder = document.createElement('div'); holder.className = 'pane on'; prev.append(holder);
      const entry = { dirty: false, dispose() {}, setTitle: (t) => (title.textContent = t.replace(/^[🖼📄🎬🎵] /u, '')) };
      const d = build(holder, entry); if (typeof d === 'function') entry.dispose = d;
      cur = { entry, dispose: () => entry.dispose() };
    } };
    openFile(p); dockTarget = null;
  }
  async function showTree() { if (!(await clearPrev())) return; prev.hidden = true; tree.hidden = false; back.hidden = true; title.textContent = cwd ? base(cwd) : 'Berkas'; }
  const setOpen = (v) => { pane.classList.toggle('dock-open', v); store.set('dockopen', v); if (v && !tree.childElementCount) loadTree(); pane.dispatchEvent(new Event('shown')); };
  el.addEventListener('click', (e) => { const d = e.target.dataset.d; if (d === 'close') setOpen(false); else if (d === 'back') showTree(); else if (d === 'refresh') { if (prev.hidden) loadTree(); else if (cur) toast('Tutup berkas lalu buka lagi untuk memuat ulang'); } });
  resizer.addEventListener('pointerdown', (e) => {
    e.preventDefault(); resizer.setPointerCapture(e.pointerId);
    const move = (ev) => { const w = Math.max(280, Math.min(pane.clientWidth - 320, pane.getBoundingClientRect().right - ev.clientX)); el.style.width = w + 'px'; };
    const up = () => { resizer.removeEventListener('pointermove', move); resizer.removeEventListener('pointerup', up); store.set('dockw', parseInt(el.style.width, 10) || 0); };
    resizer.addEventListener('pointermove', move); resizer.addEventListener('pointerup', up);
  });
  if (store.get('dockopen', false) && innerWidth > 900) setOpen(true);
  const openPath = async (p, isDir) => {
    setOpen(true);
    if (isDir) { if (!(await clearPrev())) return; prev.hidden = true; tree.hidden = false; back.hidden = true; title.textContent = base(p); tree.innerHTML = '<div class="empty">Memuat…</div>'; fillTree(p, tree, (q, n) => { tree.querySelectorAll('.n.sel').forEach((x) => x.classList.remove('sel')); n.classList.add('sel'); open(q); }); return; }
    open(p);
  };
  return { el, resizer, toggle: () => setOpen(!pane.classList.contains('dock-open')), open: openPath };
}

function textTab(id) {
  openTab('x:' + id, '📋 teks ' + id.slice(0, 3), (pane) => {
    pane.innerHTML = '<div class="bar"><div class="grow">Layar sesi (400 baris terakhir) — tekan lama untuk memilih &amp; menyalin</div><button data-r="1">↻ Muat ulang</button></div><pre class="textview"></pre>';
    const pre = $('pre', pane);
    const load = async () => { const r = await api(`/sessions/${id}/capture`); pre.textContent = await r.text(); pre.scrollTop = pre.scrollHeight; };
    pane.onclick = (e) => { if (e.target.dataset.r) load(); };
    load();
  });
}

// ---------- berkas: editor, gambar, PDF ----------
const VIDEO_RE = /\.(mp4|m4v|mov|webm)$/i, AUDIO_RE = /\.(mp3|m4a|wav|ogg)$/i;
const fileIcon = (n) => /\.(png|jpe?g|gif|webp|svg)$/i.test(n) ? '🖼' : /\.pdf$/i.test(n) ? '📄' : VIDEO_RE.test(n) ? '🎬' : AUDIO_RE.test(n) ? '🎵' : '·';
const fileUrl = (p) => '/api/file?path=' + encodeURIComponent(p);
// Berkas biner yang tidak bisa dibuka sebagai teks: tawarkan unduhan (tanpa batas ukuran).
const BIN_RE = /\.(apk|aab|ipa|zip|rar|7z|tar|gz|tgz|bz2|xz|dmg|pkg|exe|msi|deb|rpm|jar|war|so|dylib|bin|iso|img|db|sqlite3?|woff2?|ttf|otf|docx?|xlsx?|pptx?|keystore|jks)$/i;
const dlUrl = (p) => fileUrl(p) + '&download=1';
const sizeLabel = (n) => (n > 1073741824 ? (n / 1073741824).toFixed(2) + ' GB' : n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');
function downloadTab(p, name, note) {
  openTab('f:' + p, '⬇ ' + name, (pane) => {
    pane.innerHTML = `<div class="bar"><div class="grow">${esc(name)}</div></div><div class="msg dlbox"><div class="dlico">📦</div><div class="dlname">${esc(name)}</div><div class="dlnote">${esc(note || 'Berkas ini tidak bisa dipratinjau.')}</div><a class="primary dlbtn" href="${dlUrl(p)}" download="${esc(name)}">⬇ Unduh</a><small class="dlsize"></small></div>`;
    fetch(dlUrl(p), { method: 'HEAD' }).then((r) => { const n = +r.headers.get('content-length'); if (n) $('.dlsize', pane).textContent = sizeLabel(n); }).catch(() => {});
  });
}
function openFile(p) {
  const name = base(p);
  if (BIN_RE.test(p)) return downloadTab(p, name);
  if (/\.(png|jpe?g|gif|webp|svg)$/i.test(p)) return imageTab(p, name);
  if (/\.pdf$/i.test(p)) return pdfTab(p, name);
  if (VIDEO_RE.test(p) || AUDIO_RE.test(p)) return mediaTab(p, name, VIDEO_RE.test(p));
  editorTab(p, name);
}
function imageTab(p, name) {
  openTab('f:' + p, '🖼 ' + name, (pane) => {
    pane.innerHTML = `<div class="bar"><div class="grow">${esc(name)}</div><button data-z="1">Ukuran asli / muat</button></div><div class="imgbox"><img src="${fileUrl(p)}" alt=""></div>`;
    const box = $('.imgbox', pane); const img = $('img', pane);
    img.onerror = () => (box.innerHTML = '<div class="msg">Gagal memuat gambar.</div>');
    pane.onclick = (e) => { if (e.target.dataset.z || e.target === img) box.classList.toggle('actual'); };
  });
}
function mediaTab(p, name, video) {
  openTab('f:' + p, (video ? '🎬 ' : '🎵 ') + name, (pane) => {
    pane.innerHTML = `<div class="bar"><div class="grow">${esc(name)}</div><a class="sm dl" href="${fileUrl(p)}" download="${esc(name)}">Unduh</a></div><div class="mediabox"><${video ? 'video' : 'audio'} controls playsinline preload="metadata" src="${fileUrl(p)}"></${video ? 'video' : 'audio'}></div>`;
    const el = $(video ? 'video' : 'audio', pane);
    el.onerror = () => { $('.mediabox', pane).innerHTML = '<div class="msg">Format ini tidak bisa diputar di browser ini. Coba “Unduh”.</div>'; };
  });
}
function pdfTab(p, name) {
  openTab('f:' + p, '📄 ' + name, (pane) => {
    pane.innerHTML = `<div class="bar"><div class="grow" id="pinfo">${esc(name)}</div><button data-z="-">−</button><button data-z="0">Muat</button><button data-z="+">＋</button></div><div class="pdfbox"><div class="msg">Memuat PDF…</div></div>`;
    const box = $('.pdfbox', pane); let zoom = 1, doc, pdfjs, io;
    async function render() {
      io?.disconnect(); box.innerHTML = '';
      const first = await doc.getPage(1); const v1 = first.getViewport({ scale: 1 });
      const fitScale = (box.clientWidth - 20) / v1.width, dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cssW = v1.width * fitScale * zoom, cssH = v1.height * fitScale * zoom;
      io = new IntersectionObserver((ents) => ents.forEach(async (en) => {
        if (!en.isIntersecting) return; const c = en.target; io.unobserve(c);
        const page = await doc.getPage(+c.dataset.n); const vp = page.getViewport({ scale: fitScale * zoom * dpr });
        c.width = vp.width; c.height = vp.height; c.style.width = vp.width / dpr + 'px'; c.style.height = vp.height / dpr + 'px';
        page.render({ canvasContext: c.getContext('2d'), viewport: vp });
      }), { root: box, rootMargin: '600px 0px' });
      for (let n = 1; n <= doc.numPages; n++) { const c = document.createElement('canvas'); c.dataset.n = n; c.style.width = cssW + 'px'; c.style.height = cssH + 'px'; box.append(c); io.observe(c); }
      $('#pinfo', pane).textContent = `${name} · ${doc.numPages} hal · ${Math.round(zoom * 100)}%`;
    }
    pane.onclick = (e) => { const z = e.target.dataset.z; if (!z || !doc) return; zoom = z === '0' ? 1 : Math.max(0.4, Math.min(5, zoom * (z === '+' ? 1.25 : 0.8))); render(); };
    (async () => {
      try {
        pdfjs = await import('/vendor/pdfjs/build/pdf.min.mjs'); pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/build/pdf.worker.min.mjs';
        const buf = new Uint8Array(await (await api('/file?path=' + encodeURIComponent(p))).arrayBuffer());
        doc = await pdfjs.getDocument({ data: buf, cMapUrl: '/vendor/pdfjs/cmaps/', cMapPacked: true, standardFontDataUrl: '/vendor/pdfjs/standard_fonts/', wasmUrl: '/vendor/pdfjs/wasm/' }).promise;
        await render();
      } catch (err) { box.innerHTML = `<div class="msg">Gagal membuka PDF.<br>${esc(err.message || err)}</div>`; }
    })();
    return () => { io?.disconnect(); doc?.destroy(); };
  });
}
const HTML_RE = /\.html?$/i;
// HTML: dua tampilan, hasil (iframe ber-sandbox) dan kode. Mengembalikan pemuat ulang hasil.
function htmlViews(pane, p, code) {
  if (!HTML_RE.test(p)) return () => {};
  const tabs = document.createElement('div'); tabs.className = 'seg';
  tabs.innerHTML = '<button data-v="view" aria-pressed="true">Tampilan</button><button data-v="code" aria-pressed="false">Kode</button>';
  $('.bar [data-s]', pane).before(tabs);
  const frame = document.createElement('iframe'); frame.className = 'htmlview'; frame.title = 'Tampilan HTML';
  frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-popups allow-modals');
  pane.append(frame);
  const load = async () => {
    try { frame.src = (await json('/preview', 'POST', { path: p })).url; } catch { toast('Tampilan HTML gagal dimuat', true); }
  };
  const show = (v) => {
    frame.hidden = v !== 'view'; code.hidden = v === 'view';
    tabs.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.v === v));
  };
  tabs.addEventListener('click', (e) => { const v = e.target.dataset.v; if (!v) return; if (v === 'view' && frame.hidden) load(); show(v); });
  show('view'); load();
  return load;
}
const readOnlyBar = (btn) => { btn.textContent = 'Hanya baca'; btn.disabled = true; btn.title = 'Di luar folder proyek'; };
function textareaEditor(p, name) {
  openTab('f:' + p, name, (pane, entry) => {
    pane.innerHTML = `<div class="bar"><div class="grow">${esc(p)}</div><button class="primary" data-s="1" disabled>Simpan</button></div><textarea class="plain" spellcheck="false" autocapitalize="off" autocorrect="off" wrap="off" disabled></textarea>`;
    const ta = $('textarea', pane), btn = $('[data-s]', pane); let saved = '';
    const reload = htmlViews(pane, p, ta);
    api('/file?path=' + encodeURIComponent(p)).then(async (r) => {
      if (!r.ok) { ta.value = (await r.json()).error || 'gagal'; return; }
      saved = await r.text(); ta.value = saved; ta.disabled = false;
      if (r.headers.get('x-nscc-readonly')) { ta.readOnly = true; readOnlyBar(btn); }
    });
    ta.addEventListener('input', () => { const d = ta.value !== saved; entry.dirty = d; btn.disabled = !d; entry.setTitle((d ? '● ' : '') + name); });
    ta.addEventListener('keydown', (e) => { if (e.key === 'Tab') { e.preventDefault(); const i = ta.selectionStart; ta.setRangeText('  ', i, ta.selectionEnd, 'end'); ta.dispatchEvent(new Event('input')); } });
    btn.onclick = async () => {
      const r = await api('/file', 'PUT', { path: p, content: ta.value }); if (!r.ok) return toast('Gagal menyimpan', true);
      saved = ta.value; entry.dirty = false; btn.disabled = true; entry.setTitle(name); toast('Tersimpan ✓'); reload();
    };
  });
}
function editorTab(p, name) {
  if (coarse) return textareaEditor(p, name); // Monaco tidak mendukung layar sentuh
  openTab('f:' + p, name, (pane, entry) => {
    pane.innerHTML = `<div class="bar"><div class="grow">${esc(p)}</div><button class="primary" data-s="1" disabled>Simpan</button></div><div class="editor"><div class="msg">Memuat…</div></div>`;
    const host = $('.editor', pane), saveBtn = $('[data-s]', pane); let editor, saved = '', readOnly = false;
    const reload = htmlViews(pane, p, host);
    const save = async () => {
      if (!editor || readOnly) return; const content = editor.getValue();
      const r = await api('/file', 'PUT', { path: p, content }); if (!r.ok) return toast('Gagal menyimpan', true);
      saved = content; entry.dirty = false; entry.setTitle(name); saveBtn.disabled = true; toast('Tersimpan ✓'); reload();
    };
    saveBtn.onclick = save;
    require.config({ paths: { vs: '/vendor/monaco/vs' } });
    require(['vs/editor/editor.main'], async () => {
      const r = await api('/file?path=' + encodeURIComponent(p));
      if (!r.ok) { const er = (await r.json().catch(() => ({}))).error || 'gagal'; if (r.status === 413) { closeTab('f:' + p); return downloadTab(p, name, er); } host.innerHTML = `<div class="msg">${esc(er)}</div>`; return; }
      saved = await r.text(); host.innerHTML = '';
      readOnly = !!r.headers.get('x-nscc-readonly'); if (readOnly) readOnlyBar(saveBtn);
      editor = monaco.editor.create(host, { readOnly, value: saved, theme: isLightTheme() ? 'vs' : 'vs-dark', automaticLayout: true, fontSize: coarse ? 13 : 14, minimap: { enabled: false }, wordWrap: innerWidth < 760 ? 'on' : 'off', scrollBeyondLastLine: false, padding: { top: 8 } });
      editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, save);
      editor.onDidChangeModelContent(() => { const d = editor.getValue() !== saved; entry.dirty = d; saveBtn.disabled = !d; entry.setTitle((d ? '● ' : '') + name); });
    });
    return () => editor?.dispose();
  });
}


// ---------- hubungkan HP (QR) ----------
let pairTimer = null;
function closePair() { clearInterval(pairTimer); pairTimer = null; closeSheet(); }
const devKind = (v) => (v.mobile ? '📱' : '💻');
function devsHtml(devs) {
  if (!devs.length) return '';
  const on = devs.filter((v) => Date.now() - v.last < 5 * 60000).length;
  const row = (v) => {
    const live = Date.now() - v.last < 5 * 60000;
    const det = [v.via, v.who, v.ip].filter(Boolean).map(esc).join(' · ');
    return `<div class="dev"><span class="dvi">${devKind(v)}<i class="dot ${live ? 'idle' : 'zz'}"></i></span><div class="grow"><div><b>${esc(v.name)}</b>${v.current ? ' <span class="badge">perangkat ini</span>' : ''}</div><small class="path">${live ? '<span class="okc">● aktif sekarang</span>' : 'terakhir ' + ago(v.last)} · masuk ${ago(v.created)}</small>${det ? `<small class="path">${det}</small>` : ''}</div><button class="sm" data-rename="${v.id}" data-nm="${esc(v.name)}" title="Ganti nama">✎</button>${v.current ? '' : `<button class="sm danger" data-revoke="${v.id}">Putuskan</button>`}</div>`;
  };
  return `<h4 style="margin:10px 0 2px">Perangkat terhubung · ${devs.length} <small class="path">(${on} aktif sekarang)</small></h4>` + devs.map(row).join('');
}
async function showPair() {
  closeSide();
  const r = await api('/pair/new', 'POST'); const d = await r.json();
  if (!r.ok) return sheet(`<h3>Hubungkan HP</h3><div class="path">${esc(d.error)}</div><div class="foot"><button class="primary" data-c="1">Tutup</button></div>`, (s) => (s.onclick = (e) => e.target.dataset.c && closeSheet()));
  const devs = await json('/devices').catch(() => []);
  const draw = (left) => {
    $('#qrleft') && ($('#qrleft').textContent = left > 0 ? `Berlaku ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` : 'Kedaluwarsa');
  };
  sheet(`<h3>Hubungkan HP</h3>
    <div class="qrbox"><div class="qr">${d.svg}</div>
      <div>Buka kamera HP, arahkan ke kode ini.<br><small class="path">Pastikan HP sudah login Tailscale. Kode sekali pakai.</small></div>
      <div class="path" id="qrleft"></div></div>
    ${devsHtml(devs)}
    <div class="foot"><button data-c="1">Tutup</button></div>`, (s) => {
    s.onclick = async (e) => {
      if (e.target.dataset.c) return closePair();
      const rn = e.target.closest('[data-rename]');
      if (rn) {
        closePair();
        return sheet(`<h3>Nama perangkat</h3><input id="dvn" type="text" maxlength="40" value="${esc(rn.dataset.nm)}" placeholder="mis. HP Wildan, Laptop kantor" autocomplete="off"><div class="foot"><button data-r="0">Batal</button><button class="primary" data-r="1">Simpan</button></div>`, (sh) => {
          const inp = $('#dvn', sh); inp.focus(); inp.select();
          const save = async () => { const nm = inp.value.trim(); if (!nm) return; const r = await api('/devices/' + rn.dataset.rename, 'PATCH', { name: nm }); closeSheet(); if (!r.ok) return toast('Gagal mengganti nama', true); showPair(); };
          inp.onkeydown = (e) => { if (e.key === 'Enter') save(); };
          sh.onclick = (e) => { const r = e.target.dataset.r; if (r === '0') { closeSheet(); showPair(); } else if (r === '1') save(); };
        });
      }
      if (e.target.dataset.revoke) { await api('/devices/' + e.target.dataset.revoke, 'DELETE'); toast('Perangkat diputus'); closePair(); showPair(); }
    };
  });
  const tick = async () => {
    const left = Math.round((d.expires - Date.now()) / 1000); draw(left);
    try {
      const st = await json('/pair/' + d.id);
      if (st.state === 'paired') { closePair(); toast(`📱 ${st.deviceName || 'HP'} terhubung`); navigator.vibrate?.(50); }
      else if (st.state === 'expired') { closePair(); toast('Kode kedaluwarsa', true); }
    } catch { closePair(); }
  };
  clearInterval(pairTimer); pairTimer = setInterval(tick, 1500); tick();
}


// ---------- tampilan & tema (preferensi per perangkat, disimpan di browser) ----------
const THEMES = [
  { id: 'sistem', n: 'Ikuti sistem', d: 'Terang/gelap mengikuti perangkat', bg: 'linear-gradient(90deg,#0d1117 50%,#f4f5f7 50%)', p: '#888', a: '#4c8dff' },
  { id: 'gelap', n: 'Gelap', d: 'Bawaan, nyaman untuk malam', bg: '#0d1117', p: '#151b23', a: '#4c8dff' },
  { id: 'hitam', n: 'Hitam (AMOLED)', d: 'Hitam pekat, hemat baterai OLED', bg: '#000', p: '#0c0c0e', a: '#5b9dff' },
  { id: 'senja', n: 'Senja', d: 'Ungu lembut, kontras tidak keras', bg: '#1e1e2e', p: '#262637', a: '#89b4fa' },
  { id: 'terang', n: 'Terang', d: 'Putih bersih untuk siang hari', bg: '#f4f5f7', p: '#ffffff', a: '#2563eb' },
  { id: 'kertas', n: 'Kertas', d: 'Krem hangat, enak untuk baca lama', bg: '#f2ead7', p: '#faf5e8', a: '#b45309' },
];
const LIGHT = new Set(['terang', 'kertas']);
const resolvedTheme = () => { const t = store.get('theme', 'sistem'); return t === 'sistem' ? (matchMedia('(prefers-color-scheme: light)').matches ? 'terang' : 'gelap') : t; };
const isLightTheme = () => LIGHT.has(document.documentElement.dataset.theme);
function termTheme() {
  const c = getComputedStyle(document.documentElement), v = (k) => c.getPropertyValue(k).trim();
  return { background: v('--term-bg') || '#0d1117', foreground: v('--term-fg') || '#e6edf3', cursor: v('--acc') || '#4c8dff', selectionBackground: v('--term-sel') || '#33507a' };
}
function applyPrefs() {
  const h = document.documentElement;
  h.dataset.theme = resolvedTheme();
  for (const k of ['text', 'sw', 'width', 'density', 'panel']) { const v = store.get(k, ''); if (v) h.dataset[k] = v; else h.removeAttribute('data-' + k); }
  if (store.get('rail', false)) h.dataset.side = 'rail'; else h.removeAttribute('data-side');
  if (store.get('swipe', 'on') === 'off') h.dataset.swipe = 'off'; else h.removeAttribute('data-swipe');
  const bg = getComputedStyle(h).getPropertyValue('--panel').trim(); if (bg) $('#tcolor')?.setAttribute('content', bg);
  try { window.monaco?.editor.setTheme(isLightTheme() ? 'vs' : 'vs-dark'); } catch {}
  window.dispatchEvent(new Event('themechange'));
}
matchMedia('(prefers-color-scheme: light)').addEventListener?.('change', () => { if (store.get('theme', 'sistem') === 'sistem') applyPrefs(); });
$('#railBtn').onclick = () => { store.set('rail', !store.get('rail', false)); applyPrefs(); $('#railBtn').textContent = store.get('rail', false) ? '»' : '«'; };
$('#railBtn').textContent = store.get('rail', false) ? '»' : '«';
function lookTab() {
  openTab('look', '🎨 Tampilan', (pane) => {
    const box = document.createElement('div'); box.className = 'home settings'; pane.append(box);
    const seg = (key, def, opts) => `<div class="opts" role="group">${opts.map(([v, n, d]) => `<button class="opt" data-pref="${key}" data-val="${v}" aria-pressed="${store.get(key, def) === v}" ${d ? `title="${esc(d)}"` : ''}>${esc(n)}</button>`).join('')}</div>`;
    let autoH = 3;
    json('/autosleep').then((j) => { autoH = j.hours; draw(); }).catch(() => {});
    const draw = () => {
      const cur = store.get('theme', 'sistem');
      box.innerHTML = `
        <h2>Tema</h2>
        <div class="tgrid">${THEMES.map((t) => `<button class="tcard" data-pref="theme" data-val="${t.id}" aria-pressed="${cur === t.id}"><span class="pv" style="background:${t.bg}"><i style="background:${t.p}"></i><b style="background:${t.a}"></b></span><span class="tn">${esc(t.n)}</span><small>${esc(t.d)}</small></button>`).join('')}</div>
        <h2>Ukuran teks</h2>${seg('text', '', [['kecil', 'Kecil'], ['', 'Normal'], ['besar', 'Besar'], ['sangat', 'Sangat besar']])}
        <h2>Lebar kolom percakapan</h2>
        ${seg('width', '', [['', 'Otomatis', 'Menyesuaikan lebar layar'], ['sempit', 'Sempit'], ['nyaman', 'Nyaman'], ['lebar', 'Lebar'], ['penuh', 'Penuh']])}
        <div class="empty">Otomatis: kolom ±74% lebar area chat (min 680, maks 1180 px) — layar lebar tetap terisi tanpa baris yang terlalu panjang.</div>
        <h2>Panel sesi di HP</h2>
        ${seg('panel', 'kiri', [['kiri', '◀ Kiri'], ['kanan', 'Kanan ▶']])}
        ${seg('swipe', 'on', [['on', 'Geser untuk membuka'], ['off', 'Hanya tombol ☰']])}
        <div class="empty">Kanan lebih dekat ke jempol kanan. Geser dari tepi layar atau dari bilah Chat/Terminal. Di Android, bila geseran tepi memicu tombol kembali sistem, geser dari bilah Chat/Terminal atau ubah sensitivitas gestur kembali di pengaturan HP.</div>
        <h2>Sidebar (laptop)</h2>
        ${seg('sw', '', [['ramping', 'Ramping'], ['', 'Normal'], ['lebar', 'Lebar']])}
        <div class="empty">Di laptop, tombol <b>«</b> di sidebar mengecilkannya jadi rel ikon.</div>
        <h2>Kepadatan <small class="dimtag">(hanya untuk mouse/laptop)</small></h2>
        ${seg('density', '', [['', 'Nyaman'], ['rapat', 'Rapat']])}
        <h2>Jeda otomatis <small class="dimtag">(berlaku untuk semua perangkat)</small></h2>
        <div class="opts" role="group">${[[0, 'Mati'], [1, '1 jam'], [3, '3 jam'], [6, '6 jam'], [12, '12 jam'], [24, '24 jam']].map(([v, n]) => `<button class="opt" data-asleep="${v}" aria-pressed="${autoH === v}">${n}</button>`).join('')}</div>
        <div class="empty">Sesi yang sudah <b>siap</b> dan tidak dipakai selama itu dijeda sendiri agar RAM lega (sesi yang sedang bekerja atau menunggu jawaban tidak disentuh). Ketuk sesi yang dijeda di sidebar untuk melanjutkannya, percakapan tetap utuh.</div>
        <div class="hero" style="margin-top:18px"><button data-reset="1">↺ Kembalikan ke bawaan</button></div>
        <h2>Bahasa suara <small class="dimtag">(tombol 🎤 di chat)</small></h2>
        <div class="opts" role="group">${[['id', 'Indonesia'], ['en', 'English'], ['auto', 'Otomatis']].map(([v, n]) => `<button class="opt" data-pref="voiceLang" data-val="${v}" aria-pressed="${store.get('voiceLang', 'id') === v}">${n}</button>`).join('')}</div>
        <div class="empty">Suara diubah jadi teks di Mac Anda (TinyASR; Whisper untuk Otomatis), tidak dikirim ke layanan lain. Ketuk 🎤 sekali: tiap Anda berhenti bicara, teksnya masuk ke kolom ketik. Setelah jeda, ucapkan <b>kirim</b> / <b>send</b> untuk mengirim atau <b>hapus</b> / <b>clear</b> untuk mengulang.</div>
        <div class="empty">Pengaturan ini tersimpan per perangkat/browser, jadi HP dan laptop boleh berbeda.</div>`;
    };
    box.addEventListener('click', (e) => {
      const as = e.target.closest('[data-asleep]');
      if (as) { api('/autosleep', 'POST', { hours: +as.dataset.asleep }).then((r) => r.json()).then((j) => { autoH = j.hours ?? autoH; draw(); toast(autoH ? `Jeda otomatis: ${autoH} jam menganggur` : 'Jeda otomatis dimatikan'); }); return; }
      const b = e.target.closest('[data-pref]'), r = e.target.closest('[data-reset]');
      if (r) { for (const k of ['theme', 'text', 'sw', 'width', 'density', 'rail', 'panel', 'swipe', 'voiceLang']) localStorage.removeItem('nscc.' + k); applyPrefs(); draw(); return; }
      if (!b) return; store.set(b.dataset.pref, b.dataset.val); applyPrefs(); draw();
    });
    draw();
  });
}

// ---------- pengaturan: akun & model ----------
function settingsTab() {
  openTab('settings', '⚙ Akun & Model', (pane) => {
    const box = document.createElement('div'); box.className = 'home settings'; pane.append(box);
    let data = null, models = null, modelErr = '', q = '';
    const load = async () => { data = await json('/settings'); if (!(document.activeElement && box.contains(document.activeElement) && /INPUT|SUMMARY/.test(document.activeElement.tagName))) draw(); };
    box.addEventListener('cd-done', () => setTimeout(load, 1500));
    const poll = setInterval(() => { if (!box.isConnected) clearInterval(poll); else if (!document.hidden) load().catch(() => {}); }, 30000);
    const winRow = (label, w) => {
      if (!w) return `<div class="srow dim"><span>${label}: belum ada data</span></div>`;
      const live = w.resetAt > Date.now(), pct = live ? Math.min(100, w.pct) : 0, lvl = pct >= 85 ? 'bad' : pct >= 65 ? 'warn' : 'ok';
      return `<div class="srow"><span>${label} <b>${pct}%</b>${live ? '' : ' (sudah reset)'}</span><span class="${lvl}">sisa ${100 - pct}%</span></div><div class="sbar"><i class="${lvl}" style="width:${pct}%"></i></div>${live ? `<div class="srow dim"><span>reset ${clockAt(w.resetAt)}</span><span data-cd="${w.resetAt}" data-done="sudah reset">${countdown(w.resetAt)}</span></div>` : ''}`;
    };
    const accRow = (a) => {
      const cool = a.cooldownUntil > Date.now(), L = a.limits, off = a.disabled;
      const state = off ? '⛔ nonaktif — tidak akan dipakai sama sekali' : cool ? `⏸ kena batas — aktif lagi ${clockAt(a.cooldownUntil)} (<span data-cd="${a.cooldownUntil}" data-done="siap dipakai">${countdown(a.cooldownUntil)}</span>)` : 'siap dipakai';
      return `<div class="row2 acc${off ? ' off' : ''}"><span class="dot ${off ? '' : cool ? 'working' : 'idle'}" ${off ? 'style="background:var(--dim)"' : ''}></span><div class="grow"><div>${esc(a.name)} ${off ? '<span class="badge">nonaktif</span>' : a.active ? '<span class="badge idle">default</span>' : ''}</div>
        <small>${state}</small>
        ${L ? winRow('5 jam', L.fiveHour) + winRow('Mingguan', L.sevenDay) + `<small>data ${Math.max(1, Math.round((Date.now() - L.updatedAt) / 60000))} mnt lalu</small>` : '<small>Limit belum terbaca — muncul setelah akun ini dipakai sekali.</small>'}</div>
        <div class="acts2">${off ? `<button class="primary" data-enable="${esc(a.name)}">Aktifkan</button>` : `${a.active ? '' : `<button data-def="${esc(a.name)}">Jadikan default</button>`}<button data-disable="${esc(a.name)}">Nonaktifkan</button>`}<button data-renacc="${esc(a.name)}">✎ Ubah nama</button><button data-relogin="${esc(a.name)}">↻ Perbarui token</button><button class="danger" data-delacc="${esc(a.name)}">Hapus</button></div></div>`;
    };
    function draw() {
      const f = data.fallback, kept = q;
      box.innerHTML = `
        <h2>Akun Claude</h2>
        ${data.allDisabled ? '<div class="warnbox">⛔ <b>Semua akun dinonaktifkan.</b> Claude tidak dipakai sama sekali; semua permintaan langsung ke provider fallback. Aktifkan satu akun untuk kembali ke Claude.</div>' : ''}
        <div class="empty">Akun dipakai bergantian otomatis saat kena batas. Akun <b>nonaktif</b> tidak pernah dipilih, termasuk saat pergantian otomatis. “Default” dipakai sesi baru. Pindah akun untuk satu sesi saja: tombol <b>/proxy-account</b> di chat.</div>
        <div class="list2">${data.accounts.map(accRow).join('') || '<div class="empty">Belum ada akun. Pakai login bawaan Claude CLI.</div>'}</div>
        <details class="addacc"><summary>＋ Tambah akun</summary>
          <div class="empty">Di terminal Mac, jalankan <code>claude setup-token</code>, login, lalu tempel token yang muncul di sini. Token disimpan di Mac Anda (izin 0600) dan tidak pernah dikirim balik ke browser.</div>
          <input type="text" id="accName" placeholder="Nama akun (mis. kantor)" autocapitalize="off"><input type="password" id="accTok" placeholder="Token (sk-ant-oat…)" autocomplete="off" autocapitalize="off" spellcheck="false">
          <button class="primary" data-addacc="1">Simpan akun</button></details>

        <h2>Provider fallback &amp; model</h2>
        <div class="card" style="cursor:default">
          <div class="h"><span>🔀</span><div class="grow">${esc(f.provider)} · <b>${esc(f.model)}</b></div></div>
          <small>${esc(f.baseUrl)} · API key: ${f.hasKey ? 'tersimpan' : 'belum ada'}</small>
          <label class="sw"><input type="checkbox" id="fbOn" ${f.enabled ? 'checked' : ''}> Fallback aktif saat semua akun kena batas</label>
          <label class="sw"><input type="checkbox" id="fbForce" ${f.forceFallback ? 'checked' : ''}> Paksa selalu pakai fallback (abaikan akun Claude)</label>
        </div>
        <div class="empty">Preset cepat:</div>
        <div class="hero">${data.presets.map((p) => `<button data-preset="${esc(p)}" ${p === f.provider ? 'class="primary"' : ''}>${esc(p)}</button>`).join('')}</div>
        <details class="addacc"><summary>Ubah URL / API key</summary>
          <input type="text" id="fbUrl" placeholder="Base URL" value="${esc(f.baseUrl)}" autocapitalize="off" spellcheck="false">
          <input type="password" id="fbKey" placeholder="${f.hasKey ? 'API key baru (kosongkan = tidak diubah)' : 'API key'}" autocomplete="off" spellcheck="false">
          <button class="primary" data-savefb="1">Simpan</button></details>

        <h2>Pilih model</h2>
        <div class="hero"><button data-loadmodels="1">${models ? '↻ Muat ulang daftar' : '⬇ Ambil daftar model dari provider'}</button></div>
        ${modelErr ? `<div class="empty" style="color:var(--bad)">${esc(modelErr)}</div>` : ''}
        ${models ? `<input type="text" id="mq" placeholder="Cari model… (${models.length})" value="${esc(kept)}" autocapitalize="off" spellcheck="false">
          <div class="list2 mlist">${models.filter((m) => m.toLowerCase().includes(kept.toLowerCase())).slice(0, 150).map((m) => `<div class="row2 pick" data-model="${esc(m)}"><div class="grow t">${esc(m)}</div>${m === f.model ? '<span class="badge idle">dipakai</span>' : ''}</div>`).join('') || '<div class="empty">Tidak ada yang cocok.</div>'}</div>` : ''}
        <div class="empty">Model berlaku untuk sesi baru. Sesi yang sedang berjalan: ketuk <b>/proxy-model</b> di chat.</div>`;
      const mq = $('#mq', box); if (mq && kept) { mq.focus(); mq.setSelectionRange(kept.length, kept.length); }
    }
    box.addEventListener('input', (e) => { if (e.target.id === 'mq') { q = e.target.value; draw(); } });
    box.addEventListener('change', async (e) => {
      if (e.target.id === 'fbOn' || e.target.id === 'fbForce') {
        const r = await api('/settings/fallback', 'PUT', e.target.id === 'fbOn' ? { enabled: e.target.checked } : { forceFallback: e.target.checked });
        if (r.ok) { data = await r.json(); draw(); toast('Disimpan'); } else toast('Gagal menyimpan', true);
      }
    });
    box.addEventListener('click', async (e) => {
      const d = e.target.dataset; const put = async (body) => { const r = await api('/settings/fallback', 'PUT', body); const j = await r.json(); if (!r.ok) return toast(j.error || 'Gagal', true); data = j; draw(); toast('Disimpan ✓'); };
      if (d.disable || d.enable) {
        const name = d.disable || d.enable, on = Boolean(d.enable);
        if (!on) {
          const others = data.accounts.filter((x) => !x.disabled && x.name !== name).length;
          const msg = others ? `“${name}” tidak akan dipakai sampai diaktifkan lagi. Sesi yang sedang memakainya pindah ke akun lain pada pesan berikutnya.` : `Ini akun Claude terakhir yang aktif. Setelah dinonaktifkan, SEMUA permintaan langsung ke provider fallback (${data.fallback.provider}) dan Claude tidak dipakai sama sekali.`;
          if (!(await ask('Nonaktifkan akun?', msg, 'Nonaktifkan'))) return;
        }
        const r = await api(`/settings/accounts/${encodeURIComponent(name)}/enabled`, 'POST', { enabled: on });
        const j = await r.json().catch(() => ({})); if (!r.ok) return toast(j.error || 'Gagal', true);
        data = j; draw(); return toast(on ? `“${name}” diaktifkan` : `“${name}” dinonaktifkan`);
      }
      if (d.renacc) return renameSheet(d.renacc, (j) => { data = j; draw(); });
      if (d.relogin) return reloginSheet(d.relogin, (j) => { data = j; draw(); });
      if (d.def) { const r = await api('/settings/accounts/default', 'POST', { name: d.def }); if (r.ok) { data = await r.json(); draw(); toast(`Default: ${d.def}`); } }
      else if (d.delacc) { if (await ask('Hapus akun?', `“${d.delacc}” dihapus dari daftar nscc. Login Claude CLI Anda tidak terpengaruh.`, 'Hapus')) { const r = await api('/settings/accounts/' + encodeURIComponent(d.delacc), 'DELETE'); data = await r.json(); draw(); } }
      else if (d.addacc) {
        const r = await api('/settings/accounts', 'POST', { name: $('#accName', box).value, token: $('#accTok', box).value });
        const j = await r.json(); if (!r.ok) return toast(j.error || 'Gagal', true); data = j; draw(); toast('Akun ditambahkan ✓');
      }
      else if (d.preset) { if (await ask('Ganti provider?', `Pakai preset “${d.preset}”. URL dan API key khusus Anda dipertahankan bila provider sama.`, 'Ganti')) { models = null; await put({ preset: d.preset }); } }
      else if (d.savefb) { models = null; await put({ baseUrl: $('#fbUrl', box).value, apiKey: $('#fbKey', box).value }); }
      else if (d.loadmodels) { modelErr = ''; const r = await api('/settings/models'); const j = await r.json(); if (!r.ok) { modelErr = j.error; models = null; } else models = j.models; draw(); }
      else if (d.model || e.target.closest('[data-model]')) { const m = d.model || e.target.closest('[data-model]').dataset.model; await put({ model: m }); }
    });
    load().catch(() => {});
  });
}


// ---------- akun: ubah nama & perbarui token ----------
function renameSheet(name, done) {
  sheet(`<h3>Ubah nama akun</h3><input id="arn" type="text" maxlength="40" autocapitalize="off" autocomplete="off" value="${esc(name)}"><div class="foot"><button data-r="0">Batal</button><button class="primary" data-r="1">Simpan</button></div>`, (sh) => {
    const inp = $('#arn', sh); inp.focus(); inp.select();
    const save = async () => {
      const r = await api(`/settings/accounts/${encodeURIComponent(name)}/rename`, 'POST', { to: inp.value });
      const j = await r.json().catch(() => ({})); if (!r.ok) return toast(j.error || 'Gagal', true);
      closeSheet(); done(j); toast('Nama diubah ✓');
    };
    inp.onkeydown = (e) => { if (e.key === 'Enter') save(); };
    sh.onclick = (e) => { const r = e.target.dataset.r; if (r === '0') closeSheet(); else if (r === '1') save(); };
  });
}
function reloginSheet(name, done) {
  const url = `/settings/accounts/${encodeURIComponent(name)}/login`, head = `<h3>Perbarui token “${esc(name)}”</h3>`;
  const cancel = () => { closeSheet(); api('/settings/login', 'DELETE').catch(() => {}); };
  sheet(`${head}<div class="empty" id="arw">Menyiapkan tautan login…</div><div class="foot"><button data-r="0">Batal</button></div>`, async (sh) => {
    sh.onclick = (e) => { if (e.target.dataset.r === '0') cancel(); };
    const r = await api(url + '/start', 'POST', {});
    const j = await r.json().catch(() => ({}));
    if (!$('#arw', sh)) return api('/settings/login', 'DELETE'); // lembar sudah ditutup
    if (!r.ok) { closeSheet(); return toast(j.error || 'Gagal memulai login', true); }
    sh.innerHTML = `${head}<div class="empty">1. Buka tautan ini dan masuk dengan akun Claude <b>yang sama</b> (cek email di halaman itu).</div>
      <a class="btnlink" href="${esc(j.url)}" target="_blank" rel="noopener noreferrer">Buka halaman login ↗</a>
      <div class="empty">2. Tempel kode yang muncul di sini.</div>
      <input id="arc" type="text" autocapitalize="off" autocomplete="off" spellcheck="false" placeholder="Kode dari halaman login">
      <div class="foot"><button data-r="0">Batal</button><button class="primary" data-r="1">Simpan token baru</button></div>`;
    sh.onclick = async (e) => {
      if (e.target.dataset.r === '0') return cancel();
      if (e.target.dataset.r !== '1') return;
      const code = $('#arc', sh).value.trim(); if (!code) return toast('Tempel kodenya dulu', true);
      e.target.disabled = true; e.target.textContent = 'Memproses…';
      const res = await api(url + '/finish', 'POST', { code });
      const out = await res.json().catch(() => ({})); closeSheet();
      if (!res.ok) return toast(out.error || 'Gagal', true);
      done(out); toast('Token diperbarui ✓');
    };
  });
}

// ---------- muat ulang & pembaruan (PWA tidak punya tombol reload) ----------
async function hardReload() {
  try { (await navigator.serviceWorker?.getRegistrations?.())?.forEach((r) => r.update()); } catch {}
  location.reload();
}
let uiVersion = null;
async function checkVersion() {
  try {
    const { v } = await (await fetch('/version', { cache: 'no-store' })).json();
    if (uiVersion === null) { uiVersion = v; return; }
    if (v !== uiVersion) $('#update').hidden = false;
  } catch {}
}
$('#updateBtn').onclick = hardReload;
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkVersion(); });
setInterval(() => { if (!document.hidden) checkVersion(); }, 60000); // HP yang dibiarkan terbuka tetap tahu ada versi baru
checkVersion(); setInterval(checkVersion, 60000);

// ---------- login & start ----------
function showLogin() { $('#login').hidden = false; $('#tok').focus(); }
async function doLogin(token) {
  const r = await fetch('/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
  if (r.ok) { $('#login').hidden = true; $('#err').textContent = ''; return start(); }
  $('#err').textContent = 'Token salah.';
}
$('#loginForm').onsubmit = (e) => { e.preventDefault(); doLogin($('#tok').value.trim()); };

let started = false, pollers = [];
async function start() {
  if (!started) { started = true; applyPrefs(); buildKeys(); renderNotifyBtn(); notifyOn(); openTab('home', '🏠 Beranda', buildHome, { pinned: true }); }
  try {
    [state.ws, state.live, state.sleep, state.hist] = await Promise.all([json('/workspaces'), json('/sessions'), json('/sleeping'), json('/history')]);
  } catch { return; }
  renderLive(); renderHome();
  pollers.forEach(clearInterval);
  pollers = [
    setInterval(() => { if ((!document.hidden || store.get('notify', false)) && $('#login').hidden) refreshLive().catch(() => {}); }, 4000),
    setInterval(async () => { if (!document.hidden && $('#login').hidden) { state.hist = await json('/history').catch(() => state.hist); if (current === 'home') renderHome(); } }, 30000),
  ];
}
(async () => {
  const hash = location.hash;
  const clean = () => history.replaceState(null, '', location.pathname);
  const pm = hash.match(/^#p=([\w-]+)/);
  if (pm) { // dipindai dari QR: tukar kode sekali-pakai dengan cookie perangkat ini
    clean();
    const r = await fetch('/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: pm[1] }) });
    if (r.ok) return start();
    showLogin(); $('#err').textContent = 'Kode QR kedaluwarsa atau sudah dipakai. Buat ulang dari laptop.'; return;
  }
  const m = hash.match(/^#t=([\w-]+)/);
  if (m) { clean(); return doLogin(m[1]); }
  // laptop ini: coba login lokal otomatis bila belum punya sesi
  const probe = await fetch('/api/workspaces');
  if (probe.status === 401) {
    const l = await fetch('/auth/local', { method: 'POST' });
    if (!l.ok) return showLogin();
  }
  start();
})();
