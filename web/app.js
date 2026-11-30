// K2 Studio front-end. No build step, no framework.
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Every /api call is for the printer picked in the header (?printer=<id>); the server ignores it
// where it doesn't apply.
let currentPrinter = localStorage.k2printer || null;
const withPrinter = (path) => (!currentPrinter || !path.startsWith('/api/') || /[?&]printer=/.test(path)
  ? path : `${path}${path.includes('?') ? '&' : '?'}printer=${encodeURIComponent(currentPrinter)}`);
const api = async (path, opts = {}) => {
  const res = await fetch(withPrinter(path), { ...opts, headers: opts.body && !(opts.body instanceof FormData) ? { 'Content-Type': 'application/json', ...(opts.headers || {}) } : opts.headers });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? await res.json() : await res.text();
  if (res.status === 401 && !path.startsWith('/api/auth/')) { showAuth(data?.setup); throw new Error('Please sign in'); }
  if (!res.ok || data?.error) throw new Error(data?.error || `HTTP ${res.status}`);
  return data;
};
const post = (path, body) => api(path, { method: 'POST', body: body instanceof FormData ? body : JSON.stringify(body || {}) });
const dur = (s) => { if (s == null || s < 0) return '—'; const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60); return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`; };
const t = (v) => (v == null || Number.isNaN(v) ? '—' : `${Math.round(v)}°`);
function toast(msg, ms = 3000) { const el = $('#toast'); el.textContent = msg; el.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => (el.hidden = true), ms); }

let info = null;
let state = null;
const states = {};      // printer id -> latest snapshot
let printerList = [];   // from /api/info and live "printers" messages
const curPrinter = () => printerList.find((p) => p.id === currentPrinter) || null;

function setPrinters(list) {
  printerList = list || [];
  if (!printerList.some((p) => p.id === currentPrinter)) {
    currentPrinter = (printerList.find((p) => p.isDefault) || printerList[0])?.id || null;
    if (currentPrinter) localStorage.k2printer = currentPrinter;
  }
  const sel = $('#printerSel');
  sel.innerHTML = printerList.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('') + '<option value="__add">+ Add printer…</option>';
  sel.value = currentPrinter || '__add';
  sel.hidden = false;
  $('#noPrinter').hidden = printerList.length > 0;
  updateCameraCard();
  if (currentPrinter && states[currentPrinter]) { state = states[currentPrinter]; renderState(); }
  if ($('#tab-alerts').classList.contains('active')) renderPrinters();
}

function selectPrinter(id) {
  if (id === currentPrinter) return;
  currentPrinter = id;
  localStorage.k2printer = id;
  if ([...$('#printerSel').options].some((o) => o.value === id)) $('#printerSel').value = id;
  stopCamera();
  updateCameraCard();
  state = states[id] || null;
  if (state) renderState(); else setConn(false, 'connecting…');
  invalidateProfiles();
  const active = document.querySelector('#tabs button.active')?.dataset.tab;
  if (active === 'files' || active === 'slice') loaders[active]?.();
}

// ---- tabs ------------------------------------------------------------------
const loaders = {};
$('#tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tab]');
  if (!b) return;
  document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('active', x === b));
  document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x.id === `tab-${b.dataset.tab}`));
  history.replaceState(null, '', `#${b.dataset.tab}`);
  loaders[b.dataset.tab]?.();
});

