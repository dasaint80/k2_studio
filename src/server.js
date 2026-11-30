import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyMultipart from '@fastify/multipart';
import fastifyWebsocket from '@fastify/websocket';
import { ROOT, DATA, loadConfig } from './config.js';
import { PrinterManager } from './printers.js';
import { driverInfo } from './drivers/index.js';
import { ProfileLibrary, lint } from './profiles.js';
import { SpoolTracker } from './spools.js';
import { Alerts } from './alerts.js';
import { Slicer, JOBS_DIR } from './slicer.js';
import { Transfer } from './transfer.js';
import { zipSync } from 'fflate';
import WebSocket from 'ws';
import { Fmp4Retimer, retimeStream } from './camera.js';
import { Auth, tokenFrom, COOKIE } from './auth.js';

const cfg = loadConfig();
const app = Fastify({ logger: { level: process.env.LOG_LEVEL || 'info' }, bodyLimit: 5 * 1024 * 1024 });
const log = app.log;

// Plugins first: routes below rely on them (websocket routes are plain HTTP otherwise).
await app.register(fastifyMultipart, { limits: { fileSize: 500 * 1024 * 1024, files: 1 } });
await app.register(fastifyWebsocket);
await app.register(fastifyStatic, { root: path.join(ROOT, 'web'), prefix: '/' });
// three.js for the 3D model preview (served from node_modules; no build step).
await app.register(fastifyStatic, { root: path.join(ROOT, 'node_modules', 'three'), prefix: '/vendor/three/', decorateReply: false, maxAge: '7d' });

const printers = new PrinterManager(cfg, log);
const profiles = new ProfileLibrary();
const spools = new SpoolTracker();
spools.migrate(printers.defaultId());
const alerts = new Alerts(cfg.alerts, log);
const slicer = new Slicer(cfg.slicer, profiles, log);
const transfer = new Transfer({ profiles, spools, cfg });

const wrap = (fn) => async (req, reply) => {
  try { return await fn(req, reply); } catch (e) { reply.code(e.statusCode || 400); return { error: e.message }; }
};

