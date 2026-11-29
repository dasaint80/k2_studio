// Generic Klipper printer through Moonraker's HTTP API (port 7125, or 80 behind Mainsail/Fluidd).
// Works for Voron, RatRig, Sovol SV06/07/08, Elegoo Neptune 4, Qidi, Creality K1/Ender-3 V3 with
// Moonraker, Anycubic Kobra (Kobra-Klipper), Snapmaker U1 and most DIY Klipper machines.
import { PrinterDriver, http } from './base.js';

const STATUS = { standby: 'idle', printing: 'printing', paused: 'paused', complete: 'complete', cancelled: 'cancelled', error: 'error' };

export class MoonrakerDriver extends PrinterDriver {
  static type = 'moonraker';
  static label = 'Klipper (Moonraker)';
  static examples = 'Voron, RatRig, Sovol SV06/SV08, Elegoo Neptune 4, Qidi, Creality K1 / Ender-3 V3 (rooted), Snapmaker U1, any Klipper printer';
  static tested = true;
  static fields = [
    { key: 'host', label: 'Printer address', placeholder: '192.168.1.50', required: true },
    { key: 'port', label: 'Moonraker port', placeholder: '7125', type: 'number' },
    { key: 'apiKey', label: 'Moonraker API key (only if authorization is on)', secret: true },
  ];

  constructor(cfg) {
    super(cfg);
    this.mr = `http://${cfg.host}:${cfg.port || cfg.moonrakerPort || 7125}`;
    this.status = {};
    this.objects = null;
    this.connected = false;
    this.metaCache = new Map();
    this.webcams = null;
  }

