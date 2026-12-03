/* Wright Performance Customers — iPhone app (installable web app). Syncs with the PC app through GitHub. */
{
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDate = (d) => d ? new Date(d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '';
const fmtDT = (d) => d ? new Date(d).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
const kb = (n) => n >= 1048576 ? (n / 1048576).toFixed(2) + ' MB' : ((n || 0) / 1024).toFixed(1) + ' KB';
const hex = (n) => '0x' + n.toString(16).toUpperCase().padStart(6, '0');
const now = () => new Date().toISOString();
const rid = (p) => p + '_' + [...crypto.getRandomValues(new Uint8Array(6))].map(b => b.toString(16).padStart(2, '0')).join('');
const STATUSES = ['Waiting on stock read', 'In progress', 'Waiting on logs', 'Sent to customer', 'Done', 'Closed'];
const SCOLOR = { 'Waiting on stock read': '#f5a524', 'In progress': '#4f8cff', 'Waiting on logs': '#a855f7', 'Sent to customer': '#2fbf71', 'Done': '#6b7280', 'Closed': '#3f3f46' };
const CFG_KEY = 'wpc.cfg';
const API = (window.WPC_API || 'https://api.github.com');

// The content area scrolls, not the page (HQ's phone shell).
function toTop() { const m = document.getElementById('app'); if (m) m.scrollTop = 0; }
// From Wright HQ: iOS 26 home-screen apps sometimes report the screen ~50pt short,
// leaving a band under the tab bar, so size the app to the real screen height.
function fitScreen() {
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.userAgent));
  const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  const root = document.documentElement.style;
  if (!ios || !standalone) return root.removeProperty('--app-h');
  const portrait = matchMedia('(orientation: portrait)').matches;
  const full = portrait ? Math.max(window.screen.width, window.screen.height) : Math.min(window.screen.width, window.screen.height);
  const kb = window.visualViewport && visualViewport.height < innerHeight - 80;
  root.setProperty('--app-h', `${kb ? innerHeight : Math.max(full, innerHeight)}px`);
}
fitScreen();
for (const ev of ['resize', 'orientationchange', 'pageshow']) window.addEventListener(ev, () => setTimeout(fitScreen, 60));
window.visualViewport?.addEventListener('resize', () => setTimeout(fitScreen, 60));

// ---------- IndexedDB ----------
const idb = (() => {
  let dbp;
  const open = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open('wp-customers', 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('kv'); r.result.createObjectStore('blobs'); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
  const tx = async (store, mode, fn) => { const d = await open(); return new Promise((res, rej) => { const t = d.transaction(store, mode); const q = fn(t.objectStore(store)); t.oncomplete = () => res(q && q.result); t.onerror = () => rej(t.error); }); };
  return {
    get: (s, k) => tx(s, 'readonly', o => o.get(k)),
    put: (s, k, v) => tx(s, 'readwrite', o => o.put(v, k)),
    del: (s, k) => tx(s, 'readwrite', o => o.delete(k)),
  };
})();

// ---------- state ----------
const EMPTY_D = () => ({ version: 1, customers: [], vehicles: [], tunes: [], revisions: [], emails: [], queue: [], repairs: [] });
let D = EMPTY_D();
const RSTAT = WPSync.REPAIR_STATUSES, money = WPSync.money, num = WPSync.num;
const RCOLOR = { 'Quote': '#94a3b8', 'Scheduled': '#4f8cff', 'In progress': '#f5a524', 'Waiting on parts': '#a855f7', 'Done – unpaid': '#ff3b30', 'Paid': '#2fbf71', 'Cancelled': '#3f3f46' };
const RDONE = ['Paid', 'Cancelled'], TDONE = ['Done', 'Closed'];
let cfg = {};
try { cfg = JSON.parse(localStorage.getItem(CFG_KEY) || '{}'); } catch {}
const ui = { tab: 'customers', cust: null, q: '', status: 'Active', biz: 'all', open: new Set(), syncing: false, dirty: false };
try { ui.biz = localStorage.getItem('wpc.biz') || 'all'; } catch {}
const live = (c) => D[c].filter(x => !x.deleted);
const by = (c, id) => D[c].find(x => x.id === id);
const revsOf = (tid) => live('revisions').filter(r => r.tuneId === tid).sort((a, b) => (a.kind === 'stock' ? -1 : 1) - (b.kind === 'stock' ? -1 : 1) || a.rev - b.rev);
const vehName = (v) => v ? [v.year, v.model, v.engine && `(${v.engine})`].filter(Boolean).join(' ') : '';
const stamp = (r) => { r.updatedAt = now(); return r; };

async function persist() { await idb.put('kv', 'db', D); }
function saveCfg() { try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch {} }

function toast(msg, err) {
  const box = $('#toast'); box.innerHTML = '';
  const d = document.createElement('div'); d.textContent = msg; if (err) d.className = 'err';
  box.appendChild(d); setTimeout(() => d.remove(), err ? 5000 : 2200);
}

// ---------- sync ----------
const gh = () => cfg.token && cfg.repo ? new WPSync.GitHub({ token: cfg.token, repo: cfg.repo, api: API }) : null;
async function sync(quiet) {
  const g = gh(); if (!g || ui.syncing) return;
  if (!navigator.onLine) { if (!quiet) toast('Offline — changes are saved and will sync later'); return; }
  ui.syncing = true; syncLabel();
  try {
    await WPSync.syncOnce(g, {
      getLocal: () => D,
      setLocal: (d) => { for (const c of WPSync.COLLS) D[c] = d[c]; },
      readBlob: async (sha) => (await idb.get('blobs', sha)) || null,
      wantBlob: () => false,
      writeBlob: () => {},
      log: () => {},
    });
    await persist();
    cfg.lastSync = now(); ui.dirty = false; saveCfg();
    if (!quiet) toast('Synced');
  } catch (e) {
    toast('Sync failed: ' + e.message, true);
  } finally { ui.syncing = false; syncLabel(); render(); }
}
let syncT;
function changed() { ui.dirty = true; persist(); render(); clearTimeout(syncT); syncT = setTimeout(() => sync(true), 2500); }
function syncLabel() {
  $('#syncBtn').classList.toggle('spin', ui.syncing);
  $('#syncBtn').classList.toggle('dirty', ui.dirty && !ui.syncing);
  $('#syncText').textContent = ui.syncing ? 'Syncing' : ui.dirty ? 'Not synced' : cfg.lastSync ? fmtDT(cfg.lastSync) : '';
}

async function getBlob(sha) {
  let b = await idb.get('blobs', sha);
  if (b) return b;
  const g = gh(); if (!g) throw new Error('Not connected');
  const f = await g.getFile(`blobs/${sha}`);
  if (!f) throw new Error('That file hasn’t been uploaded from the PC yet — open the PC app so it can sync');
  await idb.put('blobs', sha, f.bytes);
  return f.bytes;
}
async function sha256(u8) { const h = await crypto.subtle.digest('SHA-256', u8); return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, '0')).join(''); }