// ---- login -------------------------------------------------------------------
// Everything under /api needs a signed-in session, except signing in itself and the remote API
// (/api/v1, which has its own token). The page files (/, app.js…) load freely and show a sign-in
// screen. Scripts may also use the remote API token as a Bearer token for the full API.
const auth = new Auth();
const apiTokenMatches = (t) => {
  if (!cfg.apiToken || !t) return false;
  const a = Buffer.from(String(t)), b = Buffer.from(cfg.apiToken);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
app.addHook('onRequest', async (req, reply) => {
  const url = req.url;
  if (!url.startsWith('/api/') || url.startsWith('/api/v1/') || url.startsWith('/api/auth/')) return;
  const t = tokenFrom(req);
  const s = auth.check(t);
  if (s) { req.user = s.username; return; }
  if (apiTokenMatches(t)) { req.user = 'api-token'; return; }
  reply.code(401).send({ error: auth.needsSetup() ? 'setup required' : 'login required', setup: auth.needsSetup() });
});
const isHttps = (req) => req.protocol === 'https' || String(req.headers['x-forwarded-proto'] || '').startsWith('https');
const setSessionCookie = (req, reply, token, days = 30) => reply.header('Set-Cookie',
  `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${days * 86400}${isHttps(req) ? '; Secure' : ''}`);
const clearSessionCookie = (reply) => reply.header('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);

app.get('/api/auth/status', async (req) => {
  const s = auth.check(tokenFrom(req));
  return { setup: auth.needsSetup(), loggedIn: !!s, user: s?.username || null };
});
app.post('/api/auth/setup', wrap(async (req, reply) => {
  const { username, password } = req.body || {};
  await auth.setup(String(username || '').trim(), password);
  log.warn(`account "${username}" created from ${req.ip}`);
  const token = auth.createSession(String(username).trim(), { ip: req.ip, agent: req.headers['user-agent'] });
  setSessionCookie(req, reply, token);
  return { ok: true, user: String(username).trim() };
}));
app.post('/api/auth/login', wrap(async (req, reply) => {
  const { username, password, remember, client } = req.body || {};
  const user = await auth.verify(String(username || '').trim(), password, req.ip);
  const android = client === 'android';
  const days = android ? 365 : remember === false ? 1 : 30;
  const token = auth.createSession(user, { client: android ? 'android' : 'web', days, ip: req.ip, agent: req.headers['user-agent'] });
  if (!android) setSessionCookie(req, reply, token, days);
  return { ok: true, user, ...(android ? { token } : {}) };
}));
app.post('/api/auth/logout', wrap(async (req, reply) => { auth.revoke(tokenFrom(req)); clearSessionCookie(reply); return { ok: true }; }));
const signedIn = (req) => {
  const s = auth.check(tokenFrom(req));
  if (!s) throw Object.assign(new Error('login required'), { statusCode: 401 });
  return s;
};
app.post('/api/auth/logout-all', wrap(async (req) => { const s = signedIn(req); auth.revokeAll(s.username, tokenFrom(req)); return { ok: true }; }));
app.get('/api/auth/sessions', wrap(async (req) => auth.sessions(signedIn(req).username, tokenFrom(req))));
app.post('/api/auth/password', wrap(async (req) => {
  const s = signedIn(req);
  await auth.changePassword(s.username, req.body?.current, req.body?.next, req.ip);
  auth.revokeAll(s.username, tokenFrom(req)); // other devices must sign in with the new password
  return { ok: true };
}));

/** Printer for this request: ?printer=<id> (or body/multipart field), else the default printer. */
const P = (req, extra) => printers.pick(extra || req.query?.printer || req.body?.printer || req.headers['x-printer']);
const machineFor = (d) => printers.config(d.id)?.machine || cfg.slicer.defaultMachine;

// ---- per-printer live state ------------------------------------------------
const ctxs = new Map(); // printer id -> { snapshot, jobMeta, headerCache }
const ctx = (id) => {
  if (!ctxs.has(id)) ctxs.set(id, { snapshot: null, jobMeta: new Map(), headerCache: new Map() });
  return ctxs.get(id);
};
const clients = new Set();

async function metaFor(d, file) {
  if (!file) return null;
  const c = ctx(d.id);
  if (!c.jobMeta.has(file)) {
    c.jobMeta.set(file, null);
    fileMeta(d, file).then((m) => c.jobMeta.set(file, m)).catch(() => c.jobMeta.delete(file));
  }
  return c.jobMeta.get(file);
}

// Printers don't always understand the slicer's header (e.g. Creality Print files show
// "slicer: Unknown" with no filament totals or thumbnails), so read the G-code head/tail ourselves.
async function fileMeta(d, file) {
  const m = await d.metadata(file).catch(() => ({ filename: file }));
  if (m.filament_total && m.thumbnails?.length) return m;
  const c = ctx(d.id);
  if (!c.headerCache.has(file)) c.headerCache.set(file, await readGcodeHeader(d, file).catch(() => null));
  const h = c.headerCache.get(file);
  if (!h) return m;
  return {
    ...m,
    filename: m.filename || file,
    slicer: m.slicer && m.slicer !== 'Unknown' ? m.slicer : h.slicer || m.slicer,
    filament_total: m.filament_total || h.filamentMm,
    filament_weight_total: m.filament_weight_total || h.filamentGrams,
    estimated_time: m.estimated_time || h.estimatedSec,
    filament_type: m.filament_type || h.filamentType,
    filament_name: m.filament_name || h.filamentName,
    thumbData: h.thumbnail,
  };
}

/** GET a file from the printer (drivers with their own auth, e.g. PrusaLink Digest, provide fetchFile). */
function fetchPrinterFile(d, rel, headers = {}) {
  if (d.fetchFile) return d.fetchFile(rel, headers);
  const url = d.fileUrl(rel);
  if (!url) return Promise.resolve(null);
  return fetch(url, { headers: { ...d.fileHeaders(), ...headers }, signal: AbortSignal.timeout(30_000) });
}

async function readGcodeHeader(d, file) {
  if (!d.fileUrl(file)) return null;
  const get = async (range) => {
    const r = await fetchPrinterFile(d, file, { Range: `bytes=${range}` });
    if (!r.ok && r.status !== 206) throw new Error(`HTTP ${r.status}`);
    return r.text();
  };
  const head = await get('0-400000');
  const tail = await get('-200000');
  const text = `${head}\n${tail}`;
  const pick = (re) => { const x = text.match(re); return x ? x[1].trim() : null; };
  // Largest embedded thumbnail ("; thumbnail begin 300x300 10252" ... "; thumbnail end").
  let thumbnail = null, best = 0;
  for (const t of head.matchAll(/; thumbnail(?:_PNG)? begin (\d+)x(\d+) \d+\r?\n([\s\S]*?); thumbnail(?:_PNG)? end/g)) {
    if (Number(t[1]) > best) { best = Number(t[1]); thumbnail = t[3].replace(/^; ?/gm, '').replace(/\s+/g, ''); }
  }
  const sec = (s) => { let n = 0; for (const [, v, u] of (s || '').matchAll(/(\d+)\s*([dhms])/g)) n += Number(v) * { d: 86400, h: 3600, m: 60, s: 1 }[u]; return n || null; };
  return {
    slicer: pick(/; generated by ([^\s]+)/),
    filamentMm: Number(pick(/; filament used \[mm\] = ([\d.]+)/)) || null,
    filamentGrams: Number(pick(/; (?:total )?filament used \[g\] = ([\d.]+)/)) || null,
    estimatedSec: sec(pick(/; (?:estimated printing time \(normal mode\)|total estimated time) [=:] ([^\n;]+)/)),
    filamentType: pick(/; filament_type = ([^\n;]+)/),
    filamentName: pick(/; filament_settings_id = "?([^"\n;]+)/),
    thumbnail,
  };
}

