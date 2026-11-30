// Bambu Lab printers (X1 / X1C / X1E, P1P / P1S, A1 / A1 mini, H2D) over the local network.
//  * MQTT over TLS on :8883 (user "bblp", password = the printer's LAN access code) for live
//    status and control; reports arrive on device/<serial>/report, commands go to .../request.
//  * FTPS (implicit TLS, :990, same login) for the SD card / internal storage.
//  * Bambu prints sliced project files (.gcode.3mf with Metadata/plate_1.gcode inside); K2 Studio
//    asks OrcaSlicer for one when slicing for a Bambu printer (wantsProjectFile).
// Recent firmware only allows third-party control with "LAN Only" + "Developer Mode" enabled.
import mqtt from 'mqtt';
import { Client as FtpClient } from 'basic-ftp';
import { Readable } from 'node:stream';
import { PrinterDriver } from './base.js';

const STATE = { IDLE: 'idle', RUNNING: 'printing', PREPARE: 'printing', SLICING: 'printing', PAUSE: 'paused', FINISH: 'complete', FAILED: 'error' };
const CANCELLED_CODE = 50348044; // print_error when the user stopped the print

export class BambuDriver extends PrinterDriver {
  static type = 'bambu';
  static label = 'Bambu Lab (LAN)';
  static examples = 'Bambu Lab X1 / X1C / X1E, P1P / P1S, A1 / A1 mini, H2D. On the printer: enable LAN Only + Developer Mode, then copy the IP, serial number and access code from its network settings.';
  static tested = false;
  static wantsProjectFile = true;
  static fields = [
    { key: 'host', label: 'Printer address', placeholder: '192.168.1.80', required: true },
    { key: 'serial', label: 'Serial number', placeholder: '01P00A123456789', required: true },
    { key: 'accessCode', label: 'LAN access code', secret: true, required: true },
  ];

  constructor(cfg) {
    super(cfg);
    this.p = {};          // merged "print" report
    this.connected = false;
    this.seq = 0;
  }

  capabilities() { return { ...super.capabilities(), light: true, boxes: true }; }

  start() {
    this._stopped = false;
    const { host, serial, accessCode } = this.cfg;
    this.client = mqtt.connect(`mqtts://${host}:8883`, {
      username: 'bblp', password: accessCode, rejectUnauthorized: false,
      reconnectPeriod: 10_000, connectTimeout: 10_000, clientId: `k2studio_${Math.random().toString(16).slice(2, 10)}`,
    });
    this.client.on('connect', () => {
      this.client.subscribe(`device/${serial}/report`);
      this.pushAll();
      clearInterval(this._pushTimer);
      // P1/A1 only send changed fields; ask for a full report every few minutes to stay in sync.
      this._pushTimer = setInterval(() => this.pushAll(), 300_000);
    });
    this.client.on('message', (_topic, buf) => {
      let msg;
      try { msg = JSON.parse(buf.toString()); } catch { return; }
      if (msg.print) { Object.assign(this.p, msg.print); this.connected = true; this.lastMessage = Date.now(); this._emit(); }
    });
    this.client.on('close', () => { if (this.connected) { this.connected = false; this._emit(); } });
    this.client.on('error', (e) => { this.lastError = e.message; });
  }

  stop() { this._stopped = true; clearInterval(this._pushTimer); this.client?.end(true); }

  publish(obj) {
    if (!this.client?.connected) throw Object.assign(new Error('not connected to the printer'), { statusCode: 502 });
    this.client.publish(`device/${this.cfg.serial}/request`, JSON.stringify(obj));
    return { ok: true };
  }
  pushAll() { try { this.publish({ pushing: { sequence_id: String(++this.seq), command: 'pushall' } }); } catch {} }

