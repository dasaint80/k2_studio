// Common interface every printer driver implements. The server, alerts, spools and apps only
// ever talk to this interface, so adding a brand means adding one driver file.
//
// state() returns one normalised shape (missing values are null):
//   { id, name, type, connected, status, file, printId, progress, layer, totalLayers,
//     elapsedSec, remainingSec, usedMaterialMm, nozzle{temp,target}, bed{temp,target},
//     chamber{temp,target}, fans{model,aux,case}, speed{mmPerSec,feedPct,flowPct,flow},
//     light, error{code,message}, boxes[] (multi-material units), hostname, model }
// status is one of: idle | printing | paused | complete | cancelled | error | offline | unknown
import { EventEmitter } from 'node:events';

export const BUSY = new Set(['printing', 'paused']);

export class PrinterDriver extends EventEmitter {
  /** @param {{id:string,name:string,type:string,host:string}} cfg */
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.id = cfg.id;
    this.name = cfg.name || cfg.id;
    this.type = cfg.type;
  }

  /** What this driver can do; the apps hide buttons that aren't supported. */
  capabilities() {
    return { files: true, upload: true, start: true, pause: true, resume: true, cancel: true, light: false, firmwareRestart: false, configFiles: false, boxes: false };
  }

  start() {}
  stop() {}

  blank() {
    const t = { temp: null, target: null };
    return {
      id: this.id, name: this.name, type: this.type, connected: false, status: 'offline', file: null, printId: null,
      progress: null, layer: null, totalLayers: null, elapsedSec: null, remainingSec: null, usedMaterialMm: null,
      nozzle: { ...t }, bed: { ...t }, chamber: { ...t }, fans: { model: null, aux: null, case: null },
      speed: { mmPerSec: null, feedPct: null, flowPct: null, flow: null }, light: null, error: null,
      boxes: [], hostname: null, model: null, ai: null, cfsConnected: false, moonrakerOk: false,
    };
  }

  state() { return this.blank(); }

  isBusy() { return BUSY.has(this.state().status); }

  /** Coalesce bursts of updates into one 'state' event. */
  _emit() {
    clearTimeout(this._emitTimer);
    this._emitTimer = setTimeout(() => this.emit('state', this.state()), 150);
  }

  /**
   * go2rtc source for this printer's camera, or null. A camera URL in the printer's settings wins;
   * otherwise the driver's own guess (autoCameraSource / autoCameraSourceAsync).
   */
  async cameraSource() {
    const c = this.cfg.camera;
    if (c?.mode === 'none') return null;
    if (c?.mode === 'url' && c.url) return c.url;
    if (this.autoCameraSource) return this.autoCameraSource();
    if (this.autoCameraSourceAsync) return this.autoCameraSourceAsync();
    return null;
  }

  notSupported(what) { const e = new Error(`${what} isn't supported for ${this.type} printers`); e.statusCode = 501; throw e; }
  async listFiles() { return []; }
  async metadata(filename) { return { filename }; }
  /** URL K2 Studio can GET (with Range) to read a file's header/thumbnails, or null. */
  fileUrl() { return null; }
  /** Extra headers for fetching fileUrl() (e.g. API keys). */
  fileHeaders() { return {}; }
  async upload() { this.notSupported('Uploading'); }
  async deleteFile() { this.notSupported('Deleting files'); }
  async startPrint() { this.notSupported('Starting prints'); }
  async pause() { this.notSupported('Pause'); }
  async resume() { this.notSupported('Resume'); }
  async cancel() { this.notSupported('Cancel'); }
  async setLight() { this.notSupported('The light'); }
  async firmwareRestart() { this.notSupported('Firmware restart'); }
  async configFiles() { this.notSupported('Printer config download'); }

  /** Quick connection test used by "Add printer". Return { ok, detail }. */
  static async probe() { return { ok: false, detail: 'not implemented' }; }
}

/** fetch with a timeout and JSON result; throws with the server's message on HTTP errors. */
export async function http(url, { method = 'GET', headers = {}, body, timeout = 8000, json = true } = {}) {
  const res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeout) });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const e = new Error(`${method} ${url.replace(/\?.*/, '')}: HTTP ${res.status} ${text.slice(0, 200)}`);
    e.statusCode = res.status >= 500 ? 502 : res.status;
    throw e;
  }
  if (!json) return res;
  const ct = res.headers.get('content-type') || '';
  return ct.includes('json') ? res.json() : res.text();
}