function bestThumb(meta, pid) {
  if (!meta) return null;
  const q = `printer=${encodeURIComponent(pid)}`;
  const t = (meta.thumbnails || []).sort((a, b) => b.width - a.width)[0];
  if (!t) return meta.thumbData ? `/api/thumb?${q}&file=${encodeURIComponent(meta.filename)}` : null;
  const dir = path.posix.dirname(meta.filename || '');
  return `/api/printer-file/${encodeURIComponent(path.posix.join(dir === '.' ? '' : dir, t.relative_path))}?${q}`;
}

function broadcast(obj) {
  const msg = JSON.stringify(obj);
  for (const c of clients) if (c.readyState === 1) c.send(msg);
}

printers.on('state', async (d, state) => {
  const c = ctx(d.id);
  const meta = await metaFor(d, state.file);
  state.jobFilamentType = meta?.filament_type || null;
  state.jobFilamentName = meta?.filament_name || null;
  spools.observe(state);
  const slots = spools.report(state, meta?.filament_total);
  c.snapshot = {
    ...state,
    capabilities: d.capabilities(),
    job: meta ? { filamentMm: meta.filament_total, filamentGrams: meta.filament_weight_total, estimatedSec: meta.estimated_time, layerHeight: meta.layer_height, slicer: meta.slicer, thumbnail: bestThumb(meta, d.id) } : null,
    slots,
  };
  broadcast({ type: 'pstate', id: d.id, data: c.snapshot });
  // Older clients (Android app before multi-printer) only understand "state" for one printer.
  if (d.id === printers.defaultId()) broadcast({ type: 'state', data: c.snapshot });
  alerts.evaluate(state, slots, printers.ids().length > 1 ? d.name : null).catch((e) => log.warn(e.message));
});

app.get('/api/live', { websocket: true }, (socket) => {
  clients.add(socket);
  socket.send(JSON.stringify({ type: 'printers', data: printers.list() }));
  for (const id of printers.ids()) {
    const snap = ctx(id).snapshot;
    if (snap) socket.send(JSON.stringify({ type: 'pstate', id, data: snap }));
  }
  const def = ctx(printers.defaultId()).snapshot;
  if (def) socket.send(JSON.stringify({ type: 'state', data: def }));
  socket.on('close', () => clients.delete(socket));
});