// ---------- sheet (forms) ----------
function sheet(html) { $('#sheetCard').innerHTML = '<div class="grab"></div>' + html; $('#sheet').classList.remove('hidden'); return $('#sheetCard'); }
function closeSheet() { $('#sheet').classList.add('hidden'); $('#sheetCard').innerHTML = ''; }
$('#sheet').addEventListener('click', (e) => { if (e.target.id === 'sheet') closeSheet(); });
function form(title, fields, { submit = 'Save', intro = '', extra = '' } = {}) {
  return new Promise((resolve) => {
    const f = (x) => {
      const v = x.value ?? '';
      if (x.type === 'html') return x.html;
      if (x.type === 'select') return `<label>${esc(x.label)}</label><select name="${x.k}">${x.options.map(o => { const [val, lab] = Array.isArray(o) ? o : [o, o]; return `<option value="${esc(val)}" ${String(val) === String(v) ? 'selected' : ''}>${esc(lab)}</option>`; }).join('')}</select>`;
      if (x.type === 'textarea') return `<label>${esc(x.label)}</label><textarea name="${x.k}" rows="${x.rows || 4}">${esc(v)}</textarea>`;
      return `<label>${esc(x.label)}</label><input name="${x.k}" type="${x.type || 'text'}" value="${esc(v)}" placeholder="${esc(x.ph || '')}" ${x.type === 'email' ? 'autocapitalize="off"' : ''} autocomplete="off">`;
    };
    const c = sheet(`<h3>${esc(title)}</h3>${intro}<form>${fields.map(f).join('')}${extra}<div class="btns"><button type="button" class="ghost" data-x>Cancel</button><button type="submit">${esc(submit)}</button></div></form>`);
    c.querySelector('[data-x]').onclick = () => { closeSheet(); resolve(null); };
    c.querySelector('form').onsubmit = (e) => { e.preventDefault(); const o = {}; for (const x of fields) if (x.k) o[x.k] = c.querySelector(`[name="${x.k}"]`).value; closeSheet(); resolve(o); };
  });
}
function confirmSheet(msg, yes = 'Delete') {
  return new Promise((resolve) => {
    const c = sheet(`<h3>Are you sure?</h3><p>${msg}</p><div class="btns"><button class="ghost" data-n>Cancel</button><button class="danger" data-y>${esc(yes)}</button></div>`);
    c.querySelector('[data-n]').onclick = () => { closeSheet(); resolve(false); };
    c.querySelector('[data-y]').onclick = () => { closeSheet(); resolve(true); };
  });
}

// ---------- views ----------
function render() {
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === ui.tab));
  $('#qBadge').textContent = live('queue').length || '';
  syncLabel();
  const app = $('#app');
  if (!cfg.token) { app.innerHTML = setupView(); return; }
  if (ui.tab === 'customers') app.innerHTML = ui.cust && by('customers', ui.cust) && !by('customers', ui.cust).deleted ? customerView(by('customers', ui.cust)) : listView();
  if (ui.tab === 'sort') app.innerHTML = sortView();
  if (ui.tab === 'activity') app.innerHTML = activityView();
  if (ui.tab === 'settings') app.innerHTML = settingsView();
  if (ui._focus) { const s = $('#q'); if (s) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); } ui._focus = false; }
}

function setupView() {
  return `<h1>Connect to your PC app</h1>
  <p class="muted">Your customers live in a private GitHub repo that the PC app syncs to. Enter the same repo and token you put in the PC app’s Settings → Phone sync.</p>
  <form id="setup"><label>Repo</label><input name="repo" value="${esc(cfg.repo || 'wrightperf-web/wright-customers-data')}" autocapitalize="off" autocomplete="off">
  <label>GitHub token</label><input name="token" type="password" placeholder="github_pat_…" autocapitalize="off" autocomplete="off">
  <div style="margin-top:16px"><button type="submit" style="width:100%">Connect</button></div></form>
  <div class="help">Tip: in Safari tap <b>Share → Add to Home Screen</b> so this opens like a normal app.</div>`;
}

