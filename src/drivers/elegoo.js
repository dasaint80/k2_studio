// Elegoo printers that speak SDCP v3 (Centauri Carbon; Elegoo's newer FDM printers).
//  * WebSocket ws://<host>:3030/websocket: status pushes on sdcp/status/<MainboardID>, commands on
//    sdcp/request/<MainboardID>. The MainboardID comes from UDP discovery ("M99999" to :3000).
//  * Uploads: HTTP POST :3030/uploadFile/upload in 1 MB chunks (with MD5 + UUID).
//  * Camera: MJPEG on :3031/video.
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import WebSocket from 'ws';
import { PrinterDriver, http } from './base.js';

// PrintInfo.Status (Centauri Carbon)
const PRINT = { 0: 'idle', 1: 'printing', 2: 'printing', 3: 'printing', 4: 'printing', 5: 'paused', 6: 'paused', 7: 'cancelled', 8: 'cancelled', 9: 'complete', 10: 'printing', 13: 'printing', 16: 'printing', 20: 'printing' };
const CMD = { status: 0, attributes: 1, start: 128, pause: 129, stop: 130, resume: 131, files: 258, deleteFiles: 259, light: 403 };

/** Ask the printer for its MainboardID (SDCP discovery). */
export function discover(host, timeout = 4000) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    const t = setTimeout(() => { sock.close(); reject(new Error(`no SDCP discovery reply from ${host}:3000`)); }, timeout);
    sock.on('message', (buf) => {
      try {
        const m = JSON.parse(buf.toString());
        clearTimeout(t); sock.close();
        resolve(m.Data || m);
      } catch {}
    });
    sock.on('error', (e) => { clearTimeout(t); sock.close(); reject(e); });
    sock.send(Buffer.from('M99999'), 3000, host);
  });
}

export class ElegooDriver extends PrinterDriver {
  static type = 'elegoo';
  static label = 'Elegoo (SDCP)';
  static examples = 'Elegoo Centauri Carbon and other Elegoo printers with SDCP v3 (port 3030). No login needed on the local network.';
  static tested = false;
  static fields = [
    { key: 'host', label: 'Printer address', placeholder: '192.168.1.90', required: true },
  ];

  constructor(cfg) {
    super(cfg);
    this.st = {};
    this.attrs = {};
    this.connected = false;
    this.pending = new Map(); // RequestID -> resolve
    this._backoff = 2000;
  }

  capabilities() { return { ...super.capabilities(), light: true }; }

  start() { this._stopped = false; this._connect(); }
  stop() { this._stopped = true; clearInterval(this._ping); this.ws?.close(); }

  async _connect() {
    if (this._stopped) return;
    try {
      if (!this.mainboard) { const d = await discover(this.cfg.host); this.mainboard = d.MainboardID; this.attrs = { ...this.attrs, ...d }; }
    } catch { return this._retry(); }
    const ws = new WebSocket(`ws://${this.cfg.host}:3030/websocket`, { handshakeTimeout: 8000 });
    this.ws = ws;
    ws.on('open', () => {
      this._backoff = 2000;
      this.send(CMD.attributes).catch(() => {});
      this.send(CMD.status).catch(() => {});
      clearInterval(this._ping);
      this._ping = setInterval(() => { if (ws.readyState === 1) ws.send('ping'); }, 10_000);
    });
    ws.on('message', (buf) => {
      const s = buf.toString();
      if (s === 'pong') return;
      let m;
      try { m = JSON.parse(s); } catch { return; }
      if (m.Status) { this.st = { ...this.st, ...m.Status }; this.connected = true; this._emit(); }
      if (m.Attributes) this.attrs = { ...this.attrs, ...m.Attributes };
      const rid = m.Data?.RequestID;
      if (rid && this.pending.has(rid)) { this.pending.get(rid)(m.Data.Data || {}); this.pending.delete(rid); }
    });
    ws.on('close', () => { clearInterval(this._ping); if (this.ws === ws) { this.connected = false; this._emit(); this._retry(); } });
    ws.on('error', () => {});
  }

  _retry() {
    if (this._stopped) return;
    setTimeout(() => this._connect(), this._backoff);
    this._backoff = Math.min(this._backoff * 2, 30_000);
  }