app.get('/api/state', wrap(async (req) => { const d = P(req); return ctx(d.id).snapshot || d.state(); }));
app.get('/api/info', async () => {
  const def = printers.config(printers.defaultId());
  return {
    printer: { host: def?.host || null },
    printers: printers.list(),
    drivers: driverInfo(),
    camera: { relay: !!cfg.camera?.go2rtc },
    android: androidApk(),
    slicer: { available: slicer.available(), defaultMachine: def?.machine || cfg.slicer.defaultMachine, bedType: def?.bedType || cfg.slicer.bedType || 'Textured PEI Plate' },
    profiles: profiles.counts(),
    alerts: { configured: !!cfg.alerts.webhookUrl, milestones: cfg.alerts.milestones, lowFilamentGrams: cfg.alerts.lowFilamentGrams },
  };
});

// ---- printers: add / edit / remove / test ---------------------------------
const announcePrinters = () => broadcast({ type: 'printers', data: printers.list() });
app.get('/api/printers', async () => printers.list());
app.get('/api/drivers', async () => driverInfo());
app.post('/api/printers', wrap(async (req) => { const p = printers.add(req.body || {}); announcePrinters(); return p; }));
app.put('/api/printers/:id', wrap(async (req) => { const p = printers.update(req.params.id, req.body || {}); ctxs.delete(req.params.id); announcePrinters(); return p; }));
app.delete('/api/printers/:id', wrap(async (req) => { printers.remove(req.params.id); ctxs.delete(req.params.id); announcePrinters(); return { ok: true }; }));
app.post('/api/printers/test', wrap(async (req) => {
  const body = { ...(req.body || {}) };
  // Editing an existing printer: secrets come back as "(set)", so test with the stored ones.
  const existing = body.id && printers.config(body.id);
  if (existing) for (const k of Object.keys(body)) if (body[k] === '(set)') body[k] = existing[k];
  return PrinterManager.probe(body);
}));

app.get('/api/thumb', async (req, reply) => {
  let d;
  try { d = P(req); } catch { return reply.code(404).send(); }
  const m = await metaFor(d, req.query.file);
  if (!m?.thumbData) return reply.code(404).send();
  reply.header('Content-Type', 'image/png').header('Cache-Control', 'max-age=86400');
  return reply.send(Buffer.from(m.thumbData, 'base64'));
});

// ---- camera ------------------------------------------------------------------
// Video cameras (Creality WebRTC, RTSP...): go2rtc relays them and we pass its MSE-over-WebSocket
// stream to the browser (re-timed for Creality, whose camera stamps frames ~1 ms apart).
// MJPEG webcams (Klipper, OctoPrint): /api/camera/mjpeg, shown as a plain <img>.
function cameraOf(req) {
  const d = P(req);
  if (!cfg.camera?.go2rtc || !d.cameraStream) { const e = new Error('this printer has no camera set up'); e.statusCode = 404; throw e; }
  return d;
}
app.get('/api/camera/ws', { websocket: true }, (socket, req) => {
  let d;
  try { d = cameraOf(req); } catch (e) { socket.close(1011, e.message); return; }
  const up = new WebSocket(`${cfg.camera.go2rtc.replace(/^http/, 'ws')}/api/ws?src=${encodeURIComponent(d.cameraStream)}`);
  const pending = [];
  up.on('open', () => { for (const m of pending.splice(0)) up.send(m.data, { binary: m.binary }); });
  const retimer = d.retimeCamera ? new Fmp4Retimer() : null;
  up.on('message', (data, binary) => {
    if (socket.readyState !== 1) return;
    if (!binary || !retimer) return socket.send(data, { binary });
    try { socket.send(retimer.process(data), { binary: true }); } catch { socket.send(data, { binary: true }); }
  });
  up.on('close', () => socket.close());
  up.on('error', () => socket.close(1011, 'camera relay unavailable'));
  socket.on('message', (data, binary) => {
    if (up.readyState === WebSocket.OPEN) up.send(data, { binary });
    else pending.push({ data, binary });
  });
  socket.on('close', () => up.close());
});
async function proxyCamera(req, reply, kind) {
  let d;
  try { d = cameraOf(req); } catch (e) { return reply.code(404).send({ error: e.message }); }
  const ac = new AbortController();
  req.raw.on('close', () => ac.abort());
  const url = `${cfg.camera.go2rtc}/api/${kind === 'mjpeg' ? 'stream.mjpeg' : 'stream.mp4'}?src=${encodeURIComponent(d.cameraStream)}`;
  const res = await fetch(url, { signal: ac.signal }).catch(() => null);
  if (!res?.ok) return reply.code(502).send();
  reply.header('Content-Type', res.headers.get('content-type') || (kind === 'mjpeg' ? 'multipart/x-mixed-replace' : 'video/mp4')).header('Cache-Control', 'no-store');
  const { Readable, pipeline: pipe } = await import('node:stream');
  const src = Readable.fromWeb(res.body);
  if (kind === 'mjpeg' || !d.retimeCamera) return reply.send(src);
  const out = retimeStream();
  pipe(src, out, () => {});
  return reply.send(out);
}
// Plain fragmented-MP4 stream (Android app, browsers without MediaSource, VLC).
app.get('/api/camera/stream.mp4', (req, reply) => proxyCamera(req, reply, 'mp4'));
app.get('/api/camera/mjpeg', (req, reply) => proxyCamera(req, reply, 'mjpeg'));