function summary(c) {
  const tunes = live('tunes').filter(t => t.customerId === c.id);
  const jobs = live('repairs').filter(j => j.customerId === c.id);
  const v = live('vehicles').find(v => v.customerId === c.id);
  const last = [c.updatedAt, ...live('emails').filter(e => e.customerId === c.id).map(e => e.date), ...live('revisions').filter(r => tunes.some(t => t.id === r.tuneId)).map(r => r.date), ...jobs.map(j => j.updatedAt)].filter(Boolean).sort().pop();
  const aTune = tunes.find(t => !TDONE.includes(t.status)), aJob = jobs.find(j => !RDONE.includes(j.status));
  let status, color;
  if (ui.biz === 'repairs' || (ui.biz === 'all' && aJob && !aTune)) { const j = aJob || jobs[0]; status = j ? j.status : 'No repair jobs'; color = RCOLOR[status]; }
  else { const t = aTune || tunes[0]; status = t ? t.status : jobs.length ? (aJob || jobs[0]).status : 'New'; color = t ? SCOLOR[status] : RCOLOR[status]; }
  const owed = jobs.reduce((s, j) => s + (['Done – unpaid', 'Paid'].includes(j.status) ? Math.max(0, WPSync.repairTotals(j).balance) : 0), 0);
  return { tunes, jobs, v, last, status, color, aTune, aJob, owed };
}
function listView() {
  const q = ui.q.toLowerCase();
  let list = live('customers').map(c => ({ c, ...summary(c) }));
  if (ui.biz === 'tuning') list = list.filter(x => x.tunes.length || !x.jobs.length);
  if (ui.biz === 'repairs') list = list.filter(x => x.jobs.length || !x.tunes.length);
  if (q) list = list.filter(({ c, tunes, jobs }) => [c.name, c.phone, c.location, ...(c.emails || []), ...live('vehicles').filter(v => v.customerId === c.id).map(v => [v.year, v.model, v.vin, v.engine, v.dme].join(' ')), ...tunes.map(t => t.name + ' ' + t.code), ...jobs.map(j => [j.title, j.code, j.location].join(' '))].join(' ').toLowerCase().includes(q));
  const stats = ui.biz === 'repairs' ? RSTAT : ui.biz === 'tuning' ? STATUSES : [];
  if (!['Active', 'All', ...stats].includes(ui.status)) ui.status = 'Active';
  if (ui.status === 'Active') list = list.filter(x => (!x.tunes.length && !x.jobs.length) || (ui.biz !== 'repairs' && x.aTune) || (ui.biz !== 'tuning' && x.aJob));
  else if (ui.status !== 'All') list = list.filter(x => x.tunes.some(t => t.status === ui.status) || x.jobs.some(j => j.status === ui.status));
  list.sort((a, b) => (b.last || '').localeCompare(a.last || ''));
  const today = new Date().toISOString().slice(0, 10);
  const upcoming = ui.biz === 'tuning' || q ? [] : live('repairs').filter(j => j.date && j.date.slice(0, 10) >= today && !RDONE.includes(j.status)).sort((a, b) => a.date.localeCompare(b.date)).slice(0, 4);
  const owed = ui.biz === 'tuning' ? 0 : live('repairs').reduce((s, j) => s + (j.status === 'Cancelled' || !['Done – unpaid', 'Paid'].includes(j.status) ? 0 : Math.max(0, WPSync.repairTotals(j).balance)), 0);
  return `<div class="seg">${[['all', 'All'], ['tuning', 'Tuning'], ['repairs', 'Repairs']].map(([k, l]) => `<button data-biz="${k}" class="${ui.biz === k ? 'on' : ''}">${l}</button>`).join('')}</div>
  <div class="search"><input id="q" type="search" placeholder="Search name, car, VIN, code" value="${esc(ui.q)}">
    <select id="statusF">${['Active', 'All', ...stats].map(s => `<option value="${esc(s)}" ${s === ui.status ? 'selected' : ''}>${s === 'Waiting on stock read' ? 'Waiting on read' : s}</option>`).join('')}</select></div>
  ${upcoming.length ? `<h2><span>Coming up</span></h2><div class="list">${upcoming.map(j => { const c = by('customers', j.customerId) || {}; const v = by('vehicles', j.vehicleId); return `<div class="row" data-a="openCust" data-id="${j.customerId}"><span class="dot" style="background:${RCOLOR[j.status]}"></span><div class="main"><div class="t">${fmtDT(j.date)} · ${esc(c.name)}</div><div class="s">${esc(j.title)}${v ? ' · ' + esc(vehName(v)) : ''}${j.location ? ' · ' + esc(j.location) : ''}</div></div><span class="chev">›</span></div>`; }).join('')}</div>` : ''}
  ${owed > 0.004 ? `<div class="help" style="border-left-color:var(--accent2)">You're owed <b>${money(owed)}</b> on finished repair jobs.</div>` : ''}
  <h2><span>${list.length} customer${list.length === 1 ? '' : 's'}</span><button class="mini" data-a="newCustomer">+ Customer</button></h2>
  ${list.length ? `<div class="list">${list.map(({ c, v, status, color, last, tunes, jobs, owed }) => `<div class="row" data-a="openCust" data-id="${c.id}">
    <span class="dot" style="background:${color || '#333'}"></span>
    <div class="main"><div class="t">${esc(c.name || '(no name)')}</div><div class="s">${esc(vehName(v) || (c.emails || [])[0] || c.phone || '')}</div><div class="s">${tunes.length ? '<span class="biz t">TUNE</span>' : ''}${jobs.length ? '<span class="biz r">REPAIR</span>' : ''}${esc(status)} · ${fmtDate(last)}${owed > 0.004 ? ` · <span style="color:var(--accent2)">owes ${money(owed)}</span>` : ''}</div></div><span class="chev">›</span></div>`).join('')}</div>`
    : `<div class="empty">${D.customers.length ? 'No customers match.' : 'No customers yet. Tap the sync status at the top to pull them from the PC, or add one.'}</div>`}`;
}

function customerView(c) {
  const vs = live('vehicles').filter(v => v.customerId === c.id);
  const tunes = live('tunes').filter(t => t.customerId === c.id).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  const emails = live('emails').filter(e => e.customerId === c.id).sort((a, b) => b.date.localeCompare(a.date));
  return `<button class="back" data-a="backList">‹ Customers</button>
  <h1>${esc(c.name)}</h1>
  <div class="chips">${(c.emails || []).map(e => `<a class="chip" href="mailto:${esc(e)}">${esc(e)}</a>`).join('')}${c.phone ? `<a class="chip" href="tel:${esc(c.phone.replace(/[^\d+]/g, ''))}">${esc(c.phone)}</a><a class="chip" href="sms:${esc(c.phone.replace(/[^\d+]/g, ''))}">Text</a>` : ''}${c.location ? `<span class="chip">${esc(c.location)}</span>` : ''}</div>
  ${c.notes ? `<div class="notes">${esc(c.notes)}</div>` : ''}
  <div class="addrow"><button class="ghost mini" data-a="editCustomer" data-id="${c.id}">Edit</button><button class="danger mini" data-a="delCustomer" data-id="${c.id}">Delete</button></div>

  <h2><span>Vehicles</span><button class="mini" data-a="newVehicle" data-id="${c.id}">+ Vehicle</button></h2>
  ${vs.map(v => `<div class="card" data-a="editVehicle" data-id="${v.id}"><div class="hd"><b>${esc(vehName(v) || 'Vehicle')}</b><span class="chev">›</span></div>
    <div class="muted small">${[v.dme && 'DME ' + v.dme, v.vin && 'VIN ' + v.vin].filter(Boolean).map(esc).join(' · ')}</div>${v.mods ? `<div class="notes small">${esc(v.mods)}</div>` : ''}</div>`).join('') || '<div class="muted small">No vehicles yet.</div>'}

  ${ui.biz === 'repairs' ? repairsSec(c) + tunesSec(c, tunes) : tunesSec(c, tunes) + repairsSec(c)}

  <h2><span>Email · ${emails.length}</span></h2>
  ${emails.map(e => mailItem(e)).join('') || '<div class="muted small">No email yet. The PC app picks these up from your inbox.</div>'}`;
}

function tunesSec(c, tunes) {
  return `<h2><span>Tunes</span><button class="mini" data-a="newTune" data-id="${c.id}">+ Tune</button></h2>${tunes.map(tuneCard).join('') || '<div class="muted small">No tunes.</div>'}`;
}
function repairsSec(c) {
  const jobs = live('repairs').filter(j => j.customerId === c.id).sort((a, b) => (b.date || b.createdAt || '').localeCompare(a.date || a.createdAt || ''));
  setTimeout(loadThumbs, 0);
  return `<h2><span>Repair jobs</span><button class="mini" data-a="newRepair" data-id="${c.id}">+ Job</button></h2>${jobs.map(repairCard).join('') || '<div class="muted small">No repair jobs.</div>'}`;
}
function repairCard(j) {
  const v = by('vehicles', j.vehicleId), t = WPSync.repairTotals(j);
  return `<div class="card"><div class="hd"><b>${esc(j.title)}</b><span class="code">WP-${j.code}</span></div>
  <div class="muted small">${esc(vehName(v))}${j.mileage ? ' · ' + esc(j.mileage) + ' mi' : ''}</div>
  <div class="muted small">${j.date ? fmtDT(j.date) : 'No date'}${j.location ? ` · <a class="maplink" href="https://maps.apple.com/?q=${encodeURIComponent(j.location)}">${esc(j.location)}</a>` : ''}</div>
  <select class="status" data-a="repairStatus" data-id="${j.id}" style="border-color:${RCOLOR[j.status]}">${RSTAT.map(s => `<option ${s === j.status ? 'selected' : ''}>${s}</option>`).join('')}</select>
  ${j.complaint ? `<div class="lbl">Customer says</div><div class="notes small">${esc(j.complaint)}</div>` : ''}
  ${j.workDone ? `<div class="lbl">Work done</div><div class="notes small">${esc(j.workDone)}</div>` : ''}
  ${(j.parts || []).length ? `<div class="lbl">Parts</div>${j.parts.map(p => `<div class="line"><span>${esc(num(p.qty || 1))} × ${esc(p.name)}${p.partNo ? ` <span class="muted">${esc(p.partNo)}</span>` : ''}</span><span>${money(num(p.qty || 1) * num(p.price))}</span></div>`).join('')}` : ''}
  <div class="tots">
    ${t.parts ? `<div class="line"><span>Parts</span><span>${money(t.parts)}</span></div>` : ''}
    ${t.labor ? `<div class="line"><span>Labor ${num(j.laborHours)}h × ${money(num(j.laborRate))}</span><span>${money(t.labor)}</span></div>` : ''}
    ${t.tax ? `<div class="line"><span>Tax ${num(j.taxRate)}%</span><span>${money(t.tax)}</span></div>` : ''}
    ${t.trip ? `<div class="line"><span>Trip fee</span><span>${money(t.trip)}</span></div>` : ''}
    ${t.discount ? `<div class="line"><span>Discount</span><span>-${money(t.discount)}</span></div>` : ''}
    <div class="line tot"><span>Total</span><span>${money(t.total)}</span></div>
    ${(j.payments || []).map(p => `<div class="line pay"><span>Paid · ${esc(p.method || '')} ${fmtDate(p.at)}</span><span>-${money(num(p.amount))}</span></div>`).join('')}
    <div class="line bal ${t.balance > 0.004 ? 'due' : ''}"><span>${t.balance > 0.004 ? 'Balance due' : 'Paid in full'}</span><span>${money(Math.max(0, t.balance))}</span></div>
    <div class="muted small">Profit ${money(t.profit)} (parts cost ${money(t.partsCost)})</div>
  </div>
  ${(j.photos || []).length ? `<div class="photos">${j.photos.map(p => `<div class="ph" data-a="viewPhoto" data-id="${j.id}" data-pid="${p.id}"><img data-sha="${p.sha256}" alt=""></div>`).join('')}</div>` : ''}
  <div class="addrow wrap"><button class="mini" data-a="addPayment" data-id="${j.id}">+ Payment</button><button class="ghost mini" data-a="addPhoto" data-id="${j.id}">Photo</button><button class="ghost mini" data-a="shareDoc" data-id="${j.id}">Quote / invoice</button><button class="ghost mini" data-a="editRepair" data-id="${j.id}">Edit</button></div>
  <input type="file" id="photo_${j.id}" accept="image/*" hidden></div>`;
}
const thumbURLs = new Map();
async function loadThumbs() {
  for (const img of document.querySelectorAll('img[data-sha]:not([src])')) {
    const sha = img.dataset.sha;
    if (thumbURLs.has(sha)) { img.src = thumbURLs.get(sha); continue; }
    try { const b = await getBlob(sha); const u = URL.createObjectURL(new Blob([b])); thumbURLs.set(sha, u); img.src = u; } catch { img.alt = '…'; }
  }
}
function toLocalInput(iso) { if (!iso) return ''; const d = new Date(iso); if (isNaN(d)) return ''; const z = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}T${z(d.getHours())}:${z(d.getMinutes())}`; }
function repairSheet(j, cid) {
  return new Promise((resolve) => {
    const c = by('customers', cid), vs = live('vehicles').filter(v => v.customerId === cid);
    const lastJob = live('repairs').sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))[0] || {};
    j = j || { title: '', status: 'Quote', parts: [], laborRate: cfg.laborRate ?? lastJob.laborRate ?? 85, taxRate: cfg.taxRate ?? lastJob.taxRate ?? 0, tripFee: cfg.tripFee ?? lastJob.tripFee ?? 0 };
    const partRow = (p = {}) => `<div class="prow"><input data-p="name" value="${esc(p.name || '')}" placeholder="Part"><input data-p="qty" value="${esc(p.qty ?? 1)}" inputmode="decimal" placeholder="Qty"><input data-p="cost" value="${esc(p.cost ?? '')}" inputmode="decimal" placeholder="Cost"><input data-p="price" value="${esc(p.price ?? '')}" inputmode="decimal" placeholder="Price"><button type="button" class="danger mini" data-rm>✕</button><input data-p="partNo" class="pn" value="${esc(p.partNo || '')}" placeholder="Part # / where from"></div>`;
    const el = sheet(`<h3>${j.id ? 'Edit job' : 'New repair job'}</h3><p class="muted small">${esc(c.name)}</p><form>
      <label>Job</label><input name="title" value="${esc(j.title)}" placeholder="Front brakes + rotors">
      <label>Vehicle</label><select name="vehicleId"><option value="">— none —</option>${vs.map(v => `<option value="${v.id}" ${v.id === (j.vehicleId || (vs[0] || {}).id) ? 'selected' : ''}>${esc(vehName(v) || 'Vehicle')}</option>`).join('')}</select>
      <div class="two"><div><label>When</label><input name="date" type="datetime-local" value="${toLocalInput(j.date)}"></div><div><label>Status</label><select name="status">${RSTAT.map(x => `<option ${x === j.status ? 'selected' : ''}>${x}</option>`).join('')}</select></div></div>
      <div class="two"><div><label>Location</label><input name="location" value="${esc(j.location || c.location || '')}"></div><div><label>Mileage</label><input name="mileage" inputmode="numeric" value="${esc(j.mileage || '')}"></div></div>
      <label>Customer says</label><textarea name="complaint" rows="2">${esc(j.complaint || '')}</textarea>
      <label>Work done (on the invoice)</label><textarea name="workDone" rows="3">${esc(j.workDone || '')}</textarea>
      <label>Parts — cost is what you paid, price is what you charge</label><div class="plist">${(j.parts || []).map(partRow).join('')}</div>
      <button type="button" class="ghost mini" data-addpart>+ Part</button>
      <div class="two"><div><label>Labor hours</label><input name="laborHours" inputmode="decimal" value="${esc(j.laborHours ?? '')}"></div><div><label>Rate $/hr</label><input name="laborRate" inputmode="decimal" value="${esc(j.laborRate ?? '')}"></div></div>
      <div class="three"><div><label>Tax %</label><input name="taxRate" inputmode="decimal" value="${esc(j.taxRate ?? '')}"></div><div><label>Trip fee</label><input name="tripFee" inputmode="decimal" value="${esc(j.tripFee ?? '')}"></div><div><label>Discount</label><input name="discount" inputmode="decimal" value="${esc(j.discount ?? '')}"></div></div>
      <div class="live" id="liveT"></div>
      <label>Private notes</label><textarea name="notes" rows="2">${esc(j.notes || '')}</textarea>
      ${j.id ? '<div style="margin-top:12px"><button type="button" class="danger mini" id="delJob">Delete job</button></div>' : ''}
      <div class="btns"><button type="button" class="ghost" data-x>Cancel</button><button type="submit">Save</button></div></form>`);
    const f = el.querySelector('form'), pl = el.querySelector('.plist');
    const collect = () => { const o = {}; for (const x of f.elements) if (x.name) o[x.name] = x.value; o.parts = [...pl.querySelectorAll('.prow')].map(r => { const p = {}; r.querySelectorAll('[data-p]').forEach(i => p[i.dataset.p] = i.value.trim()); return p; }).filter(p => p.name || num(p.price)); o.date = o.date ? new Date(o.date).toISOString() : ''; o.vehicleId = o.vehicleId || null; return o; };
    const upd = () => { const t = WPSync.repairTotals(collect()); el.querySelector('#liveT').innerHTML = `Total <b>${money(t.total)}</b> <span class="muted">· profit ${money(t.profit)}</span>`; };
    f.addEventListener('input', upd); upd();
    el.querySelector('[data-addpart]').onclick = () => { pl.insertAdjacentHTML('beforeend', partRow()); pl.lastElementChild.querySelector('input').focus(); };
    pl.addEventListener('click', (e) => { if (e.target.matches('[data-rm]')) { e.target.closest('.prow').remove(); upd(); } });
    el.querySelector('[data-x]').onclick = () => { closeSheet(); resolve(null); };
    const del = el.querySelector('#delJob'); if (del) del.onclick = () => { closeSheet(); resolve({ __delete: true }); };
    f.onsubmit = (e) => { e.preventDefault(); const o = collect(); if (!o.title) o.title = 'Repair'; closeSheet(); resolve(o); };
  });
}
function newCode() { const AL = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let code; do { code = [...crypto.getRandomValues(new Uint8Array(5))].map(b => AL[b % AL.length]).join(''); } while (D.tunes.some(t => t.code === code) || D.repairs.some(t => t.code === code)); return code; }

