// Prusa printers with PrusaLink (MK4 / MK4S, MK3.9, Core One, XL, MINI / MINI+; firmware 6+).
// Local REST API v1. Login is HTTP Digest (user "maker", password shown on the printer under
// Settings → Network → PrusaLink), or an API key on older firmware.
import crypto from 'node:crypto';
import { PrinterDriver } from './base.js';

const STATE = { IDLE: 'idle', READY: 'idle', BUSY: 'idle', PRINTING: 'printing', PAUSED: 'paused', FINISHED: 'complete', STOPPED: 'cancelled', ERROR: 'error', ATTENTION: 'paused' };

export class PrusaLinkDriver extends PrinterDriver {
  static type = 'prusalink';
  static label = 'Prusa (PrusaLink)';
  static examples = 'Prusa MK4 / MK4S, MK3.9, Core One, XL, MINI with PrusaLink. Password: on the printer, Settings → Network → PrusaLink.';
  static tested = false;
  static fields = [
    { key: 'host', label: 'Printer address', placeholder: '192.168.1.70', required: true },
    { key: 'username', label: 'User', placeholder: 'maker' },
    { key: 'password', label: 'PrusaLink password', secret: true },
    { key: 'apiKey', label: 'API key (older firmware, instead of a password)', secret: true },
  ];

  constructor(cfg) {
    super(cfg);
    this.base = `http://${cfg.host}`;
    this.st = null;
    this.job = null;
    this.connected = false;
    this.digest = null; // cached challenge
    this.storage = 'usb';
  }