// ---- printer control -----------------------------------------------------
// Klipper firmware restart. Refused while a print is running or paused.
// (No full reboot: Creality's Moonraker on the K2's OpenWrt can't run `shutdown -r`, tested 2026-11-24.)
app.post('/api/printer/firmware-restart', wrap(async (req, reply) => {
  const d = P(req);
  if (d.isBusy()) { reply.code(409); return { error: "Can't restart while a print is running or paused." }; }
  log.warn(`printer ${d.id} firmware restart requested from ${req.ip}`);
  await d.firmwareRestart();
  alerts.send('🔁 Printer firmware restart', `Firmware restart of ${d.name} requested from K2 Studio (${req.ip}).`, 'info').catch(() => {});
  return { ok: true };
}));

app.post('/api/print/:action', wrap(async (req) => {
  const d = P(req);
  const a = req.params.action;
  if (a === 'pause') return d.pause();
  if (a === 'resume') return d.resume();
  if (a === 'cancel') return d.cancel();
  if (a === 'start') return d.startPrint(req.body?.filename);
  if (a === 'light') { await d.setLight(!!req.body?.on); return { ok: true }; }
  throw new Error('unknown action');
}));

app.get('/api/files', wrap(async (req) => P(req).listFiles()));
app.get('/api/files/meta', wrap(async (req) => {
  const d = P(req);
  const m = await fileMeta(d, req.query.filename);
  if (m.thumbData) ctx(d.id).jobMeta.set(req.query.filename, m);
  const { thumbData, ...rest } = m;
  return { ...rest, thumbnail: bestThumb(m, d.id) };
}));
app.delete('/api/files', wrap(async (req) => {
  const d = P(req);
  if (d.isBusy() && ctx(d.id).snapshot?.file === req.query.filename) throw new Error('that file is printing');
  await d.deleteFile(req.query.filename);
  return { ok: true };
}));

// Proxy thumbnails/files from the printer so the browser only needs to reach K2 Studio.
app.get('/api/printer-file/*', async (req, reply) => {
  let d;
  try { d = P(req); } catch { return reply.code(404).send(); }
  const rel = decodeURIComponent(req.params['*']);
  if (rel.includes('..')) return reply.code(400).send();
  const res = await fetchPrinterFile(d, rel).catch(() => null);
  if (!res?.ok) return reply.code(404).send();
  reply.header('Content-Type', res.headers.get('content-type') || 'application/octet-stream');
  reply.header('Cache-Control', 'max-age=86400');
  return reply.send(Buffer.from(await res.arrayBuffer()));
});

// Upload a ready G-code to the printer (optionally start it).
app.post('/api/upload', wrap(async (req) => {
  const part = await req.file();
  if (!part || !/\.(gcode|g|gco|bgcode|3mf)$/i.test(part.filename)) throw new Error('send a G-code file');
  const d = P(req, part.fields.printer?.value);
  const buf = await part.toBuffer();
  const startNow = part.fields.start?.value === 'true';
  await d.upload(part.filename, buf);
  if (startNow) await d.startPrint(part.filename);
  return { ok: true, filename: part.filename, started: startNow };
}));

