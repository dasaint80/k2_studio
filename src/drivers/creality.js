// Creality OS printers (K2 / K2 Plus / K2 Pro, K1 / K1C / K1 Max, Hi, Ender-3 V3 / KE):
// Moonraker for files and control (inherited), plus Creality's native WebSocket on port 9999
// for richer live data: time left, AI camera, CFS spool slots, light, Creality error codes.
// Camera: Creality WebRTC on :8000, relayed by go2rtc (see README).
import WebSocket from 'ws';
import { MoonrakerDriver } from './moonraker.js';

const NATIVE_STATE = { 0: 'idle', 1: 'printing', 2: 'complete', 3: 'error', 4: 'cancelled', 5: 'paused' };

export class CrealityDriver extends MoonrakerDriver {
  static type = 'creality';
  static label = 'Creality OS (K1 / K2 / Hi / Ender-3 V3)';
  static examples = 'Creality K2, K2 Plus, K2 Pro, K1, K1C, K1 Max, Hi, Ender-3 V3 / KE: stock firmware, root not needed';
  static tested = true;
  static fields = [
    { key: 'host', label: 'Printer address', placeholder: '192.168.1.50', required: true },
  ];

  constructor(cfg) {
    super({ ...cfg, port: cfg.moonrakerPort || cfg.port || 7125 });
    this.wsUrl = `ws://${cfg.host}:${cfg.wsPort || 9999}`;
    this.raw = {};
    this.boxes = null;
    this.wsConnected = false;
    this.lastMessage = 0;
    this._backoff = 1000;
  }

  /** The K2 camera stamps frames ~1 ms apart; the camera proxy re-times them (src/camera.js). */
  retimeCamera = true;

  capabilities() { return { ...super.capabilities(), light: true, boxes: true }; }

  start() {
    super.start();
    this._wsStopped = false;
    this._connect();
    this._boxTimer = setInterval(() => this.requestBoxes(), 30_000);
    this._watchdog = setInterval(() => {
      // The printer sends "ok" heartbeats; if nothing arrived for 30 s the socket is stale.
      if (this.ws && this.wsConnected && Date.now() - this.lastMessage > 30_000) this.ws.terminate();
    }, 10_000);
  }

  stop() {
    super.stop();
    clearInterval(this._boxTimer); clearInterval(this._watchdog);
    this._wsStopped = true;
    this.ws?.close();
  }