  headers(extra = {}) { return this.cfg.apiKey ? { 'X-Api-Key': this.cfg.apiKey, ...extra } : extra; }
  async mrGet(p, timeout = 8000) { return (await http(this.mr + p, { headers: this.headers(), timeout })).result; }
  async mrPost(p, body, timeout = 15000) {
    return (await http(this.mr + p, { method: 'POST', headers: this.headers(body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined, timeout })).result;
  }

  capabilities() {
    return { ...super.capabilities(), light: !!this.lightObj, firmwareRestart: true, configFiles: true };
  }

  start() {
    this._stopped = false;
    const loop = async () => {
      if (this._stopped) return;
      try { await this.poll(); } catch { if (this.connected) { this.connected = false; this._emit(); } }
      this._timer = setTimeout(loop, this.connected ? 2000 : 8000);
    };
    loop();
  }

  stop() { this._stopped = true; clearTimeout(this._timer); }

  /** Pick the objects worth polling once: chamber sensor and a light, if the printer has them. */
  async discover() {
    const { objects } = await this.mrGet('/printer/objects/list');
    const base = ['print_stats', 'display_status', 'virtual_sdcard', 'extruder', 'heater_bed', 'toolhead', 'motion_report', 'webhooks', 'gcode_move'];
    // Part-cooling fan: standard [fan], or a [fan_generic] named like part/model/cooling.
    this.fanObj = objects.includes('fan') ? 'fan' : objects.find((o) => /^fan_generic .*(part|model|cooling)/i.test(o)) || null;
    const chamber = objects.find((o) => /^(temperature_sensor|heater_generic|temperature_fan) .*chamber/i.test(o));
    const light = objects.find((o) => /^(output_pin|led|neopixel|dotstar|pca9632) .*(light|lamp|led|caselight|chamber)/i.test(o));
    this.chamberObj = chamber || null;
    this.lightObj = light || null;
    this.objects = [...base.filter((o) => objects.includes(o)), ...[chamber, light, this.fanObj].filter(Boolean)];
  }

  async poll() {
    if (!this.objects) await this.discover();
    const r = await this.mrGet(`/printer/objects/query?${this.objects.map(encodeURIComponent).join('&')}`, 6000);
    this.status = r.status || {};
    this.connected = true;
    const file = this.status.print_stats?.filename;
    if (file && !this.metaCache.has(file)) {
      this.metaCache.set(file, null);
      this.metadata(file).then((m) => this.metaCache.set(file, m)).catch(() => this.metaCache.delete(file));
    }
    this._emit();
  }

  state() {
    const s = this.blank();
    if (!this.connected) return s;
    const st = this.status, ps = st.print_stats || {}, wh = st.webhooks || {};
    const n = (v) => (v === undefined || v === null || Number.isNaN(Number(v)) ? null : Number(v));
    s.connected = true;
    s.moonrakerOk = true;
    s.status = wh.state && wh.state !== 'ready' ? (wh.state === 'startup' ? 'unknown' : 'error') : STATUS[ps.state] || 'unknown';
    if (s.status === 'error') s.error = { code: wh.state || ps.state, message: wh.state_message || ps.message || null };
    s.file = ps.filename || null;
    const progress = n(st.virtual_sdcard?.progress) ?? n(st.display_status?.progress);
    s.progress = progress === null ? null : Math.round(progress * 100);
    s.layer = n(ps.info?.current_layer);
    s.totalLayers = n(ps.info?.total_layer);
    s.elapsedSec = n(ps.print_duration);
    const meta = s.file ? this.metaCache.get(s.file) : null;
    if (s.status === 'printing' || s.status === 'paused') {
      if (meta?.estimated_time && s.elapsedSec !== null) s.remainingSec = Math.max(0, Math.round(meta.estimated_time - s.elapsedSec));
      else if (progress > 0.01 && s.elapsedSec) s.remainingSec = Math.round(s.elapsedSec / progress - s.elapsedSec);
      const started = Date.now() - (n(ps.total_duration) || 0) * 1000;
      s.printId = `${s.file}:${Math.round(started / 60000)}`;
    }
    s.usedMaterialMm = n(ps.filament_used);
    s.nozzle = { temp: n(st.extruder?.temperature), target: n(st.extruder?.target) };
    s.bed = { temp: n(st.heater_bed?.temperature), target: n(st.heater_bed?.target) };
    if (this.chamberObj) s.chamber = { temp: n(st[this.chamberObj]?.temperature), target: n(st[this.chamberObj]?.target) };
    s.fans.model = this.fanObj && st[this.fanObj] ? Math.round((st[this.fanObj].speed || 0) * 100) : null;
    s.speed = {
      mmPerSec: n(st.motion_report?.live_velocity),
      feedPct: st.gcode_move ? Math.round(st.gcode_move.speed_factor * 100) : null,
      flowPct: st.gcode_move ? Math.round(st.gcode_move.extrude_factor * 100) : null,
      flow: n(st.motion_report?.live_extruder_velocity) !== null ? Math.round(st.motion_report.live_extruder_velocity * 2.405 * 10) / 10 : null,
    };
    if (this.lightObj) {
      const l = st[this.lightObj] || {};
      s.light = l.value !== undefined ? l.value > 0 : Array.isArray(l.color_data) ? l.color_data.some((c) => c.some((x) => x > 0)) : null;
    }
    s.hostname = this.cfg.host;
    return s;
  }

  // ---- files & control ----------------------------------------------------
  async listFiles() {
    const files = await this.mrGet('/server/files/list?root=gcodes');
    return files.filter((f) => /\.(gcode|g|gco|bgcode)$/i.test(f.path)).sort((a, b) => b.modified - a.modified);
  }
  metadata(filename) { return this.mrGet(`/server/files/metadata?filename=${encodeURIComponent(filename)}`); }
  fileUrl(relPath) { return `${this.mr}/server/files/gcodes/${relPath.split('/').map(encodeURIComponent).join('/')}`; }
  fileHeaders() { return this.headers(); }

  async upload(filename, buffer) {
    const fd = new FormData();
    fd.append('root', 'gcodes');
    fd.append('file', new Blob([buffer]), filename);
    return http(`${this.mr}/server/files/upload`, { method: 'POST', headers: this.headers(), body: fd, timeout: 300_000 });
  }
  async deleteFile(filename) {
    await http(`${this.mr}/server/files/gcodes/${encodeURIComponent(filename)}`, { method: 'DELETE', headers: this.headers(), timeout: 15000 });
  }
  startPrint(filename) {
    if (this.isBusy()) throw new Error('printer is busy');
    return this.mrPost(`/printer/print/start?filename=${encodeURIComponent(filename)}`);
  }
  pause() { return this.mrPost('/printer/print/pause'); }
  resume() { return this.mrPost('/printer/print/resume'); }
  cancel() { return this.mrPost('/printer/print/cancel'); }
  gcode(script) { return this.mrPost(`/printer/gcode/script?script=${encodeURIComponent(script)}`); }
  setLight(on) {
    if (!this.lightObj) this.notSupported('The light');
    const [kind, name] = this.lightObj.split(' ');
    return this.gcode(kind === 'output_pin' ? `SET_PIN PIN=${name} VALUE=${on ? 1 : 0}` : `SET_LED LED=${name} WHITE=${on ? 1 : 0} SYNC=0 TRANSMIT=1`);
  }
  firmwareRestart() {
    if (this.isBusy()) throw new Error('printer is busy');
    return this.mrPost('/printer/firmware_restart');
  }
  async configFiles() {
    const list = await this.mrGet('/server/files/list?root=config');
    const out = {};
    for (const f of list) {
      if (f.size > 20 * 1024 * 1024) continue;
      const res = await http(`${this.mr}/server/files/config/${f.path.split('/').map(encodeURIComponent).join('/')}`, { headers: this.headers(), timeout: 30000, json: false }).catch(() => null);
      if (res) out[f.path] = new Uint8Array(await res.arrayBuffer());
    }
    return out;
  }

  /** First webcam Moonraker knows about (Mainsail/Fluidd/crowsnest), as an MJPEG URL for go2rtc. */
  async autoCameraSourceAsync() {
    try {
      const { webcams } = await this.mrGet('/server/webcams/list');
      const cam = (webcams || []).find((w) => w.enabled !== false);
      if (!cam?.stream_url) return null;
      let url = cam.stream_url;
      if (url.startsWith('/')) url = `http://${this.cfg.host}${url}`;
      else if (!/^\w+:\/\//.test(url)) url = `http://${this.cfg.host}/${url}`;
      return /mjpeg|action=stream|\.mjpg|stream/i.test(`${cam.service} ${url}`) ? url : null;
    } catch { return null; }
  }

  static async probe(cfg) {
    const d = new this(cfg);
    const info = await d.mrGet('/printer/info', 6000);
    return { ok: true, detail: `Klipper ${info.state} on ${info.hostname}${info.software_version ? ` (${String(info.software_version).slice(0, 24)})` : ''}` };
  }
}