  state() {
    const s = this.blank();
    if (!this.connected) return s;
    const p = this.p;
    const n = (v) => (v === undefined || v === null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
    s.connected = true;
    s.status = STATE[p.gcode_state] || 'unknown';
    const err = n(p.print_error);
    if (p.gcode_state === 'FAILED' && err === CANCELLED_CODE) s.status = 'cancelled';
    else if (err && err !== CANCELLED_CODE) s.error = { code: err.toString(16).toUpperCase(), message: `Bambu error 0x${err.toString(16).toUpperCase()} (look it up in the Bambu wiki)` };
    s.file = p.subtask_name || p.gcode_file || null;
    s.printId = p.task_id && p.task_id !== '0' ? String(p.task_id) : p.subtask_id ? String(p.subtask_id) : null;
    s.progress = n(p.mc_percent);
    s.remainingSec = n(p.mc_remaining_time) !== null ? n(p.mc_remaining_time) * 60 : null;
    s.layer = n(p.layer_num);
    s.totalLayers = n(p.total_layer_num);
    s.nozzle = { temp: n(p.nozzle_temper), target: n(p.nozzle_target_temper) };
    s.bed = { temp: n(p.bed_temper), target: n(p.bed_target_temper) };
    if (p.chamber_temper !== undefined) s.chamber = { temp: n(p.chamber_temper), target: null };
    if (p.cooling_fan_speed !== undefined) s.fans.model = Math.round((n(p.cooling_fan_speed) / 15) * 100);
    if (p.big_fan1_speed !== undefined) s.fans.aux = Math.round((n(p.big_fan1_speed) / 15) * 100);
    if (p.big_fan2_speed !== undefined) s.fans.case = Math.round((n(p.big_fan2_speed) / 15) * 100);
    s.speed.feedPct = n(p.spd_mag);
    const light = (p.lights_report || []).find((l) => l.node === 'chamber_light');
    s.light = light ? light.mode === 'on' : null;
    s.boxes = amsBoxes(p);
    s.cfsConnected = s.boxes.some((b) => b.kind === 'ams');
    s.hostname = this.cfg.host;
    s.model = this.cfg.serial;
    return s;
  }

  // ---- control ------------------------------------------------------------
  pause() { return this.publish({ print: { sequence_id: String(++this.seq), command: 'pause' } }); }
  resume() { return this.publish({ print: { sequence_id: String(++this.seq), command: 'resume' } }); }
  cancel() { return this.publish({ print: { sequence_id: String(++this.seq), command: 'stop' } }); }
  setLight(on) {
    return this.publish({ system: { sequence_id: String(++this.seq), command: 'ledctrl', led_node: 'chamber_light', led_mode: on ? 'on' : 'off', led_on_time: 500, led_off_time: 500, loop_times: 0, interval_time: 0 } });
  }
  startPrint(filename) {
    if (this.isBusy()) throw new Error('printer is busy');
    if (/\.3mf$/i.test(filename)) {
      const hasAms = amsBoxes(this.p).some((b) => b.kind === 'ams' && b.slots.some((t) => t.loaded));
      return this.publish({ print: {
        sequence_id: String(++this.seq), command: 'project_file', param: 'Metadata/plate_1.gcode',
        url: `file:///sdcard/${filename}`, subtask_name: filename.replace(/\.gcode\.3mf$|\.3mf$/i, ''),
        project_id: '0', profile_id: '0', task_id: '0', subtask_id: '0',
        use_ams: hasAms, ams_mapping: hasAms ? [0] : [], timelapse: false, bed_leveling: true,
        flow_cali: false, vibration_cali: false, layer_inspect: false, md5: '',
      } });
    }
    return this.publish({ print: { sequence_id: String(++this.seq), command: 'gcode_file', param: `/sdcard/${filename}` } });
  }

  // ---- files over FTPS -------------------------------------------------------
  async ftp(fn) {
    const c = new FtpClient(20_000);
    try {
      await c.access({ host: this.cfg.host, port: 990, user: 'bblp', password: this.cfg.accessCode, secure: 'implicit', secureOptions: { rejectUnauthorized: false } });
      return await fn(c);
    } finally { c.close(); }
  }
  async listFiles() {
    return this.ftp(async (c) => (await c.list('/'))
      .filter((f) => f.isFile && /\.(3mf|gcode)$/i.test(f.name))
      .map((f) => ({ path: f.name, modified: f.modifiedAt ? f.modifiedAt.getTime() / 1000 : 0, size: f.size }))
      .sort((a, b) => b.modified - a.modified));
  }
  async upload(filename, buffer) {
    await this.ftp((c) => c.uploadFrom(Readable.from(buffer), `/${filename}`));
    return { ok: true };
  }
  async deleteFile(filename) { await this.ftp((c) => c.remove(`/${filename}`)); }
  async metadata(filename) { return { filename }; }

  /** X1 / H2D expose RTSP (go2rtc "rtspx" = rtsps without certificate checks). P1/A1 cameras aren't supported yet. */
  autoCameraSource() {
    const url = this.p.ipcam?.rtsp_url;
    if (!url || url === 'disable') return null;
    return url.replace(/^rtsps:\/\//, `rtspx://bblp:${encodeURIComponent(this.cfg.accessCode)}@`);
  }

  static async probe(cfg) {
    return new Promise((resolve) => {
      const c = mqtt.connect(`mqtts://${cfg.host}:8883`, { username: 'bblp', password: cfg.accessCode, rejectUnauthorized: false, reconnectPeriod: 0, connectTimeout: 8000 });
      const done = (r) => { clearTimeout(t); c.end(true); resolve(r); };
      const t = setTimeout(() => done({ ok: false, detail: `No status from the printer. Check the serial number, and that LAN Only + Developer Mode are on.` }), 10_000);
      c.on('connect', () => {
        c.subscribe(`device/${cfg.serial}/report`);
        c.publish(`device/${cfg.serial}/request`, JSON.stringify({ pushing: { sequence_id: '1', command: 'pushall' } }));
      });
      c.on('message', (_t, buf) => {
        try { const m = JSON.parse(buf.toString()); if (m.print) done({ ok: true, detail: `Bambu ${cfg.serial} · ${m.print.gcode_state || 'connected'}${m.print.nozzle_diameter ? ` · ${m.print.nozzle_diameter} mm nozzle` : ''}` }); } catch {}
      });
      c.on('error', (e) => {
        const auth = /not authori[sz]ed|bad user ?name or password/i.test(e.message) || e.code === 4 || e.code === 5 || e.code === 134 || e.code === 135;
        done({ ok: false, detail: auth ? 'The printer rejected the access code (or Developer Mode is off).' : `Can't reach ${cfg.host}:8883. Check the address and that the printer is on (${e.code || e.message}).` });
      });
    });
  }
}

/** AMS units → boxes/slots in the same shape as Creality's CFS. */
function amsBoxes(p) {
  const out = [];
  const now = p.ams?.tray_now !== undefined ? Number(p.ams.tray_now) : null; // 0-15 = AMS tray, 254/255 = external/none
  for (const a of p.ams?.ams || []) {
    const id = Number(a.id);
    out.push({
      id, kind: 'ams', name: `AMS ${id + 1}`,
      humidity: a.humidity_raw !== undefined ? Number(a.humidity_raw) : null,
      temp: a.temp !== undefined ? Number(a.temp) : null,
      slots: (a.tray || []).map((t) => {
        const tid = Number(t.id);
        const loaded = !!t.tray_type;
        return {
          key: `${id}-${tid}`, box: id, slot: tid, label: `${String.fromCharCode(65 + id)}${tid + 1}`,
          loaded, active: now === id * 4 + tid,
          type: t.tray_type || null, name: t.tray_sub_brands || t.tray_type || null, vendor: null,
          color: t.tray_color ? `#${t.tray_color.slice(0, 6)}` : null,
          percent: loaded && Number(t.remain) >= 0 ? Number(t.remain) : null, rfid: t.tag_uid && t.tag_uid !== '0000000000000000' ? t.tag_uid : null,
        };
      }),
    });
  }
  const v = p.vt_tray;
  if (v) {
    out.push({ id: 255, kind: 'spool', name: 'External spool', humidity: null, temp: null, slots: [{
      key: '255-0', box: 255, slot: 0, label: 'Ext', loaded: !!v.tray_type, active: now === 254 || now === 255 && !out.length,
      type: v.tray_type || null, name: v.tray_sub_brands || v.tray_type || null, vendor: null,
      color: v.tray_color ? `#${v.tray_color.slice(0, 6)}` : null, percent: null, rfid: null,
    }] });
  }
  return out;
}