// ---- profiles ------------------------------------------------------------
app.get('/api/profiles/:type', wrap(async (req) => {
  const { machine, q, all, vendor } = req.query;
  let m = machine;
  if (!all && !m && req.params.type !== 'machine') { try { m = machineFor(P(req)); } catch { m = cfg.slicer.defaultMachine; } }
  return profiles.list(req.params.type, { machine: all ? undefined : m, q, vendor });
}));
app.get('/api/profiles-brands', async () => profiles.vendors());
app.get('/api/profile/:type', wrap(async (req) => {
  const p = profiles.resolve(req.params.type, req.query.name);
  if (!p) { const e = new Error('not found'); e.statusCode = 404; throw e; }
  const entry = profiles.index[req.params.type].get(req.query.name);
  return { preset: p, own: entry.raw, from: entry.from, source: entry.source, brand: entry.vendor, warnings: req.params.type === 'filament' ? lint(p) : [] };
}));
app.post('/api/profile/:type', wrap(async (req) => profiles.saveUser(req.params.type, req.body)));
app.delete('/api/profile/:type', wrap(async (req) => { profiles.deleteUser(req.params.type, req.query.name); return { ok: true }; }));
app.post('/api/profiles/reload', wrap(async () => { profiles.reload(); return profiles.counts(); }));

// ---- spools --------------------------------------------------------------
// Keys are "<printer>/<slot>", e.g. "k2/1-0" or "voron/spool".
app.put('/api/spools/*', wrap(async (req) => spools.set(decodeURIComponent(req.params['*']), req.body || {})));

// ---- slicing -------------------------------------------------------------
app.post('/api/slice', wrap(async (req) => {
  if (!slicer.available()) throw new Error('OrcaSlicer is not installed on the server');
  const part = await req.file();
  if (!part || !/\.(stl|3mf|obj|step|stp)$/i.test(part.filename)) throw new Error('send an .stl, .3mf, .obj or .step file');
  const up = path.join(DATA, 'uploads');
  fs.mkdirSync(up, { recursive: true });
  const modelPath = path.join(up, `${Date.now()}_${path.basename(part.filename).replace(/[^\w.-]+/g, '_')}`);
  await pipeline(part.file, fs.createWriteStream(modelPath));
  const f = Object.fromEntries(Object.entries(part.fields).filter(([, v]) => v?.value !== undefined).map(([k, v]) => [k, v.value]));
  const filaments = JSON.parse(f.filaments || '[]');
  if (!f.process || !filaments.length) throw new Error('choose a process and at least one filament');
  let pcfg = null;
  try { pcfg = printers.config(P(req, f.printer).id); } catch {}
  const overrides = {};
  if (f.supports) overrides.enable_support = f.supports === 'true' ? '1' : '0';
  if (f.infill) overrides.sparse_infill_density = `${Number(f.infill)}%`;
  if (f.brim) overrides.brim_type = f.brim;
  const scale = f.scale ? Number(f.scale) / 100 : 1;
  if (!(scale >= 0.05 && scale <= 5)) throw new Error('Scale must be between 5% and 500%');
  // Bed temperature depends on the plate type (Creality Print slices K2 jobs for Textured PEI).
  overrides.curr_bed_type = f.bedType || pcfg?.bedType || cfg.slicer.bedType || 'Textured PEI Plate';
  let projectFile = false;
  try { projectFile = !!P(req, f.printer).constructor.wantsProjectFile; } catch {}
  return slicer.submit({
    modelPath, modelName: part.filename, machine: f.machine || pcfg?.machine || cfg.slicer.defaultMachine,
    process: f.process, filaments, overrides, orient: f.orient === 'true', scale, projectFile,
  });
}));
app.get('/api/slice/:id', wrap(async (req) => slicer.get(req.params.id) || Promise.reject(new Error('no such job'))));
app.get('/api/slice/:id/gcode', async (req, reply) => {
  const job = slicer.jobs.get(req.params.id);
  if (!job?.gcodePath) return reply.code(404).send();
  reply.header('Content-Disposition', `attachment; filename="${job.gcodeName}"`);
  return reply.send(fs.createReadStream(job.gcodePath));
});
app.post('/api/slice/:id/send', wrap(async (req) => {
  const job = slicer.jobs.get(req.params.id);
  if (!job?.gcodePath) throw new Error('job has no G-code');
  const d = P(req);
  // Bambu: send the sliced .gcode.3mf project instead of bare G-code.
  const useProject = d.constructor.wantsProjectFile;
  if (useProject && !job.projectPath) throw new Error('This printer needs a .gcode.3mf: slice again with this printer selected');
  const name = useProject ? job.projectName : job.gcodeName;
  await d.upload(name, fs.readFileSync(useProject ? job.projectPath : job.gcodePath));
  if (req.body?.start) await d.startPrint(name);
  return { ok: true, printer: d.id, filename: name, started: !!req.body?.start };
}));