  /** Send an SDCP command; resolves with the response's Data (or {} after a timeout). */
  send(cmd, data = {}, timeout = 8000) {
    if (this.ws?.readyState !== 1 || !this.mainboard) return Promise.reject(Object.assign(new Error('not connected to the printer'), { statusCode: 502 }));
    const id = crypto.randomBytes(16).toString('hex');
    const msg = { Id: this.attrs.Id || '', Data: { Cmd: cmd, Data: data, RequestID: id, MainboardID: this.mainboard, TimeStamp: Math.floor(Date.now() / 1000), From: 1 }, Topic: `sdcp/request/${this.mainboard}` };
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      setTimeout(() => { if (this.pending.delete(id)) resolve({}); }, timeout);
      this.ws.send(JSON.stringify(msg));
    });
  }

  state() {
    const s = this.blank();
    if (!this.connected) return s;
    const st = this.st, pi = st.PrintInfo || {};
    const n = (v) => (v === undefined || v === null || Number.isNaN(Number(v)) ? null : Number(v));
    s.connected = true;
    const machine = Array.isArray(st.CurrentStatus) ? st.CurrentStatus[0] : st.CurrentStatus;
    s.status = n(machine) === 0 && !pi.Filename ? 'idle' : PRINT[pi.Status] || (n(machine) === 0 ? 'idle' : 'unknown');
    s.file = pi.Filename ? String(pi.Filename).split('/').pop() : null;
    s.printId = pi.TaskId || null;
    s.progress = n(pi.Progress);
    s.layer = n(pi.CurrentLayer);
    s.totalLayers = n(pi.TotalLayer);
    const cur = n(pi.CurrentTicks), tot = n(pi.TotalTicks);
    s.elapsedSec = cur;
    s.remainingSec = cur !== null && tot ? Math.max(0, tot - cur) : null;
    s.nozzle = { temp: n(st.TempOfNozzle), target: n(st.TempTargetNozzle) };
    s.bed = { temp: n(st.TempOfHotbed), target: n(st.TempTargetHotbed) };
    s.chamber = { temp: n(st.TempOfBox), target: n(st.TempTargetBox) };
    const f = st.CurrentFanSpeed || {};
    s.fans = { model: n(f.ModelFan), aux: n(f.AuxiliaryFan), case: n(f.BoxFan) };
    s.speed.feedPct = n(pi.PrintSpeedPct);
    if (st.LightStatus) s.light = !!st.LightStatus.SecondLight;
    s.hostname = this.attrs.Name || this.attrs.MachineName || this.cfg.host;
    s.model = this.attrs.MachineName || null;
    return s;
  }

  async listFiles() {
    const r = await this.send(CMD.files, { Url: '/local' });
    return (r.FileList || []).filter((f) => f.type !== 0 && /\.(gcode|g)$/i.test(f.name))
      .map((f) => ({ path: String(f.name).replace(/^\/local\//, ''), modified: f.CreateTime || 0, size: f.usedSize || 0 }));
  }
  async deleteFile(filename) { await this.send(CMD.deleteFiles, { FileList: [`/local/${filename}`], FolderList: [] }); }
  async startPrint(filename) {
    if (this.isBusy()) throw new Error('printer is busy');
    await this.send(CMD.start, { Filename: `/local/${filename}`, StartLayer: 0, Calibration_switch: 0, PrintPlatformType: 0, Tlp_Switch: 0 });
    return { ok: true };
  }
  async pause() { await this.send(CMD.pause); return { ok: true }; }
  async resume() { await this.send(CMD.resume); return { ok: true }; }
  async cancel() { await this.send(CMD.stop); return { ok: true }; }
  async setLight(on) { await this.send(CMD.light, { LightStatus: { SecondLight: !!on, RgbLight: [0, 0, 0] } }); return { ok: true }; }

  async upload(filename, buffer) {
    const md5 = crypto.createHash('md5').update(buffer).digest('hex');
    const uuid = crypto.randomUUID().replace(/-/g, '');
    const CHUNK = 1024 * 1024;
    for (let off = 0; off < buffer.length || off === 0; off += CHUNK) {
      const fd = new FormData();
      fd.append('S-File-MD5', md5);
      fd.append('Check', '1');
      fd.append('Offset', String(off));
      fd.append('Uuid', uuid);
      fd.append('TotalSize', String(buffer.length));
      fd.append('File', new Blob([buffer.subarray(off, off + CHUNK)]), filename);
      const r = await http(`http://${this.cfg.host}:3030/uploadFile/upload`, { method: 'POST', body: fd, timeout: 120_000 });
      if (r && typeof r === 'object' && r.success === false) throw new Error(`upload refused: ${r.messages?.[0]?.message || JSON.stringify(r).slice(0, 120)}`);
      if (buffer.length === 0) break;
    }
    return { ok: true };
  }

  autoCameraSource() { return `http://${this.cfg.host}:3031/video`; }

  static async probe(cfg) {
    const d = await discover(cfg.host, 5000).catch(() => null);
    if (!d) return { ok: false, detail: `No reply from ${cfg.host} on UDP 3000. Is it an Elegoo SDCP printer on this network?` };
    return { ok: true, detail: `${d.BrandName || 'Elegoo'} ${d.MachineName || ''} "${d.Name || ''}" · firmware ${d.FirmwareVersion || '?'} · SDCP ${d.ProtocolVersion || '?'}` };
  }
}
