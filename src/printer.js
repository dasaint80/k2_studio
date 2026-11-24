// Connection to a Creality K2 printer.
//  * Native Creality WebSocket (port 9999): pushes partial JSON state updates; we merge them.
//    {"method":"get","params":{"boxsInfo":1}} returns CFS slots (material, colour, remaining %).
//  * Moonraker HTTP (port 7125): file list, metadata, upload, start/pause/resume/cancel.
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

const NUM_KEYS = ['nozzleTemp', 'bedTemp0', 'realTimeFlow', 'realTimeSpeed', 'pressureAdvance'];

// "state" from the native socket. Best effort; also cross-checked with Moonraker print_stats.
const STATE_NAMES = { 0: 'idle', 1: 'printing', 2: 'finished', 3: 'error', 4: 'cancelled', 5: 'paused' };

export class K2Printer extends EventEmitter {
  constructor({ host, wsPort = 9999, moonrakerPort = 7125 }) {
    super();
    this.host = host;
    this.wsUrl = `ws://${host}:${wsPort}`;
    this.mr = `http://${host}:${moonrakerPort}`;
    this.raw = {};
    this.boxes = null;
    this.moonraker = {};
    this.connected = false;
    this.lastMessage = 0;
    this._backoff = 1000;
  }

  start() {
    this._connect();
    this._boxTimer = setInterval(() => this.requestBoxes(), 30_000);
    this._mrTimer = setInterval(() => this.pollMoonraker().catch(() => {}), 5_000);
    this._watchdog = setInterval(() => {
      // The K2 sends "ok" heartbeats; if nothing arrived for 30 s the socket is stale.
      if (this.ws && this.connected && Date.now() - this.lastMessage > 30_000) this.ws.terminate();
    }, 10_000);
    this.pollMoonraker().catch(() => {});
  }

  stop() {
    clearInterval(this._boxTimer); clearInterval(this._mrTimer); clearInterval(this._watchdog);
    this._stopped = true;
    this.ws?.close();
  }