function tuneCard(t) {
  const v = by('vehicles', t.vehicleId);
  const revs = revsOf(t.id).slice().reverse();
  return `<div class="card"><div class="hd"><b>${esc(t.name)}</b><span class="code">WP-${t.code}</span></div>
  <div class="muted small">${esc(vehName(v))}${v && v.dme ? ' · ' + esc(v.dme) : ''}</div>
  ${t.notes ? `<div class="notes small" style="margin-top:6px">${esc(t.notes)}</div>` : ''}
  <select class="status" data-a="tuneStatus" data-id="${t.id}">${STATUSES.map(s => `<option ${s === t.status ? 'selected' : ''}>${s}</option>`).join('')}</select>
  ${revs.map(r => {
    const d = r.diff;
    const diff = !d ? '' : d.error ? esc(d.error) : d.sizeMismatch ? `size differs from ${esc(d.label)}` : `<a href="#" data-a="showDiff" data-id="${r.id}" style="color:inherit">${d.bytes.toLocaleString()} byte${d.bytes === 1 ? '' : 's'} / ${d.regionCount} region${d.regionCount === 1 ? '' : 's'}</a> vs ${esc(d.label)}`;
    return `<div class="rev"><div class="l1"><span class="rn ${r.kind === 'stock' ? 'stock' : ''}">${r.kind === 'stock' ? 'STOCK' : 'R' + r.rev}</span><span class="fn">${esc(r.origName)}</span><span class="muted small">${fmtDate(r.date)}</span></div>
      <div class="meta">${kb(r.size)}${diff ? ' · ' + diff : ''}</div>
      <div class="tags">${(r.sent || []).map(s => `<span class="tag sent">SENT ${fmtDate(s.at)}</span>`).join('')}${r.kind === 'rev' && !(r.sent || []).length ? '<span class="tag unsent">NOT SENT</span>' : ''}${r.source === 'email' ? '<span class="tag email">FROM EMAIL</span>' : r.source === 'customer' ? '<span class="tag cust">FROM CUSTOMER</span>' : r.source === 'phone' ? '<span class="tag phone">FROM PHONE</span>' : ''}</div>
      ${r.notes ? `<div class="notes">${esc(r.notes)}</div>` : ''}
      <div class="acts">${r.kind === 'rev' ? `<button class="mini" data-a="send" data-id="${r.id}">Send</button>` : ''}<button class="ghost mini" data-a="shareFile" data-id="${r.id}">Save / share</button><button class="ghost mini" data-a="compare" data-id="${r.id}">Compare</button><button class="ghost mini" data-a="editRev" data-id="${r.id}">Notes</button></div></div>`;
  }).join('')}
  <div class="addrow"><button class="mini" data-a="addRev" data-id="${t.id}">+ Revision</button>${revs.some(r => r.kind === 'stock') ? '' : `<button class="ghost mini" data-a="addStock" data-id="${t.id}">+ Stock read</button>`}<button class="ghost mini" data-a="editTune" data-id="${t.id}">Edit</button></div>
  <input type="file" id="file_${t.id}" hidden></div>`;
}

