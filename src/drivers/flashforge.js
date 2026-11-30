// Flashforge Adventurer 5M / 5M Pro (and AD5X) with LAN-only mode enabled.
// HTTP API on :8898; every call carries the printer's serial number and "check code"
// (shown on the printer when LAN-only mode is turned on). Camera: MJPEG on :8080.
import { PrinterDriver, http } from './base.js';

const STATUS = { ready: 'idle', busy: 'idle', calibrate_doing: 'idle', heating: 'printing', printing: 'printing', pausing: 'paused', paused: 'paused', cancel: 'cancelled', completed: 'complete', error: 'error' };

export class FlashforgeDriver extends PrinterDriver {
  static type = 'flashforge';
  static label = 'Flashforge (Adventurer 5M / AD5X)';
  static examples = 'Flashforge Adventurer 5M, 5M Pro, AD5X. On the printer: Settings → Network → LAN-only mode; note the serial number and check code.';
  static tested = false;
  static fields = [
    { key: 'host', label: 'Printer address', placeholder: '192.168.1.95', required: true },
    { key: 'serial', label: 'Serial number', placeholder: 'SNMMxxxxxxx', required: true },
    { key: 'checkCode', label: 'Check code (LAN-only mode)', secret: true, required: true },
  ];

  constructor(cfg) {
    super(cfg);
    this.base = `http://${cfg.host}:8898`;
    this.d = null;
    this.connected = false;
  }

  capabilities() { return { ...super.capabilities(), light: true }; }

  auth(extra = {}) { return { serialNumber: this.cfg.serial, checkCode: this.cfg.checkCode, ...extra }; }
  async call(path, body = {}, timeout = 10000) {
    const r = await http(this.base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(this.auth(body)), timeout });
    const j = typeof r === 'string' ? JSON.parse(r) : r;
    if (j.code !== undefined && j.code !== 0) throw Object.assign(new Error(`Flashforge ${path}: ${j.message || `code ${j.code}`}`), { statusCode: j.code === 1 ? 401 : 502 });
    return j;
  }

  start() {
    this._stopped = false;
    const loop = async () => {
      if (this._stopped) return;
      try { this.d = (await this.call('/detail')).detail || {}; this.connected = true; } catch { this.connected = false; }
      this._emit();
      this._timer = setTimeout(loop, this.connected ? 3000 : 8000);
    };
    loop();
  }
  stop() { this._stopped = true; clearTimeout(this._timer); }

  state() {
    const s = this.blank();
    if (!this.connected || !this.d) return s;
    const d = this.d;
    const n = (v) => (v === undefined || v === null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
    s.connected = true;
    s.status = STATUS[d.status] || 'unknown';
    if (d.status === 'error' || (d.errorCode && d.errorCode !== '0')) s.error = { code: d.errorCode || 'error', message: null };
    s.file = d.printFileName || null;
    s.progress = n(d.printProgress) !== null ? Math.round(n(d.printProgress) * 100) : null;
    s.layer = n(d.printLayer);
    s.totalLayers = n(d.targetPrintLayer);
    s.elapsedSec = n(d.printDuration);
    s.remainingSec = n(d.estimatedTime);
    if (s.status === 'printing' || s.status === 'paused') s.printId = `${s.file}:${Math.round((Date.now() - (s.elapsedSec || 0) * 1000) / 60000)}`;
    s.nozzle = { temp: n(d.rightTemp ?? d.leftTemp), target: n(d.rightTargetTemp ?? d.leftTargetTemp) };
    s.bed = { temp: n(d.platTemp), target: n(d.platTargetTemp) };
    if (d.chamberTemp !== undefined) s.chamber = { temp: n(d.chamberTemp), target: n(d.chamberTargetTemp) };
    s.fans.model = n(d.coolingFanSpeed);
    s.light = d.lightStatus === undefined ? null : d.lightStatus === 'open';
    s.usedMaterialMm = n(d.estimatedRightLen) && s.progress !== null ? Math.round(n(d.estimatedRightLen) * s.progress / 100) : null;
    s.hostname = d.name || this.cfg.host;
    s.model = d.firmwareVersion ? `Flashforge ${d.firmwareVersion}` : null;
    return s;
  }

  async listFiles() {
    const r = await this.call('/gcodeList');
    const list = r.gcodeListDetail || (r.gcodeList || []).map((name) => ({ gcodeFileName: name }));
    return list.map((f) => ({ path: f.gcodeFileName || f.fileName || f, modified: f.printingTime || 0, size: f.totalFilamentWeight || 0 }));
  }
  async startPrint(filename) {
    if (this.isBusy()) throw new Error('printer is busy');
    await this.call('/printGcode', { fileName: filename, levelingBeforePrint: true });
    return { ok: true };
  }
  _job(action) { return this.call('/control', { payload: { cmd: 'jobCtl_cmd', args: { jobID: '', action } } }); }
  pause() { return this._job('pause'); }
  resume() { return this._job('continue'); }
  cancel() { return this._job('cancel'); }
  setLight(on) { return this.call('/control', { payload: { cmd: 'lightControl_cmd', args: { status: on ? 'open' : 'close' } } }); }

  async upload(filename, buffer) {
    const fd = new FormData();
    fd.append('gcodeFile', new Blob([buffer]), filename);
    await http(`${this.base}/uploadGcode`, {
      method: 'POST', body: fd, timeout: 300_000,
      headers: { serialNumber: this.cfg.serial, checkCode: this.cfg.checkCode, fileSize: String(buffer.length), printNow: 'false', levelingBeforePrint: 'true' },
    });
    return { ok: true };
  }

  autoCameraSource() { return this.d?.cameraStreamUrl || `http://${this.cfg.host}:8080/?action=stream`; }

  static async probe(cfg) {
    const d = new this(cfg);
    const r = await d.call('/detail', {}, 6000);
    const x = r.detail || {};
    return { ok: true, detail: `Flashforge "${x.name || cfg.host}" · firmware ${x.firmwareVersion || '?'} · ${x.status || 'connected'}` };
  }
}
