import test from 'node:test';
import assert from 'node:assert/strict';
import { BambuDriver } from '../src/drivers/bambu.js';
import { evalCondition, isCompatible } from '../src/profiles.js';

// Trimmed from a real-world X1C "pushall" report shape (values made up).
const report = {
  gcode_state: 'RUNNING', mc_percent: 42, mc_remaining_time: 37, layer_num: 88, total_layer_num: 210,
  subtask_name: 'benchy', task_id: '123456', print_error: 0,
  nozzle_temper: 219.6, nozzle_target_temper: 220, bed_temper: 54.8, bed_target_temper: 55, chamber_temper: 31,
  cooling_fan_speed: '15', big_fan1_speed: '0', big_fan2_speed: '7', spd_mag: 100,
  lights_report: [{ node: 'chamber_light', mode: 'on' }],
  ipcam: { rtsp_url: 'rtsps://192.168.1.80/streaming/live/1' },
  ams: { tray_now: '1', ams: [{ id: '0', humidity_raw: '23', temp: '27.5', tray: [
    { id: '0', tray_type: 'PLA', tray_color: 'FF0000FF', remain: 80, tray_sub_brands: 'PLA Basic' },
    { id: '1', tray_type: 'PETG', tray_color: '00FF00FF', remain: 35, tray_sub_brands: 'PETG HF' },
    { id: '2', tray_type: '' }, { id: '3', tray_type: '' },
  ] }] },
  vt_tray: { tray_type: '' },
};

function driver() {
  const d = new BambuDriver({ id: 'x1c', name: 'X1C', type: 'bambu', host: '192.168.1.80', serial: 'SN', accessCode: 'abc 123' });
  d.p = structuredClone(report);
  d.connected = true;
  return d;
}

test('bambu: status, progress, temps, fans, light', () => {
  const s = driver().state();
  assert.equal(s.status, 'printing');
  assert.equal(s.progress, 42);
  assert.equal(s.remainingSec, 37 * 60);
  assert.equal(s.layer, 88);
  assert.equal(s.file, 'benchy');
  assert.equal(s.printId, '123456');
  assert.deepEqual(s.nozzle, { temp: 219.6, target: 220 });
  assert.equal(s.chamber.temp, 31);
  assert.equal(s.fans.model, 100);
  assert.equal(s.fans.case, 47);
  assert.equal(s.light, true);
  assert.equal(s.error, null);
});

test('bambu: AMS slots, active tray, colours', () => {
  const s = driver().state();
  const ams = s.boxes.find((b) => b.kind === 'ams');
  assert.equal(ams.humidity, 23);
  assert.deepEqual(ams.slots.map((t) => [t.label, t.loaded, t.active]), [['A1', true, false], ['A2', true, true], ['A3', false, false], ['A4', false, false]]);
  assert.equal(ams.slots[1].color, '#00FF00');
  assert.equal(ams.slots[1].percent, 35);
});

test('bambu: cancelled vs real error, camera URL', () => {
  const d = driver();
  d.p.gcode_state = 'FAILED'; d.p.print_error = 50348044;
  assert.equal(d.state().status, 'cancelled');
  d.p.print_error = 0x0500400E; // a real fault (0x0300400C would be the cancel code itself)
  const s = d.state();
  assert.equal(s.status, 'error');
  assert.match(s.error.message, /0x500400E/i);
  assert.equal(d.autoCameraSource(), 'rtspx://bblp:abc%20123@192.168.1.80/streaming/live/1');
});

test('profile compatibility conditions', () => {
  const m = { name: 'Prusa MK4 0.4 nozzle', printer_notes: 'PRINTER_VENDOR_PRUSA3D PRINTER_MODEL_MK4', printer_model: 'MK4', nozzle_diameter: ['0.4'] };
  assert.equal(evalCondition('printer_notes=~/.*PRINTER_VENDOR_PRUSA3D.*/ and nozzle_diameter[0]==0.4', m), true);
  assert.equal(evalCondition('printer_model=="MK3S" or printer_model=="MINI"', m), false);
  assert.equal(evalCondition('not (printer_model=="MK4")', m), false);
  assert.equal(evalCondition('weird ~~ syntax', m), null);
  assert.equal(isCompatible({ name: 'Generic PLA @System', compatible_printers: [] }, m), true);
  assert.equal(isCompatible({ name: 'X @BBL X1C', compatible_printers: [] }, { ...m, __vendor: 'Prusa' }), false);
});