function mailItem(e, showCust) {
  const c = showCust && by('customers', e.customerId);
  return `<div class="mail ${ui.open.has(e.id) ? 'open' : ''}" data-a="toggleMail" data-id="${e.id}"><div class="mh"><span class="dir ${e.direction}">${e.direction === 'in' ? '↓' : '↑'}</span>
    <span class="sub">${esc(e.subject)}</span><span class="who">${c ? esc(c.name) + ' · ' : ''}${e.direction === 'in' ? esc(e.from) : 'to ' + esc((e.to || []).join(', '))} · ${fmtDT(e.date)}</span></div>
    ${(e.attachments || []).length ? `<div class="atts">${e.attachments.map(a => `<span class="att">${esc(a.name)}${a.revisionId ? ' ✓' : ''}</span>`).join('')}</div>` : ''}
    <div class="body">${esc(e.text || '')}</div></div>`;
}

function sortView() {
  const items = live('queue').map(q => ({ q, e: by('emails', q.emailId) })).filter(x => x.e);
  return `<h1>To sort</h1><p class="muted small">Tune files the PC app found in email but couldn’t place — usually stock reads customers send you.</p>
  ${items.map(({ q, e }) => { const a = (e.attachments || []).find(x => x.id === q.attachmentId) || {}; const c = by('customers', e.customerId);
    return `<div class="card"><div class="hd"><b>${esc(a.name)}</b><span class="muted small">${kb(a.size)}</span></div>
    <div class="small">${e.direction === 'in' ? 'From ' + esc(e.from) : 'To ' + esc((e.to || []).join(', '))}${c ? ' · <b>' + esc(c.name) + '</b>' : ''}</div>
    <div class="muted small">${esc(e.subject)} · ${fmtDT(e.date)} · ${esc(q.reason)}</div>
    <div class="addrow"><button class="mini" data-a="fileQueue" data-id="${q.id}" ${a.sha256 ? '' : 'disabled'}>File it</button><button class="danger mini" data-a="dismissQueue" data-id="${q.id}">Dismiss</button></div></div>`; }).join('') || '<div class="empty">Nothing to sort.</div>'}`;
}
function activityView() {
  const list = live('emails').sort((a, b) => b.date.localeCompare(a.date)).slice(0, 150);
  return `<h1>Email</h1><p class="muted small">Messages the PC app matched to customers.</p>${list.map(e => mailItem(e, true)).join('') || '<div class="empty">No email yet.</div>'}`;
}
function settingsView() {
  return `<h1>Settings</h1>
  <label>Repo</label><input id="sRepo" value="${esc(cfg.repo)}" autocapitalize="off">
  <label>GitHub token</label><input id="sToken" type="password" placeholder="saved — leave blank to keep" autocapitalize="off">
  <div class="three"><div><label>Labor $/hr</label><input id="sRate" inputmode="decimal" value="${esc(cfg.laborRate ?? '')}" placeholder="same as last job"></div><div><label>Tax %</label><input id="sTax" inputmode="decimal" value="${esc(cfg.taxRate ?? '')}" placeholder="last job"></div><div><label>Trip fee</label><input id="sTrip" inputmode="decimal" value="${esc(cfg.tripFee ?? '')}" placeholder="last job"></div></div>
  <label>Your signature (used in Send)</label><textarea id="sSig" rows="2">${esc(cfg.signature || 'Marc\nWright Performance')}</textarea>
  <div class="addrow"><button data-a="saveSettings">Save</button><button class="ghost" data-a="syncNow">Sync now</button></div>
  <div class="help"><b>Connecting the PC app:</b> tap <b>Copy token</b>, then get it to the PC (AirDrop isn't on Windows, so paste it into a note or email to yourself) and paste it into the PC app under Settings → Phone sync.<div class="addrow"><button class="ghost mini" data-a="copyToken">Copy token</button></div></div>
  <div class="help"><b>How sending works on the phone:</b> tap <b>Send</b> on a revision and the share sheet opens with the bin attached and the message filled in. Pick Mail or Gmail. The PC app sees it in your Sent folder on its next sync and marks the revision as sent. Keep the <span class="code">WP-code</span> in the message.</div>
  <p class="muted small">${D.customers.length} customers · ${D.revisions.filter(r => !r.deleted).length} revisions synced${cfg.lastSync ? ' · last sync ' + fmtDT(cfg.lastSync) : ''}</p>
  <button class="danger" data-a="signOut" style="width:100%;margin-top:10px">Disconnect this phone</button>`;
}

// ---------- actions ----------
const customerFields = (c = {}) => [{ k: 'name', label: 'Name', value: c.name }, { k: 'emails', label: 'Email(s), comma separated', type: 'email', value: (c.emails || []).join(', ') },
  { k: 'phone', label: 'Phone', type: 'tel', value: c.phone }, { k: 'location', label: 'Location', value: c.location }, { k: 'notes', label: 'Notes', type: 'textarea', value: c.notes }];
const vehicleFields = (v = {}) => [{ type: 'html', html: '<div class="two">' }, { k: 'year', label: 'Year', value: v.year, type: 'text' }, { k: 'model', label: 'Model', value: v.model, ph: '328i' },
  { k: 'engine', label: 'Engine', value: v.engine, ph: 'N52' }, { k: 'dme', label: 'DME', value: v.dme, ph: 'MSV80' }, { type: 'html', html: '</div>' },
  { k: 'vin', label: 'VIN', value: v.vin }, { k: 'mods', label: 'Mods / hardware', type: 'textarea', value: v.mods, rows: 3 }, { k: 'notes', label: 'Notes', type: 'textarea', value: v.notes, rows: 2 }];
