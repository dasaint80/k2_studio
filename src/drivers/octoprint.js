// OctoPrint (any Marlin/RepRap printer run through a Raspberry Pi: Ender 3, older Prusa i3,
// Anycubic, Artillery...). REST API with an application/API key (Settings → Application Keys).
import { PrinterDriver, http } from './base.js';

export class OctoPrintDriver extends PrinterDriver {
  static type = 'octoprint';
  static label = 'OctoPrint';
  // Tested 2026-11-30 against OctoPrint 2.0.2 with its virtual printer (connect, status, upload, start, pause, resume, cancel).
  static examples = 'Any printer connected to OctoPrint (Ender 3, Prusa i3 MK3, Anycubic, Artillery, ...). Create an API key in OctoPrint: Settings → Application Keys.';
  static tested = true;
  static fields = [
    { key: 'host', label: 'OctoPrint address', placeholder: '192.168.1.60 or octopi.local', required: true },
    { key: 'port', label: 'Port', placeholder: '80', type: 'number' },
    { key: 'apiKey', label: 'API key', secret: true, required: true },
  ];

  constructor(cfg) {
    super(cfg);
    this.base = `http://${cfg.host}${cfg.port && Number(cfg.port) !== 80 ? `:${cfg.port}` : ''}`;
    this.printer = null;
    this.job = null;
    this.connected = false;
  }

  headers(extra = {}) { return { 'X-Api-Key': this.cfg.apiKey || '', ...extra }; }
  get(p, timeout = 8000) { return http(this.base + p, { headers: this.headers(), timeout }); }
  post(p, body, timeout = 15000) {
    return http(this.base + p, { method: 'POST', headers: this.headers({ 'Content-Type': 'application/json' }), body: JSON.stringify(body), timeout });
  }

  start() {
    this._stopped = false;
    const loop = async () => {
      if (this._stopped) return;
      try {
        const [job, printer] = await Promise.all([this.get('/api/job'), this.get('/api/printer').catch((e) => (e.statusCode === 409 ? null : Promise.reject(e)))]);
        this.job = job; this.printer = printer; this.connected = true;
      } catch { this.connected = false; }
      this._emit();
      this._timer = setTimeout(loop, this.connected ? 2500 : 8000);
    };
    loop();
  }
  stop() { this._stopped = true; clearTimeout(this._timer); }

  state() {
    const s = this.blank();
    if (!this.connected) return s;
    s.connected = true;
    const f = this.printer?.state?.flags || {};
    const t = this.printer?.temperature || {};
    const job = this.job || {};
    const pct = job.progress?.completion;
    if (!this.printer) s.status = 'offline'; // OctoPrint up, printer not connected to it
    else if (f.error || f.closedOrError) { s.status = 'error'; s.error = { code: 'error', message: this.printer.state?.text || job.state }; }
    else if (f.paused || f.pausing) s.status = 'paused';
    else if (f.printing || f.cancelling) s.status = 'printing';
    // OctoPrint goes straight back to "Operational" after a print, so remember how the last
    // job ended: finished if it got to ~100%, otherwise cancelled (until the next job starts).
    else if (this._ended && this._ended.file === (job.job?.file?.path || job.job?.file?.name)) s.status = this._ended.status;
    else if (pct >= 99.9 && job.job?.file?.name) s.status = 'complete';
    else s.status = 'idle';
    const busyNow = s.status === 'printing' || s.status === 'paused';
    if (busyNow) { this._busy = { file: job.job?.file?.path || job.job?.file?.name, pct: pct ?? 0 }; this._ended = null; }
    else if (this._busy) {
      this._ended = { file: this._busy.file, status: this._busy.pct >= 99.5 || pct >= 99.9 ? 'complete' : 'cancelled' };
      this._busy = null;
      s.status = this._ended.status;
    }
    s.file = job.job?.file?.path || job.job?.file?.name || this._ended?.file || null;
    s.progress = pct == null ? null : Math.round(pct);
    s.elapsedSec = job.progress?.printTime ?? null;
    s.remainingSec = job.progress?.printTimeLeft ?? null;
    const totalMm = job.job?.filament?.tool0?.length;
    if (totalMm && pct != null) s.usedMaterialMm = Math.round((totalMm * pct) / 100);
    if (s.status === 'printing' || s.status === 'paused') s.printId = `${s.file}:${Math.round((Date.now() - (s.elapsedSec || 0) * 1000) / 60000)}`;
    s.nozzle = { temp: t.tool0?.actual ?? null, target: t.tool0?.target ?? null };
    s.bed = { temp: t.bed?.actual ?? null, target: t.bed?.target ?? null };
    if (t.chamber) s.chamber = { temp: t.chamber.actual ?? null, target: t.chamber.target ?? null };
    s.hostname = this.cfg.host;
    return s;
  }