// ---- remote API (token) --------------------------------------------------
// For Home Assistant, phone shortcuts, scripts:  Authorization: Bearer <apiToken>  (or X-API-Key).
// Add ?printer=<id> to pick a printer (default: the first one), and ?dry=1 to any POST to check
// auth + what would happen without touching the printer.
const tokenOk = (req) => {
  const t = cfg.apiToken;
  if (!t) return false;
  const got = req.headers['x-api-key'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const a = Buffer.from(String(got)), b = Buffer.from(t);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
app.register(async (v1) => {
  v1.addHook('onRequest', async (req, reply) => {
    if (!tokenOk(req)) { reply.code(401).send({ error: cfg.apiToken ? 'bad or missing API token' : 'remote API disabled (no apiToken in config)' }); }
  });
  const brief = (d) => {
    const s = ctx(d.id).snapshot || d.state();
    return { printer: d.id, name: d.name, status: s.status, file: s.file, progress: s.progress, layer: s.layer, totalLayers: s.totalLayers, remainingSec: s.remainingSec, nozzle: s.nozzle?.temp, bed: s.bed?.temp, connected: s.connected, error: s.error };
  };
  v1.get('/printers', async () => printers.ids().map((id) => brief(printers.get(id))));
  v1.get('/status', wrap(async (req) => brief(P(req))));
  const actions = {
    stop: { need: ['printing', 'paused'], run: (d) => d.cancel() },
    pause: { need: ['printing'], run: (d) => d.pause() },
    resume: { need: ['paused'], run: (d) => d.resume() },
    'light/on': { run: (d) => d.setLight(true) },
    'light/off': { run: (d) => d.setLight(false) },
    'firmware-restart': { idle: true, run: (d) => d.firmwareRestart() },
  };
  for (const [name, a] of Object.entries(actions)) {
    v1.post(`/${name}`, wrap(async (req, reply) => {
      const d = P(req);
      const s = brief(d);
      if (a.need && !a.need.includes(s.status)) { reply.code(409); return { error: `can't ${name} while ${s.status}`, status: s.status }; }
      if (a.idle && (s.status === 'printing' || s.status === 'paused')) { reply.code(409); return { error: `can't ${name} while ${s.status}`, status: s.status }; }
      if (req.query.dry) return { ok: true, dryRun: true, wouldRun: name, printer: d.id, status: s.status, file: s.file };
      log.warn(`remote API: ${name} on ${d.id} from ${req.ip}`);
      await a.run(d);
      alerts.send(`🔧 Remote ${name}`, `${name} sent to ${d.name} via API from ${req.ip}${s.file ? ` (${s.file})` : ''}.`, 'warn').catch(() => {});
      return { ok: true, action: name, printer: d.id, file: s.file };
    }));
  }
}, { prefix: '/api/v1' });

// ---- import / export ----------------------------------------------------
const download = (reply, filename, body, type) => {
  reply.header('Content-Type', type).header('Content-Disposition', `attachment; filename="${filename.replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
  return reply.send(body);
};
app.get('/api/export/preset', async (req, reply) => {
  try {
    const { filename, body } = transfer.exportPreset(req.query.type, req.query.name, req.query.mode === 'own' ? 'own' : 'flat');
    return download(reply, filename, body, 'application/json');
  } catch (e) { return reply.code(404).send({ error: e.message }); }
});
app.post('/api/export/bundle', async (req, reply) => {
  try {
    const { filename, body } = transfer.exportBundle({ items: req.body?.items, mode: req.body?.mode === 'own' ? 'own' : 'flat' });
    return download(reply, filename, body, 'application/zip');
  } catch (e) { return reply.code(400).send({ error: e.message }); }
});
app.get('/api/export/bundle', async (req, reply) => {
  try {
    const { filename, body } = transfer.exportBundle({ mode: req.query.mode === 'own' ? 'own' : 'flat' });
    return download(reply, filename, body, 'application/zip');
  } catch (e) { return reply.code(400).send({ error: e.message }); }
});
app.get('/api/export/backup', async (req, reply) => {
  const { filename, body } = transfer.exportBackup({ includeSecrets: req.query.secrets === '1' });
  return download(reply, filename, body, 'application/zip');
});
// Read-only download of the printer's config folder (Klipper printers).
app.get('/api/export/printer-config', async (req, reply) => {
  try {
    const d = P(req);
    const files = await d.configFiles();
    if (!Object.keys(files).length) throw new Error('printer returned no config files');
    const name = `${d.id}-printer-config-${new Date().toISOString().slice(0, 10)}.zip`;
    return download(reply, name, Buffer.from(zipSync(files, { level: 6 })), 'application/zip');
  } catch (e) { return reply.code(e.statusCode === 501 ? 501 : 502).send({ error: e.message }); }
});
app.post('/api/import', wrap(async (req) => {
  const part = await req.file();
  if (!part) throw new Error('send a file');
  const buf = await part.toBuffer();
  const f = (k) => part.fields[k]?.value === 'true';
  const report = transfer.import(part.filename, buf, { overwrite: f('overwrite'), restoreSettings: f('restoreSettings') });
  log.info(`import ${part.filename}: ${report.imported.length} imported, ${report.skipped.length} skipped`);
  return report;
}));

// ---- Android app download (scripts/fetch-apk.sh puts the newest CI build here) ----
function androidApk() {
  const f = path.join(DATA, 'android', 'k2studio.apk');
  if (!fs.existsSync(f)) return null;
  let version = null;
  try { version = fs.readFileSync(path.join(DATA, 'android', 'version.txt'), 'utf8').trim(); } catch {}
  return { url: '/android/k2studio.apk', version, sizeBytes: fs.statSync(f).size, updatedAt: fs.statSync(f).mtimeMs };
}
app.get('/android/k2studio.apk', async (req, reply) => {
  const f = path.join(DATA, 'android', 'k2studio.apk');
  if (!fs.existsSync(f)) return reply.code(404).send({ error: 'no Android build downloaded yet (run scripts/fetch-apk.sh)' });
  reply.header('Content-Type', 'application/vnd.android.package-archive')
    .header('Content-Disposition', 'attachment; filename="k2studio.apk"')
    .header('Cache-Control', 'no-store');
  return reply.send(fs.createReadStream(f));
});

// ---- alerts --------------------------------------------------------------
app.get('/api/alerts', async () => alerts.history());
app.post('/api/alerts/test', wrap(async () => alerts.send('🧪 K2 Studio test', 'Alerts from K2 Studio reach this phone.', 'info')));

// Clean slice jobs older than 3 days.
setInterval(() => {
  for (const d of fs.existsSync(JOBS_DIR) ? fs.readdirSync(JOBS_DIR) : []) {
    const p = path.join(JOBS_DIR, d);
    if (Date.now() - fs.statSync(p).mtimeMs > 3 * 86_400_000) fs.rmSync(p, { recursive: true, force: true });
  }
}, 3_600_000).unref();

printers.start();
await app.listen({ port: cfg.port, host: '0.0.0.0' });
log.info(`K2 Studio on :${cfg.port}, printers ${printers.ids().join(', ') || '(none)'}, profiles ${JSON.stringify(profiles.counts())}`);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { spools.flush(); printers.stop(); app.close().then(() => process.exit(0)); });
