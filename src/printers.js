// The printers K2 Studio manages (data/printers.json) and their running drivers.
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import { jsonStore } from './config.js';
import { driverClass } from './drivers/index.js';

const store = jsonStore('printers.json', null);
const SECRET_KEYS = ['apiKey', 'accessCode', 'password', 'token', 'checkCode'];
const EDITABLE = ['name', 'type', 'host', 'port', 'apiKey', 'accessCode', 'serial', 'username', 'password', 'token', 'checkCode', 'machine', 'bedType', 'camera', 'notes'];

export class PrinterManager extends EventEmitter {
  constructor(cfg, log = console) {
    super();
    this.cfg = cfg;
    this.log = log;
    this.drivers = new Map();
    let data = store.read();
    if (!data) data = this.migrate();
    this.data = data;
  }

  /** First run after the multi-printer update: turn the old single-printer config into a list. */
  migrate() {
    const old = this.cfg.printer;
    const printers = old?.host ? [{
      id: 'k2', name: 'K2', type: 'creality', host: old.host,
      machine: this.cfg.slicer?.defaultMachine || 'Creality K2 0.4 nozzle',
      bedType: this.cfg.slicer?.bedType || 'Textured PEI Plate',
      camera: { mode: 'auto' },
    }] : [];
    const data = { defaultId: printers[0]?.id || null, printers };
    store.write(data);
    this.log.info?.(`printers: migrated ${printers.length} printer(s) from config.json`);
    return data;
  }

  save() { store.write(this.data); }

  start() { for (const p of this.data.printers) this._startDriver(p); }
  stop() { for (const d of this.drivers.values()) d.stop(); }

  _startDriver(p) {
    const Cls = driverClass(p.type);
    const d = new Cls(p);
    d.on('state', (s) => this.emit('state', d, s));
    this.drivers.set(p.id, d);
    d.start();
    this.syncCamera(p.id).catch(() => {});
    return d;
  }

  _stopDriver(id) {
    const d = this.drivers.get(id);
    if (d) { d.stop(); d.removeAllListeners('state'); }
    this.drivers.delete(id);
  }

  /** Register (or update) the printer's camera with go2rtc under the printer's id. */
  async syncCamera(id) {
    const base = this.cfg.camera?.go2rtc;
    const d = this.drivers.get(id);
    if (!base || !d) return null;
    const src = await d.cameraSource();
    d.cameraStream = src ? id : null;
    // Plain HTTP sources are MJPEG webcams (Klipper/OctoPrint): shown as an <img>, not MSE video.
    d.cameraKind = !src ? null : /^https?:\/\//i.test(src) ? 'mjpeg' : 'video';
    if (!src) return null;
    // PATCH updates an existing stream; PUT creates a new one (go2rtc saves it to its config).
    const url = `${base}/api/streams?name=${encodeURIComponent(id)}&src=${encodeURIComponent(src)}`;
    let res = await fetch(url, { method: 'PATCH', signal: AbortSignal.timeout(5000) }).catch(() => null);
    if (!res?.ok) res = await fetch(url, { method: 'PUT', signal: AbortSignal.timeout(5000) }).catch(() => null);
    if (!res?.ok) this.log.warn?.(`go2rtc: could not register camera for ${id}: ${res ? `HTTP ${res.status} ${(await res.text()).slice(0, 120)}` : 'go2rtc unreachable'}`);
    return src;
  }

  ids() { return this.data.printers.map((p) => p.id); }
  get(id) { return this.drivers.get(id) || null; }
  config(id) { return this.data.printers.find((p) => p.id === id) || null; }
  defaultId() { return this.data.defaultId && this.drivers.has(this.data.defaultId) ? this.data.defaultId : this.ids()[0] || null; }

  /** Resolve the printer for a request (?printer=id), falling back to the default one. */
  pick(id) {
    const d = (id && this.drivers.get(id)) || this.drivers.get(this.defaultId());
    if (!d) { const e = new Error(id ? `no printer "${id}"` : 'no printer set up yet: add one in Settings'); e.statusCode = 404; throw e; }
    return d;
  }

  /** Printer list for the apps; secrets are replaced by "set". */
  list() {
    return this.data.printers.map((p) => {
      const d = this.drivers.get(p.id);
      const out = { ...p, isDefault: p.id === this.defaultId(), capabilities: d?.capabilities() || {}, camera: { ...(p.camera || { mode: 'auto' }), stream: d?.cameraStream || null, kind: d?.cameraKind || null } };
      for (const k of SECRET_KEYS) if (out[k]) out[k] = '(set)';
      return out;
    });
  }

  _clean(input, existing = {}) {
    const p = { ...existing };
    for (const k of EDITABLE) if (input[k] !== undefined) {
      if (SECRET_KEYS.includes(k) && input[k] === '(set)') continue; // unchanged secret
      p[k] = typeof input[k] === 'string' ? input[k].trim() : input[k];
    }
    if (p.port === '' || p.port === null) delete p.port; else if (p.port !== undefined) p.port = Number(p.port);
    const Cls = driverClass(p.type);
    for (const f of Cls.fields) if (f.required && !p[f.key]) { const e = new Error(`${f.label} is required`); e.statusCode = 400; throw e; }
    if (!p.name) p.name = p.host;
    return p;
  }

  add(input) {
    const p = this._clean(input);
    let base = (p.name || p.type).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'printer';
    p.id = this.drivers.has(base) || this.config(base) ? `${base}-${crypto.randomBytes(2).toString('hex')}` : base;
    this.data.printers.push(p);
    if (!this.data.defaultId) this.data.defaultId = p.id;
    this.save();
    this._startDriver(p);
    return this.list().find((x) => x.id === p.id);
  }

  update(id, input) {
    const i = this.data.printers.findIndex((p) => p.id === id);
    if (i < 0) { const e = new Error('no such printer'); e.statusCode = 404; throw e; }
    const p = this._clean(input, this.data.printers[i]);
    this.data.printers[i] = p;
    if (input.isDefault) this.data.defaultId = id;
    this.save();
    this._stopDriver(id);
    this._startDriver(p);
    return this.list().find((x) => x.id === id);
  }

  remove(id) {
    if (!this.config(id)) { const e = new Error('no such printer'); e.statusCode = 404; throw e; }
    this._stopDriver(id);
    this.data.printers = this.data.printers.filter((p) => p.id !== id);
    if (this.data.defaultId === id) this.data.defaultId = this.data.printers[0]?.id || null;
    this.save();
  }

  /** Try a connection with unsaved settings (Add printer → Test). */
  static async probe(input) {
    const Cls = driverClass(input.type);
    try { return await Cls.probe(input); } catch (e) {
      const where = `${input.host}${input.port ? `:${input.port}` : ''}`;
      const msg = /fetch failed|ECONNREFUSED|EHOSTUNREACH|ENOTFOUND|timeout|aborted/i.test(`${e.message} ${e.cause?.code || ''}`)
        ? `Can't reach ${where}. Check the address, that the printer is on, and the port.`
        : e.message;
      return { ok: false, detail: msg };
    }
  }
}