  _connect() {
    const ws = new WebSocket(this.wsUrl, { handshakeTimeout: 8000 });
    this.ws = ws;
    ws.on('open', () => {
      this.connected = true;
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
      if (msg.boxsInfo) { this.boxes = msg.boxsInfo; }
      else if (msg.retMaterials) { return; }
      else Object.assign(this.raw, msg);
      this._emit();
    });
    // Keep-alive the way Creality Print does.
    const hb = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ ModeCode: 'heart_beat', msg: new Date().toISOString() }));
    }, 10_000);
    const onDown = () => {
      clearInterval(hb);
      if (this.ws !== ws) return;
      this.connected = false;
      this._emit();
      if (!this._stopped) {
        setTimeout(() => this._connect(), this._backoff);
        this._backoff = Math.min(this._backoff * 2, 30_000);
      }
    };
    ws.on('close', onDown);
    ws.on('error', () => {});
  }

  _send(obj) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
  }

  requestBoxes() { this._send({ method: 'get', params: { boxsInfo: 1 } }); }

  async pollMoonraker() {
    const q = 'print_stats&display_status&extruder&heater_bed&virtual_sdcard&webhooks';
    const r = await this.mrGet(`/printer/objects/query?${q}`);
    this.moonraker = r.status || {};
    this._emit();
  }

  _emit() {
    clearTimeout(this._emitTimer);
    // Coalesce bursts of partial updates into one event.
    this._emitTimer = setTimeout(() => this.emit('state', this.state()), 150);
  }

  /** Normalised snapshot for the UI and the alert engine. */
  state() {
    const r = this.raw;
    const ps = this.moonraker.print_stats || {};
    const num = (k) => (r[k] === undefined ? null : Number(r[k]));
    const status = ps.state || STATE_NAMES[r.state] || (r.state === undefined ? 'unknown' : `state ${r.state}`);
    const file = (r.printFileName || ps.filename || '').split('/').pop() || null;
    return {
      connected: this.connected,
      moonrakerOk: !!this.moonraker.print_stats,
      updatedAt: this.lastMessage,
      hostname: r.hostname || null,
      model: r.model || null,
      status,
      file,
      printId: r.printId || null,
      progress: num('printProgress'),
      layer: num('layer'),
      totalLayers: num('TotalLayer'),
      elapsedSec: num('printJobTime'),
      remainingSec: num('printLeftTime'),
      startedAt: r.printStartTime ? r.printStartTime * 1000 : null,
      usedMaterialMm: num('usedMaterialLength'),
      nozzle: { temp: num('nozzleTemp'), target: num('targetNozzleTemp'), max: num('maxNozzleTemp') },
      bed: { temp: num('bedTemp0'), target: num('targetBedTemp0'), max: num('maxBedTemp') },
      chamber: { temp: num('boxTemp'), target: num('targetBoxTemp'), max: num('maxBoxTemp') },
      fans: { model: num('modelFanPct'), aux: num('auxiliaryFanPct'), case: num('caseFanPct') },
      speed: { mode: num('speedMode'), feedPct: num('curFeedratePct'), flowPct: num('curFlowratePct'), mmPerSec: num('realTimeSpeed'), flow: num('realTimeFlow') },
      position: r.curPosition || null,
      light: r.lightSw === undefined ? null : !!r.lightSw,
      ai: { enabled: !!r.aiSw, pauseOnDetect: !!r.aiPausePrint },
      error: r.err && r.err.errcode ? { code: r.err.errcode, key: r.err.key, message: r.err.value } : null,
      cfsConnected: !!r.cfsConnect,
      boxes: normaliseBoxes(this.boxes),
    };
  }

  // ---- Moonraker -------------------------------------------------------
  async mrGet(p) {
    const res = await fetch(this.mr + p, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`Moonraker ${p}: HTTP ${res.status}`);
    return (await res.json()).result;
  }

  async mrPost(p, body) {
    const res = await fetch(this.mr + p, {
      method: 'POST', body: body ? JSON.stringify(body) : undefined,
      headers: body ? { 'Content-Type': 'application/json' } : {}, signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`Moonraker ${p}: HTTP ${res.status} ${await res.text()}`);
    return (await res.json()).result;
  }

  listFiles() { return this.mrGet('/server/files/list?root=gcodes'); }
  metadata(filename) { return this.mrGet(`/server/files/metadata?filename=${encodeURIComponent(filename)}`); }
  thumbnailUrl(relPath) { return `${this.mr}/server/files/gcodes/${relPath.split('/').map(encodeURIComponent).join('/')}`; }

  async upload(filename, buffer) {
    const fd = new FormData();
    fd.append('root', 'gcodes');
    fd.append('file', new Blob([buffer]), filename);
    const res = await fetch(`${this.mr}/server/files/upload`, { method: 'POST', body: fd, signal: AbortSignal.timeout(300_000) });
    if (!res.ok) throw new Error(`upload failed: HTTP ${res.status} ${await res.text()}`);
    return res.json();
  }

  /** Read-only: every file under Moonraker's "config" root (printer.cfg, macros, moonraker.conf...). */
  async configFiles() {
    const list = await this.mrGet('/server/files/list?root=config');
    const out = {};
    for (const f of list) {
      if (f.size > 20 * 1024 * 1024) continue;
      const res = await fetch(`${this.mr}/server/files/config/${f.path.split('/').map(encodeURIComponent).join('/')}`, { signal: AbortSignal.timeout(30_000) });
      if (res.ok) out[f.path] = new Uint8Array(await res.arrayBuffer());
    }
    return out;
  }

  async deleteFile(filename) {
    const res = await fetch(`${this.mr}/server/files/gcodes/${encodeURIComponent(filename)}`, { method: 'DELETE', signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`delete failed: HTTP ${res.status}`);
  }

  isBusy() {
    const s = this.state().status;
    return s === 'printing' || s === 'paused';
  }

  startPrint(filename) {
    if (this.isBusy()) throw new Error('printer is busy');
    return this.mrPost(`/printer/print/start?filename=${encodeURIComponent(filename)}`);
  }
  pause() { return this.mrPost('/printer/print/pause'); }
  resume() { return this.mrPost('/printer/print/resume'); }
  cancel() { return this.mrPost('/printer/print/cancel'); }
  setLight(on) { this._send({ method: 'set', params: { lightSw: on ? 1 : 0 } }); }

  /** Full reboot of the printer's computer (OpenWrt) via Moonraker. Offline for ~1 min. */
  rebootHost() {
    if (this.isBusy()) throw new Error('printer is busy');
    return this.mrPost('/machine/reboot');
  }
  /** Klipper FIRMWARE_RESTART: restarts Klipper and the MCUs (clears most errors). */
  firmwareRestart() {
    if (this.isBusy()) throw new Error('printer is busy');
    return this.mrPost('/printer/firmware_restart');
  }
}

/** CFS boxes -> [{id, kind, name, humidity, temp, slots:[{slot, label, type, name, vendor, color, percent, rfid, loaded, active}]}] */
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
  // The K2 reports 7-digit colours like "#0000000" (leading digit is alpha/index); keep the last 6.
  const hex = c.replace('#', '');
  return '#' + (hex.length > 6 ? hex.slice(-6) : hex.padStart(6, '0'));
}