  /** fetch with X-Api-Key or HTTP Digest auth (retries once with a fresh challenge). */
  async req(path, { method = 'GET', headers = {}, body, timeout = 10000, raw = false } = {}) {
    const url = this.base + path;
    const doFetch = (auth) => fetch(url, { method, body, headers: { ...headers, ...auth }, signal: AbortSignal.timeout(timeout) });
    let res;
    if (this.cfg.apiKey && !this.cfg.password) res = await doFetch({ 'X-Api-Key': this.cfg.apiKey });
    else {
      res = await doFetch(this.digest ? { Authorization: this._digestHeader(method, path) } : {});
      if (res.status === 401) {
        const ch = res.headers.get('www-authenticate') || '';
        if (!/^Digest/i.test(ch)) throw Object.assign(new Error('PrusaLink asked for a login this driver does not support'), { statusCode: 401 });
        this.digest = Object.fromEntries([...ch.matchAll(/(\w+)="?([^",]+)"?/g)].map((m) => [m[1], m[2]]));
        this.digest.nc = 0;
        res = await doFetch({ Authorization: this._digestHeader(method, path) });
      }
    }
    if (res.status === 401) throw Object.assign(new Error('PrusaLink rejected the login: check the user and password'), { statusCode: 401 });
    if (res.status === 204) return null;
    if (!res.ok) throw Object.assign(new Error(`PrusaLink ${method} ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 160)}`), { statusCode: res.status >= 500 ? 502 : res.status });
    if (raw) return res;
    const ct = res.headers.get('content-type') || '';
    return ct.includes('json') ? res.json() : res.text();
  }

  _digestHeader(method, uri) {
    const d = this.digest;
    const user = this.cfg.username || 'maker';
    const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
    const ha1 = md5(`${user}:${d.realm}:${this.cfg.password || ''}`);
    const ha2 = md5(`${method}:${uri}`);
    d.nc += 1;
    const nc = d.nc.toString(16).padStart(8, '0');
    const cnonce = crypto.randomBytes(8).toString('hex');
    const qop = d.qop ? d.qop.split(',')[0].trim() : null;
    const response = qop ? md5(`${ha1}:${d.nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${d.nonce}:${ha2}`);
    return `Digest username="${user}", realm="${d.realm}", nonce="${d.nonce}", uri="${uri}", response="${response}"`
      + (qop ? `, qop=${qop}, nc=${nc}, cnonce="${cnonce}"` : '') + (d.opaque ? `, opaque="${d.opaque}"` : '') + (d.algorithm ? `, algorithm=${d.algorithm}` : '');
  }

  start() {
    this._stopped = false;
    const loop = async () => {
      if (this._stopped) return;
      try {
        this.st = await this.req('/api/v1/status');
        this.job = this.st?.job ? await this.req('/api/v1/job').catch(() => null) : null;
        this.connected = true;
      } catch { this.connected = false; }
      this._emit();
      this._timer = setTimeout(loop, this.connected ? 2500 : 8000);
    };
    loop();
  }
  stop() { this._stopped = true; clearTimeout(this._timer); }

  capabilities() { return { ...super.capabilities(), configFiles: false }; }

  state() {
    const s = this.blank();
    if (!this.connected || !this.st) return s;
    const p = this.st.printer || {};
    const j = this.st.job || {};
    s.connected = true;
    s.status = STATE[p.state] || 'unknown';
    if (p.state === 'ERROR' || p.state === 'ATTENTION') s.error = { code: p.state, message: p.state === 'ATTENTION' ? 'The printer needs attention (check its screen)' : null };
    s.file = this.job?.file?.path ? `${this.job.file.path}/${this.job.file.name}`.replace(/^\/(usb|local)\//, '') : this.job?.file?.display_name || null;
    s.progress = j.progress != null ? Math.round(j.progress) : null;
    s.elapsedSec = j.time_printing ?? null;
    s.remainingSec = j.time_remaining ?? null;
    s.printId = j.id != null ? String(j.id) : null;
    s.nozzle = { temp: p.temp_nozzle ?? null, target: p.target_nozzle ?? null };
    s.bed = { temp: p.temp_bed ?? null, target: p.target_bed ?? null };
    s.fans.model = p.fan_print ?? null;
    s.speed = { mmPerSec: null, feedPct: p.speed ?? null, flowPct: p.flow ?? null, flow: null };
    s.hostname = this.cfg.host;
    this.jobId = j.id;
    return s;
  }

  async listFiles() {
    const r = await this.req(`/api/v1/files/${this.storage}/`);
    const out = [];
    const walk = (items, dir) => {
      for (const f of items || []) {
        const path = `${dir}${f.name}`;
        if (f.type === 'FOLDER') continue; // keep it simple: top level
        if (f.type === 'PRINT_FILE' || /\.(gcode|bgcode)$/i.test(f.name)) out.push({ path, modified: f.m_timestamp || 0, size: f.size || 0, display: f.display_name });
      }
    };
    walk(r.children, '');
    return out.sort((a, b) => b.modified - a.modified);
  }

  async metadata(filename) {
    const f = await this.req(`/api/v1/files/${this.storage}/${filename.split('/').map(encodeURIComponent).join('/')}`).catch(() => ({}));
    const meta = f.meta || {};
    return {
      filename,
      estimated_time: meta.estimated_print_time ?? null,
      filament_weight_total: meta['filament used [g]'] ?? null,
      filament_total: meta['filament used [mm]'] ?? null,
      filament_type: meta.filament_type ?? null,
      thumbnails: f.refs?.thumbnail ? [{ width: 1, relative_path: f.refs.thumbnail.replace(/^\//, '') }] : [],
    };
  }

  fileUrl(rel) { return rel.startsWith('thumb/') || rel.startsWith('api/') ? `${this.base}/${rel}` : `${this.base}/api/v1/files/${this.storage}/${rel.split('/').map(encodeURIComponent).join('/')}`; }
  // Digest auth can't be expressed as static headers; the server's thumbnail proxy uses fetchFile instead.
  fileHeaders() { return this.cfg.apiKey && !this.cfg.password ? { 'X-Api-Key': this.cfg.apiKey } : {}; }
  async fetchFile(rel, headers = {}) { return this.req(new URL(this.fileUrl(rel)).pathname, { headers, raw: true, timeout: 30000 }); }

  async upload(filename, buffer) {
    await this.req(`/api/v1/files/${this.storage}/${encodeURIComponent(filename)}`, {
      method: 'PUT', body: buffer, timeout: 300_000,
      headers: { 'Content-Type': 'application/octet-stream', 'Overwrite': '?1', 'Print-After-Upload': '?0' },
    });
    return { ok: true };
  }
  async deleteFile(filename) { await this.req(`/api/v1/files/${this.storage}/${filename.split('/').map(encodeURIComponent).join('/')}`, { method: 'DELETE' }); }
  async startPrint(filename) {
    if (this.isBusy()) throw new Error('printer is busy');
    await this.req(`/api/v1/files/${this.storage}/${filename.split('/').map(encodeURIComponent).join('/')}`, { method: 'POST' });
    return { ok: true };
  }
  async _job(action) {
    if (this.jobId == null) throw new Error('no active job');
    await this.req(`/api/v1/job/${this.jobId}${action ? `/${action}` : ''}`, { method: action ? 'PUT' : 'DELETE' });
    return { ok: true };
  }
  pause() { return this._job('pause'); }
  resume() { return this._job('resume'); }
  cancel() { return this._job(null); }

  static async probe(cfg) {
    const d = new this(cfg);
    const v = await d.req('/api/version', { timeout: 6000 });
    const st = await d.req('/api/v1/status', { timeout: 6000 });
    return { ok: true, detail: `PrusaLink ${v.server || v.api || ''} on ${v.hostname || cfg.host} · ${st?.printer?.state || 'unknown'}` };
  }
}