  _connect() {
    const ws = new WebSocket(this.wsUrl, { handshakeTimeout: 8000 });
    this.ws = ws;
    ws.on('open', () => {
      this.wsConnected = true;
      this._backoff = 1000;
      this.lastMessage = Date.now();
      this.requestBoxes();
      this._emit();
    });
    ws.on('message', (buf) => {
      this.lastMessage = Date.now();
      const s = buf.toString();
      if (s === 'ok') return;
      let msg;
      try { msg = JSON.parse(s); } catch { return; }
      if (msg.boxsInfo) this.boxes = msg.boxsInfo;
      else if (msg.retMaterials) return;
      else Object.assign(this.raw, msg);
      this._emit();
    });
    const hb = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ ModeCode: 'heart_beat', msg: new Date().toISOString() }));
    }, 10_000);
    ws.on('close', () => {
      clearInterval(hb);
      if (this.ws !== ws) return;
      this.wsConnected = false;
      this._emit();
      if (!this._wsStopped) {
        setTimeout(() => this._connect(), this._backoff);
        this._backoff = Math.min(this._backoff * 2, 30_000);
      }
    });
    ws.on('error', () => {});
  }

  _send(obj) { if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj)); }
  requestBoxes() { this._send({ method: 'get', params: { boxsInfo: 1 } }); }

  state() {
    const s = super.state();
    const r = this.raw;
    if (!this.wsConnected) return s;
    const num = (k) => (r[k] === undefined ? null : Number(r[k]));
    s.connected = true;
    if (!this.connected) s.status = NATIVE_STATE[r.state] || 'unknown'; // Moonraker down: use native state
    s.file = (r.printFileName || '').split('/').pop() || s.file;
    s.printId = r.printId || s.printId;
    s.progress = num('printProgress') ?? s.progress;
    s.layer = num('layer') ?? s.layer;
    s.totalLayers = num('TotalLayer') ?? s.totalLayers;
    s.elapsedSec = num('printJobTime') ?? s.elapsedSec;
    s.remainingSec = num('printLeftTime') ?? s.remainingSec;
    s.startedAt = r.printStartTime ? r.printStartTime * 1000 : null;
    s.usedMaterialMm = num('usedMaterialLength') ?? s.usedMaterialMm;
    s.nozzle = { temp: num('nozzleTemp') ?? s.nozzle.temp, target: num('targetNozzleTemp') ?? s.nozzle.target, max: num('maxNozzleTemp') };
    s.bed = { temp: num('bedTemp0') ?? s.bed.temp, target: num('targetBedTemp0') ?? s.bed.target, max: num('maxBedTemp') };
    s.chamber = { temp: num('boxTemp'), target: num('targetBoxTemp'), max: num('maxBoxTemp') };
    s.fans = { model: num('modelFanPct'), aux: num('auxiliaryFanPct'), case: num('caseFanPct') };
    s.speed = { mode: num('speedMode'), feedPct: num('curFeedratePct'), flowPct: num('curFlowratePct'), mmPerSec: num('realTimeSpeed'), flow: num('realTimeFlow') };
    s.position = r.curPosition || null;
    s.light = r.lightSw === undefined ? null : !!r.lightSw;
    s.ai = { enabled: !!r.aiSw, pauseOnDetect: !!r.aiPausePrint };
    if (r.err && r.err.errcode) s.error = { code: r.err.errcode, key: r.err.key, message: r.err.value };
    s.cfsConnected = !!r.cfsConnect;
    s.boxes = normaliseBoxes(this.boxes);
    s.hostname = r.hostname || s.hostname;
    s.model = r.model || null;
    s.updatedAt = this.lastMessage;
    return s;
  }

  setLight(on) { this._send({ method: 'set', params: { lightSw: on ? 1 : 0 } }); return { ok: true }; }

  autoCameraSource() { return `webrtc:http://${this.cfg.host}:8000/call/webrtc_local#format=creality`; }

  static async probe(cfg) {
    const base = await super.probe({ ...cfg, port: 7125 });
    const ws = await new Promise((resolve) => {
      const s = new WebSocket(`ws://${cfg.host}:9999`, { handshakeTimeout: 5000 });
      const t = setTimeout(() => { s.terminate(); resolve(null); }, 6000);
      s.on('message', (b) => { try { const m = JSON.parse(b.toString()); if (m.model || m.hostname) { clearTimeout(t); s.close(); resolve(m); } } catch {} });
      s.on('error', () => { clearTimeout(t); resolve(null); });
    });
    return { ok: true, detail: ws ? `Creality ${ws.model || ''} "${ws.hostname || ''}" · ${base.detail}` : `${base.detail} (no Creality socket on :9999, so add it as a Klipper printer)` };
  }
}

/** CFS boxes -> [{id, kind, name, humidity, temp, slots:[{key, label, type, name, vendor, color, percent, rfid, loaded, active}]}] */
export function normaliseBoxes(info) {
  if (!info?.materialBoxs) return [];
  return info.materialBoxs.map((b) => {
    const kind = b.type === 1 ? 'spool' : 'cfs';
    return {
      id: b.id,
      kind,
      name: kind === 'spool' ? 'External spool' : `CFS ${b.id}`,
      sn: b.sn || null,
      humidity: b.humidity ?? null,
      temp: b.temp ?? null,
      slots: (b.materials || []).map((m) => ({
        key: `${b.id}-${m.id}`,
        box: b.id,
        slot: m.id,
        label: kind === 'spool' ? 'Ext' : `${b.id}${'ABCD'[m.id] || m.id}`,
        loaded: m.state === 1,
        active: m.selected === 1,
        type: m.type || null,
        name: m.name || null,
        vendor: m.vendor || null,
        color: normaliseColor(m.color),
        percent: m.state === 1 ? m.percent ?? null : null,
        rfid: m.rfid || null,
        minTemp: m.minTemp || null,
        maxTemp: m.maxTemp || null,
      })),
    };
  });
}

function normaliseColor(c) {
  if (!c) return null;
  // Creality reports 7-digit colours like "#0000000" (leading digit is alpha/index); keep the last 6.
  const hex = c.replace('#', '');
  return '#' + (hex.length > 6 ? hex.slice(-6) : hex.padStart(6, '0'));
}