  async listFiles() {
    const r = await this.get('/api/files/local?recursive=true');
    const out = [];
    const walk = (items) => {
      for (const f of items || []) {
        if (f.type === 'folder') walk(f.children);
        else if (/\.(gcode|gco|g|bgcode)$/i.test(f.path || f.name)) out.push({ path: f.path, modified: f.date, size: f.size });
      }
    };
    walk(r.files);
    return out.sort((a, b) => b.modified - a.modified);
  }

  async metadata(filename) {
    const f = await this.get(`/api/files/local/${filename.split('/').map(encodeURIComponent).join('/')}`);
    const a = f.gcodeAnalysis || {};
    const thumb = f.thumbnail ? f.thumbnail.replace(/^\//, '') : null; // OctoPrint-PrusaSlicerThumbnails plugin
    return {
      filename,
      estimated_time: a.estimatedPrintTime ?? null,
      filament_total: a.filament?.tool0?.length ?? null,
      object_height: a.dimensions?.height ?? null,
      thumbnails: thumb ? [{ width: 1, relative_path: thumb, url: `${this.base}/${thumb}` }] : [],
    };
  }

  fileUrl(rel) {
    // Plugin thumbnails are served from /plugin/...; G-code downloads from /downloads/files/local/...
    if (/^plugin\//.test(rel)) return `${this.base}/${rel}`;
    return `${this.base}/downloads/files/local/${rel.split('/').map(encodeURIComponent).join('/')}`;
  }
  fileHeaders() { return this.headers(); }

  async upload(filename, buffer) {
    const fd = new FormData();
    fd.append('file', new Blob([buffer]), filename);
    return http(`${this.base}/api/files/local`, { method: 'POST', headers: this.headers(), body: fd, timeout: 300_000 });
  }
  async deleteFile(filename) {
    await http(`${this.base}/api/files/local/${filename.split('/').map(encodeURIComponent).join('/')}`, { method: 'DELETE', headers: this.headers() });
  }
  startPrint(filename) {
    if (this.isBusy()) throw new Error('printer is busy');
    return this.post(`/api/files/local/${filename.split('/').map(encodeURIComponent).join('/')}`, { command: 'select', print: true });
  }
  pause() { return this.post('/api/job', { command: 'pause', action: 'pause' }); }
  resume() { return this.post('/api/job', { command: 'pause', action: 'resume' }); }
  cancel() { return this.post('/api/job', { command: 'cancel' }); }

  async autoCameraSourceAsync() {
    try {
      const st = await this.get('/api/settings');
      let url = st.webcam?.streamUrl || st.plugins?.classicwebcam?.stream;
      if (!url) return null;
      if (url.startsWith('/')) url = `http://${this.cfg.host}${url}`;
      return /^https?:/.test(url) ? url : null;
    } catch { return null; }
  }

  static async probe(cfg) {
    const d = new this(cfg);
    const v = await d.get('/api/version', 6000).catch((e) => { throw e.statusCode === 403 || e.statusCode === 401 ? new Error('OctoPrint rejected the API key. Create one in OctoPrint: Settings → Application Keys.') : e; });
    const p = await d.get('/api/printer', 6000).catch((e) => (e.statusCode === 409 ? null : Promise.reject(e)));
    return { ok: true, detail: `OctoPrint ${v.server}${p ? ` · printer ${p.state?.text || 'connected'}` : ' · no printer connected to OctoPrint yet'}` };
  }
}