const normEmails = (s) => [...new Set(String(s || '').split(/[,;\s]+/).map(e => e.trim().toLowerCase()).filter(e => e.includes('@')))];
const tuneOpts = (cid) => live('tunes').filter(t => !cid || t.customerId === cid).map(t => [t.id, `${(by('customers', t.customerId) || {}).name || '?'} — ${t.name} (WP-${t.code})`]);

async function pickFile(tid) {
  return new Promise((resolve) => {
    const inp = document.getElementById('file_' + tid);
    inp.value = ''; inp.onchange = () => resolve(inp.files[0] || null); inp.click();
  });
}
function share(file, title, text) {
  if (navigator.canShare && navigator.canShare({ files: [file] })) return navigator.share({ files: [file], title, text });
  // fallback: download
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name; a.click();
  return Promise.resolve();
}
// iOS only opens the share sheet straight from a tap, so files are fetched first and shared from a button.
function shareSheet(file, title, text, intro = '') {
  const c = sheet(`<h3>${esc(file.name)}</h3>${intro}<p class="muted small">${kb(file.size)} ready. Save it to Files, AirDrop it to the PC, or send it.</p><div class="btns"><button class="ghost" data-x>Cancel</button><button data-go>Share…</button></div>`);
  c.querySelector('[data-x]').onclick = closeSheet;
  c.querySelector('[data-go]').onclick = () => { share(file, title, text).then(closeSheet, (e) => { if (e.name !== 'AbortError') toast(e.message, true); }); };
}
function diffSheet(d, a, b) {
  const body = d.sizeMismatch ? `Different sizes (${kb(d.aSize)} vs ${kb(d.bSize)}) — probably a full read vs a partial.` : d.bytes === 0 ? 'Files are identical.'
    : `<p><b>${d.bytes.toLocaleString()}</b> bytes differ in <b>${d.regionCount}</b> region(s).</p><div class="regions">${d.regions.map(([o, n]) => `<div>${hex(o)} +${n}</div>`).join('')}</div>`;
  const c = sheet(`<h3>${esc(a)} → ${esc(b)}</h3>${body}<div class="btns"><span></span><button data-x>Close</button></div>`);
  c.querySelector('[data-x]').onclick = closeSheet;
}