// ---- live state ------------------------------------------------------------
function connectLive() {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/live`);
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.type === 'pstate') {
      states[m.id] = m.data;
      if (m.id === currentPrinter) { state = m.data; renderState(); }
    } else if (m.type === 'printers') setPrinters(m.data);
  };
  ws.onclose = () => { setConn(false, 'reconnecting…'); setTimeout(connectLive, 3000); };
}

function setConn(ok, text) { const c = $('#conn'); c.textContent = text; c.className = `pill ${ok ? 'ok' : 'bad'}`; }

const STATUS_TEXT = { printing: 'Printing', paused: 'Paused', complete: 'Finished', standby: 'Idle', cancelled: 'Cancelled', error: 'Error', idle: 'Idle' };

function renderState() {
  const s = state;
  const pname = curPrinter()?.name || s.name || s.hostname || 'Printer';
  if (!s.connected) setConn(false, `${pname} offline`);
  else setConn(true, `${pname} · ${STATUS_TEXT[s.status] || s.status}`);
  const caps = s.capabilities || curPrinter()?.capabilities || {};
  $('#btnLight').hidden = caps.light === false;
  $('#btnReboot').hidden = caps.firmwareRestart === false;

  const busy = s.status === 'printing' || s.status === 'paused';
  $('#status').textContent = STATUS_TEXT[s.status] || s.status;
  $('#file').textContent = s.file ? s.file.replace(/\.gcode$/, '') : 'No job';
  $('#layers').textContent = s.layer != null && s.totalLayers ? `Layer ${s.layer} / ${s.totalLayers}` : '';
  const pct = s.progress ?? 0;
  $('#bar').style.width = `${busy || s.status === 'complete' ? pct : 0}%`;
  $('#pct').textContent = s.progress != null ? `${s.progress}%` : '—';
  $('#elapsed').textContent = dur(s.elapsedSec);
  $('#left').textContent = busy ? dur(s.remainingSec) : '—';
  $('#eta').textContent = busy && s.remainingSec ? new Date(Date.now() + s.remainingSec * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '—';
  const thumb = $('#thumb');
  if (s.job?.thumbnail) { if (thumb.dataset.src !== s.job.thumbnail) { thumb.src = s.job.thumbnail; thumb.dataset.src = s.job.thumbnail; } thumb.hidden = false; } else thumb.hidden = true;
  const err = $('#joberr');
  err.hidden = !s.error;
  if (s.error) err.textContent = `Printer error ${s.error.code}${s.error.message ? `: ${s.error.message}` : ''}`;
  $('#btnPause').disabled = s.status !== 'printing';
  $('#btnResume').disabled = s.status !== 'paused';
  $('#btnCancel').disabled = !busy;
  $('#btnLight').textContent = s.light ? 'Light off' : 'Light on';
  $('#btnReboot').disabled = busy || !s.connected;
  $('#btnReboot').title = busy ? "Can't restart while printing" : "Restart Klipper and the printer's boards";

  $('#tNozzle').textContent = t(s.nozzle.temp); $('#tNozzleT').textContent = s.nozzle.target ? `→ ${s.nozzle.target}°` : 'off';
  $('#tBed').textContent = t(s.bed.temp); $('#tBedT').textContent = s.bed.target ? `→ ${s.bed.target}°` : 'off';
  $('#tChamber').textContent = t(s.chamber.temp); $('#tChamberT').textContent = s.chamber.target ? `→ ${s.chamber.target}°` : 'passive';
  const motion = [
    ['Speed', s.speed.mmPerSec != null ? `${Math.round(s.speed.mmPerSec)} mm/s · ${s.speed.feedPct ?? 100}%` : '—'],
    ['Flow', s.speed.flow != null ? `${s.speed.flow.toFixed(1)} mm³/s · ${s.speed.flowPct ?? 100}%` : '—'],
    ['Part fan', s.fans.model != null ? `${s.fans.model}%` : '—'],
    ...(s.fans.aux != null || s.fans.case != null ? [['Aux / case', `${s.fans.aux ?? '—'}% / ${s.fans.case ?? '—'}%`]] : []),
    ['Filament used', s.usedMaterialMm != null && busy ? `${(s.usedMaterialMm / 1000).toFixed(2)} m${s.job?.filamentMm ? ` of ${(s.job.filamentMm / 1000).toFixed(2)} m` : ''}` : '—'],
    ...(s.ai ? [['AI camera', s.ai.enabled ? (s.ai.pauseOnDetect ? 'watching, pauses on problems' : 'watching') : 'off']] : []),
  ];
  $('#motion').innerHTML = motion.map(([k, v]) => `<span>${esc(k)}</span><span>${esc(v)}</span>`).join('');
  renderSlots();
}

function renderSlots() {
  const s = state;
  const cfs = (s.boxes || []).filter((b) => b.kind === 'cfs');
  $('#cfsInfo').textContent = cfs.map((b) => `${b.name}: ${b.humidity ?? '?'}% RH, ${b.temp ?? '?'}°C`).join(' · ');
  $('#slots').innerHTML = (s.slots || []).map((x) => {
    if (!x.loaded) return `<button class="slot empty" data-key="${esc(x.key)}"><span class="lbl">${esc(x.label)}</span><div class="muted small">empty</div></button>`;
    const pct = x.remainingGrams != null && x.spoolGrams ? Math.min(100, (x.remainingGrams / x.spoolGrams) * 100) : x.percent ?? 0;
    const cls = x.remainingGrams != null && x.remainingGrams < 50 ? 'crit' : pct < 20 ? 'low' : '';
    let job = '';
    if (x.job) job = x.job.enough ? `<div class="job ok small">✓ enough for this job (+${x.job.spareGrams} g)</div>` : `<div class="job no small">✗ short by ${-x.job.spareGrams} g</div>`;
    return `<button class="slot ${x.active ? 'active' : ''}" data-key="${esc(x.key)}">
      ${x.active ? '<span class="tag">in use</span>' : ''}
      <div><span class="sw" style="background:${esc(x.color || '#888')}"></span><span class="lbl">${esc(x.label)}</span> <span class="muted small">${esc(x.type || '')}</span></div>
      <div class="small" title="${esc(x.name || '')}">${esc((x.name || x.vendor || '').replace(/ @.*$/, ''))}</div>
      <div class="gauge"><i class="${cls}" style="width:${pct}%"></i></div>
      <div class="small">${x.remainingGrams != null ? `~${x.remainingGrams} g · ${x.remainingMeters} m` : '—'} <span class="muted">${x.tracked ? '(tracked)' : x.rfid ? `(printer ${x.percent}%)` : '(estimate)'}</span></div>
      ${job}
    </button>`;
  }).join('');
}

$('#slots').addEventListener('click', (e) => {
  const b = e.target.closest('.slot');
  if (!b || !state) return;
  const x = state.slots.find((s) => s.key === b.dataset.key);
  if (!x) return;
  dialog(`<h3>${esc(x.label)} · ${esc(x.name || 'empty')}</h3>
    <p class="muted small">Enter what's on the spool now (weigh it and subtract the empty spool, about 150–250 g for most brands). K2 Studio then counts down while this slot prints.</p>
    <div class="formgrid">
      <label>Remaining (g)<input name="remainingGrams" type="number" step="1" value="${x.tracked ? x.remainingGrams : ''}" placeholder="${x.remainingGrams ?? ''}"></label>
      <label>Full spool (g)<input name="spoolGrams" type="number" step="1" value="${x.spoolGrams}"></label>
      <label>Density (g/cm³)<input name="density" type="number" step="0.01" value="${x.density}"></label>
      <label>Diameter (mm)<input name="diameter" type="number" step="0.01" value="1.75"></label>
    </div>`, [['Cancel'], ['New full spool', 'reset'], ['Save', 'save', true]], async (action, form) => {
    if (!action) return;
    const body = Object.fromEntries(new FormData(form));
    if (action === 'reset') body.reset = true;
    await api(`/api/spools/${encodeURIComponent(x.key)}`, { method: 'PUT', body: JSON.stringify(body) });
    toast('Spool saved');
  });
});

// ---- controls ----------------------------------------------------------------
$('#btnPause').onclick = () => confirmDo('Pause the print?', () => post('/api/print/pause'));
$('#btnResume').onclick = () => post('/api/print/resume').then(() => toast('Resuming')).catch((e) => toast(e.message));
$('#btnCancel').onclick = () => confirmDo('Cancel this print? This cannot be undone.', () => post('/api/print/cancel'), 'Cancel print');
$('#btnLight').onclick = () => post('/api/print/light', { on: !state?.light }).catch((e) => toast(e.message));
$('#btnReboot').onclick = () => confirmDo(
  "Restart the printer's firmware? This restarts Klipper and the printer's boards (about 15 s). It's the usual fix after a printer error. A full reboot needs the power switch.",
  async () => { await post('/api/printer/firmware-restart'); toast('Firmware restarting…', 5000); },
  'Restart firmware');

function confirmDo(text, fn, okLabel = 'Yes') {
  dialog(`<p>${esc(text)}</p>`, [['No'], [okLabel, 'ok', true]], async (a) => { if (a === 'ok') { await fn(); toast('Done'); } });
}

function dialog(html, buttons, onClose) {
  const dlg = $('#dlg');
  $('#dlgBody').innerHTML = html;
  $('#dlgBtns').innerHTML = buttons.map(([label, value = '', primary]) => `<button class="btn ${primary ? 'primary' : ''}" value="${esc(value)}">${esc(label)}</button>`).join('');
  dlg.returnValue = '';
  dlg.onclose = async () => { try { await onClose?.(dlg.returnValue, $('#dlgForm')); } catch (e) { toast(e.message, 5000); } };
  dlg.showModal();
}

// ---- files -------------------------------------------------------------------
let files = [];
loaders.files = async () => {
  try { files = await api('/api/files'); renderFiles(); } catch (e) { $('#fileList').innerHTML = `<div class="banner bad">${esc(e.message)}</div>`; }
};
$('#fileFilter').oninput = () => renderFiles();
function renderFiles() {
  const q = $('#fileFilter').value.toLowerCase();
  $('#fileList').innerHTML = files.filter((f) => f.path.toLowerCase().includes(q)).slice(0, 200).map((f) => `
    <div class="item" data-path="${esc(f.path)}">
      <div class="grow"><div class="name">${esc(f.path.replace(/\.gcode$/, ''))}</div>
      <div class="muted small">${new Date(f.modified * 1000).toLocaleString()} · ${(f.size / 1e6).toFixed(1)} MB</div></div>
      <button class="btn sm" data-act="info">Details</button>
      <button class="btn sm primary" data-act="print">Print</button>
    </div>`).join('') || '<div class="muted">No files.</div>';
}
$('#fileList').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  const p = b.closest('.item').dataset.path;
  if (b.dataset.act === 'print') return confirmDo(`Start printing ${p}?`, () => post('/api/print/start', { filename: p }), 'Print');
  try {
    const m = await api(`/api/files/meta?filename=${encodeURIComponent(p)}`);
    dialog(`<h3>${esc(p)}</h3>${m.thumbnail ? `<img src="${esc(m.thumbnail)}" style="max-width:160px;border-radius:10px">` : ''}
      <div class="kv">
        <span>Slicer</span><span>${esc(m.slicer || '—')} ${esc(m.slicer_version || '')}</span>
        <span>Est. time</span><span>${dur(m.estimated_time)}</span>
        <span>Filament</span><span>${m.filament_total ? `${(m.filament_total / 1000).toFixed(2)} m` : '—'}${m.filament_weight_total ? ` · ${m.filament_weight_total.toFixed(1)} g` : ''}</span>
        <span>Layer height</span><span>${m.layer_height ?? '—'} mm</span>
        <span>Object height</span><span>${m.object_height ?? '—'} mm</span>
        <span>Filament type</span><span>${esc(m.filament_type || '—')} ${esc(m.filament_name || '')}</span>
      </div>`, [['Close'], ['Delete', 'del']], async (a) => {
      if (a === 'del') { await api(`/api/files?filename=${encodeURIComponent(p)}`, { method: 'DELETE' }); toast('Deleted'); loaders.files(); }
    });
  } catch (err) { toast(err.message); }
});
$('#gcodeUpload').onchange = async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const fd = new FormData();
  fd.append('start', 'false');
  fd.append('file', f);
  toast(`Uploading ${f.name}…`, 60000);
  try { await post('/api/upload', fd); toast('Uploaded'); loaders.files(); } catch (err) { toast(err.message, 6000); }
  e.target.value = '';
};

// ---- profiles (shared by Slice + Filaments) -----------------------------------
const profileCache = {};
async function profilesFor(type, machine) {
  const key = `${type}|${machine || ''}`;
  if (!profileCache[key]) profileCache[key] = await api(`/api/profiles/${type}?${machine ? `machine=${encodeURIComponent(machine)}` : 'all=1'}`);
  return profileCache[key];
}
function invalidateProfiles() { for (const k of Object.keys(profileCache)) delete profileCache[k]; }

function fillSelect(sel, list, label, preferred) {
  const prev = sel.value;
  const opt = (p) => `<option value="${esc(p.name)}">${esc(label(p))}</option>`;
  const mine = list.filter((p) => p.from === 'user'), rest = list.filter((p) => p.from !== 'user');
  sel.innerHTML = mine.length
    ? `<optgroup label="Yours">${mine.map(opt).join('')}</optgroup><optgroup label="Creality">${rest.map(opt).join('')}</optgroup>`
    : list.map(opt).join('');
  const want = [prev, ...(preferred || [])].find((v) => v && list.some((p) => p.name === v));
  if (want) sel.value = want;
}

// ---- slice -------------------------------------------------------------------
let modelFile = null;
let allMachines = [];
/** Printer profiles grouped by brand ("Yours" first), filtered by the search box. */
function fillMachines(preferred = []) {
  const sel = $('#selMachine');
  const keep = sel.value;
  const q = ($('#machFilter')?.value || '').toLowerCase();
  const list = allMachines.filter((m) => !q || `${m.name} ${m.brand}`.toLowerCase().includes(q));
  const groups = new Map();
  for (const m of list) {
    const g = m.from === 'user' ? 'Yours' : m.brand || 'Other';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(m);
  }
  const order = [...groups.keys()].sort((a, b) => (a === 'Yours' ? -1 : b === 'Yours' ? 1 : a.localeCompare(b)));
  sel.innerHTML = order.map((g) => `<optgroup label="${esc(g)}">${groups.get(g).map((m) => `<option value="${esc(m.name)}">${esc(m.name)}</option>`).join('')}</optgroup>`).join('');
  const want = [keep, ...preferred].find((v) => v && list.some((m) => m.name === v));
  if (want) sel.value = want;
}
loaders.slice = async () => {
  try {
    allMachines = await profilesFor('machine');
    fillMachines([curPrinter()?.machine, localStorage.k2machine, info?.slicer.defaultMachine]);
    await loadSliceProfiles();
    if (!info?.slicer.available) $('#sliceResult').innerHTML = '<div class="banner bad">OrcaSlicer is not installed on the server.</div>';
  } catch (e) { toast(e.message); }
};
async function loadSliceProfiles() {
  const m = $('#selMachine').value;
  localStorage.k2machine = m;
  $('#ovPlate').value = localStorage.k2plate || info?.slicer.bedType || 'Textured PEI Plate';
  const [procs, fils] = await Promise.all([profilesFor('process', m), profilesFor('filament', m)]);
  // New printer profile: don't carry over an automatic pick from another brand; only your choices.
  if ($('#selProcess').dataset.machine !== m) { $('#selProcess').innerHTML = ''; $('#selFilament').innerHTML = ''; }
  $('#selProcess').dataset.machine = m;
  fillSelect($('#selProcess'), procs, (p) => `${p.from === 'user' ? '★ ' : ''}${p.name.replace(/ @.*?( - |$)/, '$1')}`, [localStorage.k2process, procs.find((p) => /0\.20mm Standard/.test(p.name))?.name, procs.find((p) => /0\.2\d?mm/.test(p.name) && /Standard|Optimal|Normal|Quality/i.test(p.name))?.name, procs.find((p) => /0\.2/.test(p.name))?.name]);
  // Default the filament to what's loaded in the active slot, when we can match it.
  const loaded = state?.slots?.find((s) => s.active)?.name;
  fillSelect($('#selFilament'), fils, (f) => `${f.from === 'user' ? '★ ' : ''}${f.name.replace(/ @.*$/, '')} · ${f.type || ''} ${f.nozzle?.[1] || ''}°`, [localStorage.k2filament, loaded, fils.find((f) => /Hyper PLA/.test(f.name))?.name, fils.find((f) => /^Generic PLA/.test(f.name) && !/@System/.test(f.name))?.name, fils.find((f) => /^Generic PLA/.test(f.name))?.name, fils.find((f) => f.from === 'user')?.name]);
  checkFilament();
}
$('#selMachine').onchange = async () => { await loadSliceProfiles(); if (viewer) viewer.setBed(await bedFor($('#selMachine').value)); };
$('#machFilter').oninput = () => { const before = $('#selMachine').value; fillMachines(); if ($('#selMachine').value !== before) $('#selMachine').onchange(); };
$('#selProcess').onchange = () => (localStorage.k2process = $('#selProcess').value);
$('#selFilament').onchange = () => { localStorage.k2filament = $('#selFilament').value; checkFilament(); };
async function checkFilament() {
  const name = $('#selFilament').value;
  const w = $('#filWarn');
  if (!name) return (w.hidden = true);
  const r = await api(`/api/profile/filament?name=${encodeURIComponent(name)}`).catch(() => null);
  w.hidden = !r?.warnings?.length;
  if (r?.warnings?.length) w.textContent = `⚠ ${r.warnings.join(' ')}`;
}
const drop = $('#drop');
// ---- 3D preview (web/viewer.js, three.js loaded only when needed) ----
let viewer = null, vState = null;
async function bedFor(machine) {
  const r = await api(`/api/profile/machine?name=${encodeURIComponent(machine)}`).catch(() => null);
  const pts = String(r?.preset?.printable_area || '').split(',').map((p) => p.split('x').map(Number)).filter((p) => p.length === 2);
  if (!pts.length) return null;
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  return { x: Math.max(...xs) - Math.min(...xs), y: Math.max(...ys) - Math.min(...ys), z: Number(r.preset.printable_height) || 250 };
}
function renderVState(st) {
  vState = st;
  const pill = $('#vSize');
  if (!st?.size) { pill.textContent = ''; return; }
  const { x, y, z, fits } = st.size, b = st.bed;
  const over = Math.max(x - b.x, y - b.y, z - b.z, 0);
  pill.textContent = `${x.toFixed(1)} × ${y.toFixed(1)} × ${z.toFixed(1)} mm · ${fits ? 'fits' : `too big by ${over.toFixed(1)} mm`}`;
  pill.className = `pill ${fits ? 'ok' : 'bad'}`;
  if (document.activeElement !== $('#vScale')) $('#vScale').value = st.scalePct;
  $('#vRot').value = st.rotZ;
  $('#vRotVal').textContent = `${st.rotZ}°`;
  for (const id of ['#vRot', '#vBest', '#vFlat', '#vFlipX', '#vFlipY']) $(id).disabled = !st.editable;
}
async function showPreview(f) {
  $('#previewCard').hidden = false;
  $('#vMsg').textContent = 'Loading preview…';
  $('#vScale').value = 100;
  try {
    if (!viewer) {
      const { ModelViewer } = await import('./viewer.js');
      viewer = new ModelViewer($('#viewer'), { onChange: renderVState });
    }
    viewer.setBed(await bedFor($('#selMachine').value || info?.slicer.defaultMachine));
    const r = await viewer.load(f);
    let msg = r.editable
      ? 'Drag to orbit, scroll or pinch to zoom. What you see here is what gets sliced.'
      : '3MF projects keep their own layout and settings; only Scale applies.';
    if (vState?.size && !vState.size.fits) msg += " It doesn't fit as is: try Best angle, Lay flat, or Fit to bed.";
    $('#vMsg').textContent = msg;
  } catch (e) {
    vState = null;
    $('#vSize').textContent = '';
    $('#vMsg').textContent = e.message;
    if (viewer) viewer.model = null;
  }
}
$('#vScale').oninput = () => { const v = Number($('#vScale').value); if (viewer && v >= 5 && v <= 500) viewer.setScale(v); };
$('#vRot').oninput = () => viewer?.setRotZ(Number($('#vRot').value));
$('#vFit').onclick = () => viewer?.fitToBed(2);
$('#vBest').onclick = () => viewer?.bestAngle();
$('#vFlipX').onclick = () => viewer?.flip('x');
$('#vFlipY').onclick = () => viewer?.flip('y');
$('#vReset').onclick = () => viewer?.reset();
$('#vFlat').onclick = () => { const on = !viewer?.layFlat; viewer?.setLayFlat(on); $('#vFlat').classList.toggle('active', on); };
document.addEventListener('pointerup', () => setTimeout(() => $('#vFlat').classList.toggle('active', !!viewer?.layFlat), 0));

const setModel = (f) => {
  modelFile = f;
  $('#modelName').textContent = f ? `${f.name} (${(f.size / 1e6).toFixed(1)} MB)` : 'Drop a model here';
  if (f) showPreview(f);
};
$('#model').onchange = (e) => setModel(e.target.files[0]);
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); setModel(e.dataTransfer.files[0]); });

$('#btnSlice').onclick = async () => {
  if (!modelFile) return toast('Choose a model first');
  const fd = new FormData();
  fd.append('machine', $('#selMachine').value);
  fd.append('process', $('#selProcess').value);
  fd.append('filaments', JSON.stringify([$('#selFilament').value]));
  if ($('#ovInfill').value) fd.append('infill', $('#ovInfill').value);
  if ($('#ovSupports').value) fd.append('supports', $('#ovSupports').value);
  if ($('#ovBrim').value) fd.append('brim', $('#ovBrim').value);
  fd.append('bedType', $('#ovPlate').value);
  localStorage.k2plate = $('#ovPlate').value;
  if (vState?.size && !vState.size.fits && !confirm("The preview says the model doesn't fit the bed. Slice anyway?")) return;
  // Editable preview (STL/OBJ) with changes: send the model exactly as shown.
  let file = modelFile;
  if (viewer?.model && vState?.editable && vState.changed) {
    file = viewer.exportSTL(modelFile.name);
    fd.append('orient', 'false');
  } else {
    const pct = Number($('#vScale').value);
    if (pct && pct !== 100) fd.append('scale', String(pct));
    fd.append('orient', String($('#ovOrient').checked));
  }
  fd.append('file', file); // file last so the fields arrive first
  $('#btnSlice').disabled = true;
  $('#sliceResult').innerHTML = 'Uploading…';
  try {
    let job = await post('/api/slice', fd);
    while (job.status === 'queued' || job.status === 'slicing') {
      $('#sliceResult').innerHTML = `${job.status === 'queued' ? 'Waiting…' : 'Slicing…'} <span class="muted">${Math.round((Date.now() - job.createdAt) / 1000)} s</span>`;
      await new Promise((r) => setTimeout(r, 1000));
      job = await api(`/api/slice/${job.id}`);
    }
    renderSliceResult(job);
  } catch (e) {
    $('#sliceResult').innerHTML = `<div class="banner bad">${esc(e.message)}</div>`;
  } finally { $('#btnSlice').disabled = false; }
};

function renderSliceResult(job) {
  if (job.status !== 'done') {
    $('#sliceResult').innerHTML = `<div class="banner bad">Slicing failed: ${esc(job.error)}</div><details><summary>Log</summary><pre>${esc(job.logTail)}</pre></details>`;
    return;
  }
  const st = job.stats || {};
  const active = state?.slots?.find((s) => s.active);
  let fit = '';
  if (active?.remainingGrams != null && st.filamentGrams) {
    fit = active.remainingGrams >= st.filamentGrams
      ? `<div class="banner ok">${esc(active.label)} has ~${active.remainingGrams} g, and this needs ${st.filamentGrams.toFixed(1)} g.</div>`
      : `<div class="banner bad">${esc(active.label)} has only ~${active.remainingGrams} g, but this needs ${st.filamentGrams.toFixed(1)} g.</div>`;
  }
  const busy = state && (state.status === 'printing' || state.status === 'paused');
  $('#sliceResult').innerHTML = `
    <div class="name">${esc(job.gcodeName)}</div>
    <div class="kv" style="margin:10px 0">
      <span>Print time</span><span>${esc(st.estimatedTime || dur(st.estimatedSec))}</span>
      <span>Filament</span><span>${st.filamentGrams ? `${st.filamentGrams.toFixed(1)} g` : '—'} · ${st.filamentMm ? `${(st.filamentMm / 1000).toFixed(2)} m` : '—'}</span>
      <span>Cost</span><span>${st.filamentCost != null ? st.filamentCost.toFixed(2) : '—'}</span>
      <span>Layers</span><span>${st.layers ?? '—'}</span>
      <span>Sliced in</span><span>${((job.finishedAt - job.startedAt) / 1000).toFixed(1)} s</span>
    </div>
    ${fit}
    ${job.adjustments?.length ? `<details><summary>${job.adjustments.length} automatic adjustment(s)</summary><ul class="small">${job.adjustments.map((a) => `<li>${esc(a)}</li>`).join('')}</ul></details>` : ''}
    <div class="row wrap">
      <a class="btn" href="/api/slice/${job.id}/gcode">Download</a>
      <button class="btn" id="btnSend">Send to printer</button>
      <button class="btn primary" id="btnSendPrint" ${busy ? 'disabled title="printer is busy"' : ''}>Send &amp; print</button>
    </div>`;
  const send = (start) => post(`/api/slice/${job.id}/send`, { start }).then((r) => toast(r.started ? 'Printing!' : 'Sent to printer')).catch((e) => toast(e.message, 6000));
  $('#btnSend').onclick = () => send(false);
  $('#btnSendPrint').onclick = () => confirmDo(`Upload ${job.gcodeName} and start printing? Make sure the bed is clear.`, () => send(true), 'Print');
}

// ---- profile library (filaments / processes / printers) ---------------------------
let libType = 'filament';
loaders.filaments = () => renderLibrary();
$('#filFilter').oninput = () => renderLibrary();
$('#filAll').onchange = () => renderLibrary();
$('#filMine').onchange = () => renderLibrary();
$('#libType').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-type]');
  if (!b) return;
  libType = b.dataset.type;
  document.querySelectorAll('#libType button').forEach((x) => x.classList.toggle('active', x === b));
  $('#btnNewFil').hidden = libType !== 'filament';
  $('#filFilter').placeholder = { filament: 'Search PLA, Hyper, TPU…', process: 'Search 0.20mm, Strength…', machine: 'Search K2, Ender…' }[libType];
  renderLibrary();
});
const renderFilaments = () => renderLibrary();
async function renderLibrary() {
  const machine = $('#filAll').checked || libType === 'machine' ? null : localStorage.k2machine || info?.slicer.defaultMachine;
  const list = await profilesFor(libType, machine).catch((e) => (toast(e.message), []));
  const q = $('#filFilter').value.toLowerCase();
  const shown = list.filter((f) => (!q || `${f.name} ${f.type || ''} ${f.vendor || ''}`.toLowerCase().includes(q)) && (!$('#filMine').checked || f.from === 'user'));
  const line = (f) => {
    if (libType === 'filament') return `${esc(f.type || '')} · nozzle ${f.nozzle?.[0] || '?'}/${f.nozzle?.[1] || '?'}° · bed ${f.bed || '?'}° · ${f.maxVolSpeed ? `${f.maxVolSpeed} mm³/s` : ''} ${f.density ? `· ${f.density} g/cm³` : ''}`;
    if (libType === 'process') return f.layerHeight ? `layer ${f.layerHeight} mm` : '';
    return f.nozzle ? `nozzle ${esc(f.nozzle)} mm` : '';
  };
  const mineCount = shown.filter((f) => f.from === 'user').length;
  const header = (f, i) => {
    if (i === 0 && mineCount) return `<div class="group">Yours (${mineCount})</div>`;
    if (i === mineCount && mineCount && f.from !== 'user') return `<div class="group">Creality (${shown.length - mineCount})</div>`;
    return '';
  };
  $('#filList').innerHTML = shown.slice(0, 300).map((f, i) => `${header(f, i)}
    <div class="item" data-name="${esc(f.name)}">
      ${libType === 'filament' ? `<span class="sw" style="background:${esc(f.color || '#888')}"></span>` : ''}
      <div class="grow"><div class="name">${esc(f.name)}<span class="badge ${f.from === 'user' ? 'user' : ''}">${f.from === 'user' ? (f.source === 'k2studio' ? 'yours' : 'yours · Creality') : esc(f.vendor || 'system')}</span></div>
      <div class="muted small">${line(f)}</div></div>
      <button class="btn sm">Open</button>
    </div>`).join('') + (shown.length > 300 ? `<div class="muted small">${shown.length - 300} more, refine the search.</div>` : '') || '<div class="muted">No matches.</div>';
}
$('#filList').addEventListener('click', (e) => { const it = e.target.closest('.item'); if (it) (libType === 'filament' ? openFilament : openPreset)(it.dataset.name); });
$('#btnNewFil').onclick = async () => {
  const base = $('#selFilament').value || (await profilesFor('filament', localStorage.k2machine || info?.slicer.defaultMachine))[0]?.name;
  openFilament(base, true);
};
const exportUrl = (type, name, mode) => `/api/export/preset?type=${type}&name=${encodeURIComponent(name)}&mode=${mode}`;
const EXPORT_BTNS = [['Export', 'exp-flat'], ['Export (keep inheritance)', 'exp-own']];
function handleExport(a, type, name) {
  if (a === 'exp-flat' || a === 'exp-own') { location.href = exportUrl(type, name, a === 'exp-own' ? 'own' : 'flat'); return true; }
  return false;
}

const KEY_FIELDS = {
  process: [['layer_height', 'Layer height'], ['initial_layer_print_height', 'First layer'], ['wall_loops', 'Walls'], ['top_shell_layers', 'Top layers'], ['bottom_shell_layers', 'Bottom layers'], ['sparse_infill_density', 'Infill'], ['sparse_infill_pattern', 'Infill pattern'], ['enable_support', 'Supports'], ['support_type', 'Support type'], ['brim_type', 'Brim'], ['outer_wall_speed', 'Outer wall mm/s'], ['inner_wall_speed', 'Inner wall mm/s'], ['default_acceleration', 'Acceleration'], ['seam_position', 'Seam']],
  machine: [['printer_model', 'Model'], ['nozzle_diameter', 'Nozzle'], ['printable_area', 'Bed'], ['printable_height', 'Height'], ['gcode_flavor', 'Firmware'], ['machine_max_speed_x', 'Max X speed'], ['machine_max_acceleration_x', 'Max X accel'], ['retraction_length', 'Retraction'], ['z_hop', 'Z hop']],
};
async function openPreset(name) {
  let r;
  try { r = await api(`/api/profile/${libType}?name=${encodeURIComponent(name)}`); } catch (e) { return toast(e.message); }
  const type = libType, p = r.preset;
  const show = (v) => (Array.isArray(v) ? v.join(', ') : v ?? '—');
  dialog(`<h3>${type === 'machine' ? 'Printer' : 'Process'}: ${esc(p.name)}</h3>
    <div class="muted small">Inherits: ${esc((p.__chain || []).slice(1).join(' → ') || 'nothing')} · ${r.source === 'k2studio' ? 'yours (K2 Studio)' : r.from === 'user' ? 'yours (Creality Print)' : 'Creality system preset'}</div>
    <div class="kv" style="margin:12px 0">${(KEY_FIELDS[type] || []).filter(([k]) => k in p).map(([k, l]) => `<span>${esc(l)}</span><span>${esc(show(p[k]))}</span>`).join('')}</div>
    <details><summary>All ${Object.keys(p).length} settings</summary><pre>${esc(JSON.stringify(p, null, 1))}</pre></details>`,
  [['Close'], ...(r.source === 'k2studio' ? [['Delete', 'del']] : []), ...EXPORT_BTNS],
  async (a) => {
    if (handleExport(a, type, p.name)) return;
    if (a === 'del') { await api(`/api/profile/${type}?name=${encodeURIComponent(p.name)}`, { method: 'DELETE' }); invalidateProfiles(); renderLibrary(); toast('Deleted'); }
  });
}

const EDIT_FIELDS = [
  ['filament_type', 'Type'], ['filament_vendor', 'Vendor'],
  ['nozzle_temperature_initial_layer', 'Nozzle 1st layer °C'], ['nozzle_temperature', 'Nozzle °C'],
  ['hot_plate_temp_initial_layer', 'Bed 1st layer °C'], ['hot_plate_temp', 'Bed °C'],
  ['filament_flow_ratio', 'Flow ratio'], ['pressure_advance', 'Pressure advance'],
  ['filament_max_volumetric_speed', 'Max volumetric mm³/s'], ['filament_retraction_length', 'Retraction mm'],
  ['fan_min_speed', 'Fan min %'], ['fan_max_speed', 'Fan max %'],
  ['filament_density', 'Density g/cm³'], ['filament_cost', 'Cost / kg'],
  ['default_filament_colour', 'Colour'], ['chamber_temperature', 'Chamber °C'],
];
async function openFilament(name, asNew = false) {
  let r;
  try { r = await api(`/api/profile/filament?name=${encodeURIComponent(name)}`); } catch (e) { return toast(e.message); }
  const p = r.preset;
  const v = (k) => (Array.isArray(p[k]) ? p[k][0] : p[k]) ?? '';
  const editable = asNew || r.source === 'k2studio';
  const newName = asNew ? `${String(name).replace(/ @.*$/, '')} (mine) @${localStorage.k2machine || info?.slicer.defaultMachine}` : p.name;
  dialog(`<h3>${asNew ? 'New filament based on' : 'Filament'}: ${esc(p.name)}</h3>
    ${r.warnings.length ? `<div class="banner warn">⚠ ${esc(r.warnings.join(' '))}</div>` : ''}
    <div class="muted small">Inherits: ${esc((p.__chain || []).slice(1).join(' → ') || 'nothing')}</div>
    ${editable ? `<label>Name<input name="__name" value="${esc(newName)}"></label>` : `<p class="muted small">${r.source === 'creality' ? 'From Creality Print (read-only here). Use "Copy &amp; edit" to make your own version.' : ''}</p>`}
    <div class="formgrid">${EDIT_FIELDS.map(([k, label]) => `<label>${esc(label)}<input name="${k}" value="${esc(v(k))}" ${editable ? '' : 'readonly'}></label>`).join('')}</div>
    <details><summary>All ${Object.keys(p).length} settings</summary><pre>${esc(JSON.stringify(p, null, 1))}</pre></details>`,
  editable
    ? [['Cancel'], ...(r.source === 'k2studio' && !asNew ? [['Delete', 'del'], ...EXPORT_BTNS] : []), ['Save', 'save', true]]
    : [['Close'], ...EXPORT_BTNS, ['Copy & edit', 'copy', true]],
  async (a, form) => {
    if (handleExport(a, 'filament', p.name)) return;
    if (a === 'copy') return setTimeout(() => openFilament(p.name, true), 50);
    if (a === 'del') { await api(`/api/profile/filament?name=${encodeURIComponent(p.name)}`, { method: 'DELETE' }); invalidateProfiles(); renderFilaments(); return toast('Deleted'); }
    if (a !== 'save') return;
    const fd = Object.fromEntries(new FormData(form));
    const preset = { name: fd.__name.trim(), inherits: asNew ? p.name : r.own.inherits, filament_settings_id: [fd.__name.trim()] };
    if (!asNew) Object.assign(preset, r.own);
    for (const [k] of EDIT_FIELDS) {
      if (fd[k] === undefined || String(fd[k]) === String(v(k)) && asNew) continue;
      preset[k] = Array.isArray(p[k]) ? [fd[k]] : fd[k];
    }
    preset.name = fd.__name.trim();
    preset.filament_settings_id = [preset.name];
    await post('/api/profile/filament', preset);
    invalidateProfiles();
    toast('Saved filament');
    renderFilaments();
  });
}

// ---- import / backup --------------------------------------------------------------
document.querySelectorAll('.importFile').forEach((inp) => inp.addEventListener('change', async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  const fd = new FormData();
  fd.append('overwrite', String($('#impOverwrite').checked));
  fd.append('restoreSettings', String($('#impSettings').checked));
  fd.append('file', f);
  toast(`Importing ${f.name}…`, 60000);
  try {
    const r = await post('/api/import', fd);
    invalidateProfiles();
    const html = `<div class="banner ${r.imported.length ? 'ok' : 'warn'}"><b>${esc(f.name)}</b>: ${r.imported.length} imported${r.skipped.length ? `, ${r.skipped.length} skipped` : ''}.</div>
      ${r.imported.length ? `<ul class="small">${r.imported.slice(0, 50).map((i) => `<li>${esc(i.type)}: ${esc(i.name)}${i.renamed ? ` <span class="muted">(renamed from ${esc(i.renamed)}, name was taken)</span>` : ''}</li>`).join('')}${r.imported.length > 50 ? `<li>…and ${r.imported.length - 50} more</li>` : ''}</ul>` : ''}
      ${r.skipped.length ? `<details><summary>Skipped</summary><ul class="small">${r.skipped.map((x) => `<li>${esc(x.file)}: ${esc(x.reason)}</li>`).join('')}</ul></details>` : ''}
      ${r.notes.map((n) => `<div class="banner warn small">${esc(n)}</div>`).join('')}`;
    toast(`${r.imported.length} imported`);
    if ($('#tab-alerts').classList.contains('active')) $('#importReport').innerHTML = html;
    else dialog(html, [['OK', '', true]]);
    renderLibrary();
  } catch (err) { toast(err.message, 6000); }
}));
$('#btnBackup').onclick = () => { location.href = `/api/export/backup${$('#bkSecrets').checked ? '?secrets=1' : ''}`; };
$('#btnPrinterCfg').addEventListener('click', (e) => { e.preventDefault(); toast('Collecting printer config…', 4000); location.href = withPrinter('/api/export/printer-config'); });

// ---- printers (Settings) -------------------------------------------------------
const BED_TYPES = ['Textured PEI Plate', 'Cool Plate', 'Engineering Plate', 'High Temp Plate', 'Epoxy Resin Plate', 'Smooth PEI Plate'];
function renderPrinters() {
  const drivers = info?.drivers || [];
  $('#printerList').innerHTML = printerList.map((p) => {
    const s = states[p.id];
    const d = drivers.find((x) => x.type === p.type);
    const status = !s ? 'connecting…' : s.connected ? (STATUS_TEXT[s.status] || s.status) : 'offline';
    return `<div class="item" data-id="${esc(p.id)}">
      <span class="sw" style="background:${s?.connected ? 'var(--accent)' : 'var(--bad)'}"></span>
      <div class="grow"><div class="name">${esc(p.name)}${p.isDefault ? '<span class="badge user">default</span>' : ''}</div>
      <div class="muted small">${esc(d?.label || p.type)} · ${esc(p.host || '')} · ${esc(status)} · slices as ${esc(p.machine || '(not set)')}</div></div>
      <button class="btn sm" data-act="edit">Edit</button>
    </div>`;
  }).join('') || '<div class="muted">No printers yet. Add your first one.</div>';
}
$('#printerList').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-act]');
  if (b) editPrinter(printerList.find((p) => p.id === b.closest('.item').dataset.id));
});
$('#btnAddPrinter').onclick = () => editPrinter(null);

async function editPrinter(p) {
  const drivers = info?.drivers || [];
  if (!allMachines.length) allMachines = await profilesFor('machine').catch(() => []);
  const cur = p || { type: drivers[0]?.type, camera: { mode: 'auto' }, bedType: 'Textured PEI Plate' };
  const fieldHtml = (type) => {
    const d = drivers.find((x) => x.type === type);
    if (!d) return '';
    return `<p class="muted small">${esc(d.examples || '')}${d.tested ? '' : ' <b>Not tested with a real printer yet.</b>'}</p>` +
      d.fields.map((f) => `<label>${esc(f.label)}<input name="${esc(f.key)}" ${f.type === 'number' ? 'type="number"' : ''} placeholder="${esc(f.placeholder || (f.secret && cur[f.key] ? '(unchanged)' : ''))}" value="${esc(f.secret ? (cur[f.key] ? '(set)' : '') : cur[f.key] ?? '')}" ${f.required ? 'required' : ''}></label>`).join('');
  };
  dialog(`<h3>${p ? `Edit ${esc(p.name)}` : 'Add a printer'}</h3>
    <label>Name<input name="name" value="${esc(cur.name || '')}" placeholder="e.g. Voron 2.4"></label>
    <label>Printer type<select name="type" id="pType">${drivers.map((d) => `<option value="${esc(d.type)}" ${d.type === cur.type ? 'selected' : ''}>${esc(d.label)}${d.tested ? '' : ' (untested)'}</option>`).join('')}</select></label>
    <div id="pFields">${fieldHtml(cur.type)}</div>
    <label>Slicer printer profile<input name="machine" list="machineNames" value="${esc(cur.machine || '')}" placeholder="Start typing, e.g. Voron 2.4 350 0.4"></label>
    <datalist id="machineNames">${allMachines.map((m) => `<option value="${esc(m.name)}">${esc(m.brand || '')}</option>`).join('')}</datalist>
    <div class="formgrid">
      <label>Bed plate<select name="bedType">${BED_TYPES.map((b) => `<option ${b === cur.bedType ? 'selected' : ''}>${b}</option>`).join('')}</select></label>
      <label>Camera<select name="cameraMode" id="pCamMode">${[['auto', 'Automatic'], ['url', 'Custom URL'], ['none', 'None']].map(([v, l]) => `<option value="${v}" ${v === (cur.camera?.mode || 'auto') ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
    </div>
    <label id="pCamUrlRow" ${cur.camera?.mode === 'url' ? '' : 'hidden'}>Camera URL (MJPEG http://…, rtsp://…, or any go2rtc source)<input name="cameraUrl" value="${esc(cur.camera?.url || '')}"></label>
    ${p ? `<label class="check"><input type="checkbox" name="isDefault" ${p.isDefault ? 'checked disabled' : ''}> Default printer (opens first, used by the old app and the remote API)</label>` : ''}
    <div class="row"><button type="button" class="btn" id="pTest">Test connection</button><span id="pTestResult" class="small"></span></div>`,
  p ? [['Cancel'], ['Delete', 'del'], ['Save', 'save', true]] : [['Cancel'], ['Add printer', 'save', true]],
  async (a, form) => {
    if (a === 'del') {
      if (!confirm(`Remove ${p.name} from K2 Studio? (Nothing on the printer changes.)`)) return;
      await api(`/api/printers/${encodeURIComponent(p.id)}`, { method: 'DELETE' });
      toast('Printer removed');
      return;
    }
    if (a !== 'save') return;
    const body = collect(form);
    const saved = p
      ? await api(`/api/printers/${encodeURIComponent(p.id)}`, { method: 'PUT', body: JSON.stringify(body) })
      : await post('/api/printers', body);
    toast(p ? 'Saved' : `Added ${saved.name}`);
    if (!p) selectPrinter(saved.id);
  });
  const collect = (form) => {
    const fd = Object.fromEntries(new FormData(form));
    const out = { ...fd, camera: { mode: fd.cameraMode, url: fd.cameraUrl || undefined } };
    delete out.cameraMode; delete out.cameraUrl;
    out.isDefault = form.isDefault?.checked || undefined;
    if (p) out.id = p.id;
    return out;
  };
  $('#pType').onchange = () => { $('#pFields').innerHTML = fieldHtml($('#pType').value); };
  $('#pCamMode').onchange = () => { $('#pCamUrlRow').hidden = $('#pCamMode').value !== 'url'; };
  $('#pTest').onclick = async () => {
    $('#pTestResult').textContent = 'Testing…';
    try {
      const r = await post('/api/printers/test', collect($('#dlgForm')));
      $('#pTestResult').innerHTML = `<span style="color:var(${r.ok ? '--accent' : '--bad'})">${r.ok ? '✓' : '✗'} ${esc(r.detail)}</span>`;
    } catch (e) { $('#pTestResult').textContent = e.message; }
  };
}

// ---- alerts ------------------------------------------------------------------
loaders.alerts = async () => {
  renderPrinters();
  const list = await api('/api/alerts').catch(() => []);
  const a = info?.alerts;
  $('#alertCfg').textContent = a?.configured
    ? `Sending to Home Assistant: finished, errors/pauses, ${a.milestones.join('/')}% milestones, not-enough-filament, and spool below ${a.lowFilamentGrams} g.`
    : 'No webhook configured (set alerts.webhookUrl in data/config.json). Alerts are only logged here.';
  $('#alertList').innerHTML = list.map((x) => `<div class="item"><div class="grow"><div class="name">${esc(x.title)}</div><div class="small">${esc(x.message)}</div></div><div class="muted small">${new Date(x.at).toLocaleString()}${x.delivered ? '' : ' · not delivered'}</div></div>`).join('') || '<div class="muted">No alerts yet.</div>';
};
$('#btnTestAlert').onclick = () => post('/api/alerts/test').then((r) => { toast(r.delivered ? 'Test sent' : 'Logged, but not delivered'); loaders.alerts(); }).catch((e) => toast(e.message));

// ---- camera: go2rtc relay on the server, MSE over WebSocket in the browser ----------
// (The K2's own WebRTC ignores current Chrome's DTLS handshake, so the server relays it.)
let cam = null;
const CODECS = ['avc1.640029', 'avc1.64002A', 'avc1.640033', 'avc1.42E01E', 'hvc1.1.6.L153.B0', 'mp4a.40.2', 'opus'];
function updateCameraCard() {
  const p = curPrinter();
  const kind = p?.camera?.kind;
  $('#camCard').hidden = !kind;
  $('#cam').hidden = kind === 'mjpeg';
  $('#camImg').hidden = kind !== 'mjpeg';
}
function startCamera() {
  stopCamera();
  if (curPrinter()?.camera?.kind === 'mjpeg') { // Klipper/OctoPrint webcams: plain MJPEG image stream
    const img = $('#camImg');
    $('#camMsg').textContent = 'Connecting…';
    $('#camBtn').textContent = 'Stop camera';
    img.onload = () => ($('#camMsg').textContent = '');
    img.onerror = () => ($('#camMsg').textContent = 'Camera not reachable.');
    img.src = withPrinter('/api/camera/mjpeg') + `&t=${Date.now()}`;
    cam = { close() { img.removeAttribute('src'); } };
    return;
  }
  const video = $('#cam');
  const MS = window.ManagedMediaSource || window.MediaSource;
  $('#camMsg').textContent = 'Connecting to the printer camera (takes 5–10 s)…';
  $('#camBtn').textContent = 'Stop camera';
  if (!MS) { // No MediaSource (older iPhones): plain fragmented MP4.
    video.src = withPrinter('/api/camera/stream.mp4');
    video.play().catch(() => {});
    cam = { close() { video.removeAttribute('src'); video.load(); } };
    video.onplaying = () => ($('#camMsg').textContent = '');
    return;
  }
  const ms = new MS();
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${withPrinter('/api/camera/ws')}`);
  ws.binaryType = 'arraybuffer';
  let sb = null;
  const queue = [];
  const pump = () => {
    if (!sb || sb.updating) return;
    try {
      const b = sb.buffered;
      if (b.length) {
        const end = b.end(b.length - 1);
        if (end - video.currentTime > 3) video.currentTime = end - 0.5; // stay near live
        if (!queue.length && end - b.start(0) > 20) { sb.remove(b.start(0), end - 10); return; } // keep ~10 s
      }
      if (queue.length) sb.appendBuffer(queue.shift());
    } catch (e) { $('#camMsg').textContent = `Camera: ${e.message}`; }
  };
  ms.addEventListener('sourceopen', () => {
    const supported = CODECS.filter((c) => MS.isTypeSupported(`video/mp4; codecs="${c}"`));
    const send = () => ws.send(JSON.stringify({ type: 'mse', value: supported.join(',') }));
    if (ws.readyState === 1) send(); else ws.onopen = send;
  }, { once: true });
  ws.onmessage = (e) => {
    if (typeof e.data === 'string') {
      const m = JSON.parse(e.data);
      if (m.type === 'mse') {
        sb = ms.addSourceBuffer(m.value);
        sb.mode = 'segments';
        sb.addEventListener('updateend', pump);
      } else if (m.type === 'error') $('#camMsg').textContent = `Camera: ${m.value}`;
      return;
    }
    queue.push(e.data);
    pump();
    if ($('#camMsg').textContent) $('#camMsg').textContent = '';
  };
  ws.onclose = () => { if (cam?.ws === ws) $('#camMsg').textContent = 'Camera stream ended.'; };
  video.disableRemotePlayback = true;
  video.srcObject = null;
  video.src = URL.createObjectURL(ms);
  video.play().catch(() => {});
  cam = { ws, close() { ws.close(); URL.revokeObjectURL(video.src); video.removeAttribute('src'); video.load(); } };
}
function stopCamera() {
  const c = cam;
  cam = null;
  c?.close();
  $('#camBtn').textContent = 'Start camera';
  $('#camMsg').textContent = '';
}
$('#camBtn').onclick = () => (cam ? stopCamera() : startCamera());
document.addEventListener('visibilitychange', () => { if (document.hidden && cam) stopCamera(); });

// ---- sign in -------------------------------------------------------------------
let authMode = 'login';
function showAuth(setup) {
  authMode = setup ? 'setup' : 'login';
  $('#authScreen').hidden = false;
  $('#authTitle').textContent = setup ? 'Create your account' : 'Sign in';
  $('#authHint').textContent = setup
    ? 'First run: choose the username and password that will protect K2 Studio (printers, camera, controls). At least 8 characters.'
    : '';
  $('#authConfirmRow').hidden = !setup;
  $('#authRememberRow').hidden = setup;
  $('#authBtn').textContent = setup ? 'Create account' : 'Sign in';
  $('#authForm').password.autocomplete = setup ? 'new-password' : 'current-password';
  $('#authErr').hidden = true;
  setTimeout(() => $('#authForm').username.focus(), 50);
}
$('#authForm').onsubmit = async (e) => {
  e.preventDefault();
  const f = $('#authForm');
  const err = (m) => { $('#authErr').textContent = m; $('#authErr').hidden = false; };
  if (authMode === 'setup' && f.password.value !== f.confirm.value) return err("The passwords don't match.");
  $('#authBtn').disabled = true;
  try {
    const body = { username: f.username.value.trim(), password: f.password.value, remember: f.remember.checked };
    const r = await fetch(authMode === 'setup' ? '/api/auth/setup' : '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return err(j.error || `HTTP ${r.status}`);
    location.reload();
  } catch (x) { err(x.message); } finally { $('#authBtn').disabled = false; }
};

// ---- account (Settings) ---------------------------------------------------------
$('#btnLogout').onclick = async () => { await fetch('/api/auth/logout', { method: 'POST' }); location.reload(); };
$('#btnChangePw').onclick = () => dialog(`<h3>Change password</h3>
    <label>Current password<input name="current" type="password" autocomplete="current-password" required></label>
    <label>New password (8+ characters)<input name="next" type="password" autocomplete="new-password" required></label>
    <label>Repeat new password<input name="next2" type="password" autocomplete="new-password" required></label>
    <p class="muted small">Other devices (including the Android app) will need to sign in again.</p>`,
  [['Cancel'], ['Change', 'ok', true]],
  async (a, form) => {
    if (a !== 'ok') return;
    const fd = Object.fromEntries(new FormData(form));
    if (fd.next !== fd.next2) throw new Error("The new passwords don't match");
    await post('/api/auth/password', { current: fd.current, next: fd.next });
    toast('Password changed');
  });
$('#btnSessions').onclick = async () => {
  const list = await api('/api/auth/sessions');
  dialog(`<h3>Signed-in devices</h3><div class="list">${list.map((s) => `<div class="item"><div class="grow">
      <div class="name">${esc(s.client === 'android' ? 'Android app' : 'Browser')}${s.current ? '<span class="badge user">this one</span>' : ''}</div>
      <div class="muted small">${esc(s.ip || '')} · last used ${new Date(s.lastSeen).toLocaleString()} · ${esc((s.agent || '').slice(0, 60))}</div></div></div>`).join('')}</div>`,
  [['Close'], ['Sign out all others', 'all']],
  async (a) => { if (a === 'all') { await post('/api/auth/logout-all'); toast('Other devices signed out'); } });
};

// ---- boot ----------------------------------------------------------------------
(async () => {
  // A K2 Studio server older than the login feature answers 404 here: carry on without sign-in.
  const st = await fetch('/api/auth/status').then((r) => (r.status === 404 ? { loggedIn: true, user: '(no login on this server)' } : r.json())).catch(() => ({ loggedIn: false }));
  if (!st.loggedIn) { showAuth(st.setup); return; }
  $('#acctUser').textContent = `Signed in as ${st.user}`;
  info = await api('/api/info').catch(() => null);
  setPrinters(info?.printers || []);
  $('#printerSel').onchange = () => {
    const v = $('#printerSel').value;
    if (v === '__add') { $('#printerSel').value = currentPrinter || ''; document.querySelector('#tabs button[data-tab="alerts"]').click(); editPrinter(null); return; }
    selectPrinter(v);
  };
  if (info?.android) {
    $('#androidCard').hidden = false;
    $('#androidInfo').textContent = `${info.android.version || 'k2studio.apk'} · ${(info.android.sizeBytes / 1e6).toFixed(1)} MB · built ${new Date(info.android.updatedAt).toLocaleString()}`;
  }
  connectLive();
  const tab = location.hash.slice(1);
  if (tab) document.querySelector(`#tabs button[data-tab="${CSS.escape(tab)}"]`)?.click();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