const A = {
  openCust(id) { ui.cust = id; render(); toTop(); },
  backList() { ui.cust = null; render(); },
  async newCustomer() { const v = await form('New customer', customerFields()); if (v && v.name) { const c = stamp({ id: rid('c'), name: v.name, emails: normEmails(v.emails), phone: v.phone, location: v.location, notes: v.notes, createdAt: now() }); D.customers.push(c); ui.cust = c.id; changed(); } },
  async editCustomer(id) { const c = by('customers', id); const v = await form('Edit customer', customerFields(c)); if (v) { Object.assign(c, v, { emails: normEmails(v.emails) }); stamp(c); changed(); } },
  async delCustomer(id) {
    const c = by('customers', id);
    if (!(await confirmSheet(`Delete <b>${esc(c.name)}</b> with their vehicles, tunes and revision history? Files stay on the PC.`))) return;
    const tids = D.tunes.filter(t => t.customerId === id).map(t => t.id);
    for (const r of D.revisions) if (tids.includes(r.tuneId) && !r.deleted) stamp(Object.assign(r, { deleted: true }));
    for (const t of D.tunes) if (t.customerId === id && !t.deleted) stamp(Object.assign(t, { deleted: true }));
    for (const v of D.vehicles) if (v.customerId === id && !v.deleted) stamp(Object.assign(v, { deleted: true }));
    for (const j of D.repairs) if (j.customerId === id && !j.deleted) stamp(Object.assign(j, { deleted: true }));
    stamp(Object.assign(c, { deleted: true })); ui.cust = null; changed();
  },
  async newVehicle(cid) { const v = await form('Add vehicle', vehicleFields()); if (v) { D.vehicles.push(stamp({ id: rid('v'), customerId: cid, ...v })); changed(); } },
  async editVehicle(id) {
    const veh = by('vehicles', id);
    const v = await form('Edit vehicle', vehicleFields(veh), { extra: '<div style="margin-top:12px"><button type="button" class="danger mini" id="delVeh">Delete vehicle</button></div>' });
    if (v) { Object.assign(veh, v); stamp(veh); changed(); }
  },
  async newTune(cid) {
    const vs = live('vehicles').filter(v => v.customerId === cid);
    const v = await form('New tune', [{ k: 'name', label: 'Tune name', value: 'Stage 1' }, { k: 'vehicleId', label: 'Vehicle', type: 'select', options: [['', '— none —'], ...vs.map(x => [x.id, vehName(x) || 'Vehicle'])], value: vs[0] && vs[0].id },
      { k: 'status', label: 'Status', type: 'select', options: STATUSES, value: 'Waiting on stock read' }, { k: 'notes', label: 'Notes', type: 'textarea' }]);
    if (!v) return;
    const code = newCode();
    D.tunes.push(stamp({ id: rid('t'), code, customerId: cid, vehicleId: v.vehicleId || null, name: v.name || 'Tune', status: v.status, notes: v.notes, createdAt: now() })); changed();
  },
  async editTune(id) {
    const t = by('tunes', id); const vs = live('vehicles').filter(v => v.customerId === t.customerId);
    const v = await form('Edit tune', [{ k: 'name', label: 'Tune name', value: t.name }, { k: 'vehicleId', label: 'Vehicle', type: 'select', options: [['', '— none —'], ...vs.map(x => [x.id, vehName(x) || 'Vehicle'])], value: t.vehicleId },
      { k: 'notes', label: 'Notes', type: 'textarea', value: t.notes }], { extra: '<div style="margin-top:12px"><button type="button" class="danger mini" id="delTune">Delete tune</button></div>' });
    if (v) { Object.assign(t, v, { vehicleId: v.vehicleId || null }); stamp(t); changed(); }
  },
  tuneStatus(id, el) { const t = by('tunes', id); t.status = el.value; stamp(t); changed(); },
  async addRev(tid, el, kind = 'rev') {
    const file = await pickFile(tid); if (!file) return;
    const v = await form(kind === 'stock' ? 'Stock read' : 'New revision', [{ k: 'notes', label: kind === 'stock' ? 'Notes' : 'What changed', type: 'textarea', rows: 6 }], { intro: `<p class="muted small">${esc(file.name)} · ${kb(file.size)}</p>`, submit: 'Add' });
    if (!v) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    const sha = await sha256(bytes);
    const existing = revsOf(tid);
    if (existing.some(r => r.sha256 === sha)) return toast('That exact file is already on this tune', true);
    await idb.put('blobs', sha, bytes);
    const nums = existing.filter(r => r.kind === 'rev');
    const n = kind === 'stock' ? 0 : (nums.length ? Math.max(...nums.map(r => r.rev)) + 1 : 1);
    const prev = kind === 'stock' ? null : (nums[nums.length - 1] || existing.find(r => r.kind === 'stock'));
    let diff = null;
    if (prev) { try { const pb = await getBlob(prev.sha256); diff = { against: prev.id, ...WPSync.diffBytes(pb, bytes, prev.kind === 'stock' ? 'Stock' : 'R' + prev.rev) }; } catch {} }
    D.revisions.push(stamp({ id: rid('r'), tuneId: tid, kind, rev: n, date: now(), origName: file.name, size: bytes.length, sha256: sha, notes: v.notes, source: 'phone', sent: [], diff }));
    toast(kind === 'stock' ? 'Stock read added' : `R${n} added`); changed();
  },
  addStock(tid, el) { return A.addRev(tid, el, 'stock'); },
  async editRev(id) { const r = by('revisions', id); const v = await form(`Notes — ${r.kind === 'stock' ? 'Stock' : 'R' + r.rev}`, [{ k: 'notes', label: 'Notes', type: 'textarea', value: r.notes, rows: 8 }], { extra: '<div style="margin-top:12px"><button type="button" class="danger mini" id="delRev">Remove from history</button></div>' }); if (v) { r.notes = v.notes; stamp(r); changed(); } },
  async shareFile(id) {
    const r = by('revisions', id);
    try { toast('Getting file…'); const b = await getBlob(r.sha256); shareSheet(new File([b], r.origName, { type: 'application/octet-stream' }), r.origName); }
    catch (e) { toast(e.message, true); }
  },
  async send(id) {
    const r = by('revisions', id), t = by('tunes', r.tuneId), c = by('customers', t.customerId), v = by('vehicles', t.vehicleId);
    const first = (c.name || '').split(' ')[0] || 'there';
    const subject = `${t.name} — Rev ${r.rev} [WP-${t.code}]`;
    const body = `Hey ${first},\n\nAttached is revision ${r.rev} of your ${t.name}${v ? ' for the ' + vehName(v) : ''}.\n\n${r.notes ? 'What changed:\n' + r.notes + '\n\n' : ''}Flash it, do a couple of logged pulls and send the logs back by replying to this email.\n\n${cfg.signature || ''}\n\n[WP-${t.code}]`;
    let bytes;
    try { toast('Getting file…'); bytes = await getBlob(r.sha256); } catch (e) { return toast(e.message, true); }
    const to = (c.emails || []).join(', ');
    const s = sheet(`<h3>Send R${r.rev} to ${esc(c.name)}</h3>
      <p class="muted small">The share sheet opens with <b>${esc(r.origName)}</b> attached. Choose Mail or Gmail, then paste the address and subject.</p>
      <label>To</label><input readonly value="${esc(to)}" id="cpTo"><label>Subject</label><input readonly value="${esc(subject)}" id="cpSub">
      <div class="addrow"><button class="ghost mini" data-copy="cpTo">Copy address</button><button class="ghost mini" data-copy="cpSub">Copy subject</button></div>
      <div class="btns"><button class="ghost" data-x>Cancel</button><button data-go>Open share sheet</button></div>`);
    s.querySelectorAll('[data-copy]').forEach(b => b.onclick = async () => { try { await navigator.clipboard.writeText($('#' + b.dataset.copy).value); toast('Copied'); } catch { toast('Copy blocked — tap and hold the box instead', true); } });
    s.querySelector('[data-x]').onclick = closeSheet;
    s.querySelector('[data-go]').onclick = () => {
      share(new File([bytes], r.origName, { type: 'application/octet-stream' }), subject, body)
        .then(() => { closeSheet(); toast('Once it’s sent, the PC app marks it on its next email sync'); }, (e) => { if (e.name !== 'AbortError') toast(e.message, true); });
    };
  },
  async compare(id) {
    const r = by('revisions', id); const others = revsOf(r.tuneId).filter(x => x.id !== id);
    if (!others.length) return toast('No other file on this tune', true);
    const v = await form('Compare with', [{ k: 'o', label: 'Other file', type: 'select', options: others.map(o => [o.id, (o.kind === 'stock' ? 'Stock' : 'R' + o.rev) + ' — ' + o.origName]) }], { submit: 'Compare' });
    if (!v) return;
    const o = by('revisions', v.o);
    try { toast('Getting files…'); const [a, b] = await Promise.all([getBlob(o.sha256), getBlob(r.sha256)]); diffSheet(WPSync.diffBytes(a, b), o.kind === 'stock' ? 'Stock' : 'R' + o.rev, r.kind === 'stock' ? 'Stock' : 'R' + r.rev); }
    catch (e) { toast(e.message, true); }
  },
  showDiff(id) { const r = by('revisions', id); diffSheet(r.diff, r.diff.label, r.kind === 'stock' ? 'Stock' : 'R' + r.rev); },
  async newRepair(cid) { const o = await repairSheet(null, cid); if (o && !o.__delete) { D.repairs.push(stamp({ id: rid('j'), code: newCode(), customerId: cid, payments: [], photos: [], createdAt: now(), ...o })); toast('Job added'); changed(); } },
  async editRepair(id) {
    const j = by('repairs', id); const o = await repairSheet(j, j.customerId); if (!o) return;
    if (o.__delete) { if (await confirmSheet(`Delete repair job <b>${esc(j.title)}</b>?`)) { stamp(Object.assign(j, { deleted: true })); changed(); } return; }
    Object.assign(j, o); stamp(j); changed();
  },
  repairStatus(id, el) { const j = by('repairs', id); j.status = el.value; stamp(j); changed(); },
  async addPayment(id) {
    const j = by('repairs', id), t = WPSync.repairTotals(j);
    const v = await form('Record payment', [{ k: 'amount', label: 'Amount $', value: Math.max(0, t.balance).toFixed(2) }, { k: 'method', label: 'Method', type: 'select', options: ['Cash', 'Cash App', 'Zelle', 'Venmo', 'Apple Pay', 'Card', 'Check', 'PayPal', 'Other'] }, { k: 'at', label: 'Date', type: 'date', value: now().slice(0, 10) }, { k: 'note', label: 'Note' }], { submit: 'Add payment' });
    if (!v || !num(v.amount)) return;
    j.payments = [...(j.payments || []), { id: 'pay_' + Date.now().toString(36), amount: num(v.amount), method: v.method, note: v.note, at: new Date(v.at + 'T12:00:00').toISOString() }];
    const bal = WPSync.repairTotals(j).balance;
    if (bal <= 0.004 && j.status !== 'Cancelled') j.status = 'Paid';
    stamp(j); toast(bal <= 0.004 ? 'Paid in full ✓' : `Saved — ${money(bal)} left`); changed();
  },
  async addPhoto(id) {
    const inp = document.getElementById('photo_' + id);
    inp.value = '';
    inp.onchange = async () => {
      const file = inp.files[0]; if (!file) return;
      const bytes = new Uint8Array(await file.arrayBuffer()); const sha = await sha256(bytes);
      const j = by('repairs', id);
      if ((j.photos || []).some(p => p.sha256 === sha)) return toast('Already added', true);
      await idb.put('blobs', sha, bytes);
      j.photos = [...(j.photos || []), { id: rid('p'), name: file.name || `photo_${Date.now()}.jpg`, size: bytes.length, sha256: sha, at: now() }];
      stamp(j); toast('Photo added'); changed();
    };
    inp.click();
  },
  async viewPhoto(id, el) {
    const j = by('repairs', id), p = (j.photos || []).find(x => x.id === el.dataset.pid); if (!p) return;
    const u = thumbURLs.get(p.sha256);
    const c = sheet(`<img src="${u || ''}" style="width:100%;border-radius:10px" alt=""><p class="muted small">${esc(p.name)} · ${fmtDT(p.at)}</p><div class="btns"><button class="danger" data-rmp>Remove</button><button data-x>Close</button></div>`);
    c.querySelector('[data-x]').onclick = closeSheet;
    c.querySelector('[data-rmp]').onclick = () => { j.photos = j.photos.filter(x => x.id !== p.id); stamp(j); closeSheet(); changed(); };
  },
  async shareDoc(id) {
    const j = by('repairs', id), c = by('customers', j.customerId), v = by('vehicles', j.vehicleId);
    const def = ['Quote', 'Scheduled'].includes(j.status) ? 'Quote' : 'Invoice';
    const make = (kind) => WPSync.repairText(j, { customer: c, vehicle: v, kind, signature: cfg.signature || '' });
    const el = sheet(`<h3>Quote / invoice</h3><div class="seg" id="docKind">${['Quote', 'Invoice'].map(k => `<button type="button" data-k="${k}" class="${k === def ? 'on' : ''}">${k}</button>`).join('')}</div>
      <textarea id="docText" rows="14" style="margin-top:10px;font-family:ui-monospace,Menlo,monospace;font-size:13px">${esc(make(def))}</textarea>
      <div class="addrow">${c.phone ? `<a class="btn ghost" id="smsDoc" href="#">Text it</a>` : ''}<button class="ghost" id="copyDoc">Copy</button></div>
      <div class="btns"><button class="ghost" data-x>Close</button><button id="shareDocBtn">Share…</button></div>`);
    let kind = def;
    const sms = () => { const a = el.querySelector('#smsDoc'); if (a) a.href = `sms:${c.phone.replace(/[^\d+]/g, '')}&body=${encodeURIComponent(el.querySelector('#docText').value)}`; };
    sms();
    el.querySelector('#docKind').onclick = (e) => { const b = e.target.closest('[data-k]'); if (!b) return; kind = b.dataset.k; el.querySelectorAll('#docKind button').forEach(x => x.classList.toggle('on', x === b)); el.querySelector('#docText').value = make(kind); sms(); };
    el.querySelector('#docText').oninput = sms;
    el.querySelector('[data-x]').onclick = closeSheet;
    el.querySelector('#copyDoc').onclick = async () => { try { await navigator.clipboard.writeText(el.querySelector('#docText').value); toast('Copied'); } catch { toast('Copy blocked', true); } };
    el.querySelector('#shareDocBtn').onclick = () => {
      const text = el.querySelector('#docText').value;
      const mark = () => { j.sentDocs = [...(j.sentDocs || []), { kind, at: now(), to: 'shared from phone' }]; stamp(j); changed(); };
      if (navigator.share) navigator.share({ title: `${kind} — ${j.title}`, text }).then(() => { closeSheet(); mark(); }, (e) => { if (e.name !== 'AbortError') toast(e.message, true); });
      else { navigator.clipboard.writeText(text).then(() => toast('Copied (sharing not available here)')); }
    };
  },
  toggleMail(id, el) { ui.open.has(id) ? ui.open.delete(id) : ui.open.add(id); el.classList.toggle('open'); },
  async fileQueue(qid) {
    const q = by('queue', qid), e = by('emails', q.emailId), a = e.attachments.find(x => x.id === q.attachmentId);
    let opts = tuneOpts(e.customerId); if (!opts.length) opts = tuneOpts();
    if (!opts.length) return toast('Add the customer and a tune first', true);
    const v = await form(`File ${a.name}`, [{ k: 'tuneId', label: 'Tune', type: 'select', options: opts, value: e.tuneId || opts[0][0] },
      { k: 'kind', label: 'File as', type: 'select', options: [['stock', 'Stock read'], ['rev', 'Next revision']], value: e.direction === 'in' ? 'stock' : 'rev' },
      { k: 'notes', label: 'Notes', type: 'textarea', value: (e.text || '').trim().slice(0, 1500) }], { submit: 'File it' });
    if (!v) return;
    const existing = revsOf(v.tuneId);
    if (!existing.some(r => r.sha256 === a.sha256)) {
      const nums = existing.filter(r => r.kind === 'rev');
      const n = v.kind === 'stock' ? 0 : (nums.length ? Math.max(...nums.map(r => r.rev)) + 1 : 1);
      const r = stamp({ id: rid('r'), tuneId: v.tuneId, kind: v.kind, rev: n, date: e.date, origName: a.name, size: a.size, sha256: a.sha256, notes: v.notes, source: e.direction === 'in' ? 'customer' : 'email', sent: e.direction === 'out' ? [{ at: e.date, to: e.to, messageId: e.messageId }] : [], diff: null });
      D.revisions.push(r); a.revisionId = r.id;
    }
    const t = by('tunes', v.tuneId);
    Object.assign(e, { tuneId: e.tuneId || v.tuneId, customerId: e.customerId || t.customerId }); stamp(e);
    stamp(Object.assign(q, { deleted: true })); toast('Filed'); changed();
  },
  dismissQueue(qid) { stamp(Object.assign(by('queue', qid), { deleted: true })); changed(); },
  saveSettings() { cfg.repo = $('#sRepo').value.trim(); const t = $('#sToken').value.trim(); if (t) cfg.token = t; cfg.signature = $('#sSig').value; for (const [k, idv] of [['laborRate', '#sRate'], ['taxRate', '#sTax'], ['tripFee', '#sTrip']]) { const v = $(idv).value.trim(); if (v === '') delete cfg[k]; else cfg[k] = num(v); } saveCfg(); toast('Saved'); sync(true); },
  syncNow() { sync(false); },
  async copyToken() { try { await navigator.clipboard.writeText(cfg.token || ''); toast('Token copied'); } catch { toast('Copy blocked by the browser', true); } },
  async signOut() { if (await confirmSheet('Remove the token and the copy of your customers from this phone? Nothing is deleted from GitHub or the PC.', 'Disconnect')) { cfg = {}; saveCfg(); D = EMPTY_D(); await persist(); render(); } },
};

// ---------- events ----------
document.addEventListener('click', async (e) => {
  const tab = e.target.closest('#tabs [data-tab]'); if (tab) { ui.tab = tab.dataset.tab; if (ui.tab === 'customers' && tab.classList.contains('on')) ui.cust = null; render(); toTop(); return; }
  if (e.target.closest('#syncBtn')) return sync(false);
  const bz = e.target.closest('[data-biz]'); if (bz) { ui.biz = bz.dataset.biz; ui.status = 'Active'; try { localStorage.setItem('wpc.biz', ui.biz); } catch {} render(); return; }
  for (const [btn, coll, label] of [['delVeh', 'vehicles', 'vehicle'], ['delTune', 'tunes', 'tune'], ['delRev', 'revisions', 'file']]) {
    if (e.target.id === btn) {
      const last = [...D[coll]].filter(x => !x.deleted).find(x => x.id === ui._editing);
      closeSheet();
      if (last && await confirmSheet(`Delete this ${label}?`)) { stamp(Object.assign(last, { deleted: true })); if (coll === 'tunes') for (const r of D.revisions) if (r.tuneId === last.id && !r.deleted) stamp(Object.assign(r, { deleted: true })); changed(); }
      return;
    }
  }
  const el = e.target.closest('[data-a]'); if (!el || el.tagName === 'SELECT') return;
  if (el.tagName === 'A' || el.tagName === 'BUTTON') e.preventDefault();
  if (el.classList.contains('mail') && e.target.closest('.att')) return;
  ui._editing = el.dataset.id;
  const fn = A[el.dataset.a]; if (fn) fn(el.dataset.id, el);
});
document.addEventListener('change', (e) => {
  if (e.target.id === 'statusF') { ui.status = e.target.value; render(); }
  const el = e.target.closest('select[data-a]'); if (el) A[el.dataset.a](el.dataset.id, el);
});
document.addEventListener('input', (e) => { if (e.target.id === 'q') { ui.q = e.target.value; ui._focus = true; render(); } });
document.addEventListener('submit', async (e) => {
  if (e.target.id !== 'setup') return;
  e.preventDefault();
  const repo = e.target.repo.value.trim(), token = e.target.token.value.trim();
  try {
    await new WPSync.GitHub({ token, repo, api: API }).checkRepo();
    cfg = { ...cfg, repo, token }; saveCfg(); render(); await sync(false);
  } catch (err) { toast(err.message, true); }
});
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') sync(true); });
window.addEventListener('online', () => sync(true));
setInterval(() => { if (document.visibilityState === 'visible') sync(true); }, 120000);

(async () => {
  try { const saved = await idb.get('kv', 'db'); if (saved) D = { ...EMPTY_D(), ...saved }; } catch {}
  render();
  if (cfg.token) sync(true);
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
}
