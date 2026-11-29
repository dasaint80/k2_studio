// Filament-left tracking per CFS slot / external spool.
//
// The K2 reports a "percent" per slot, but only RFID (Creality) spools really count down.
// So we also keep our own gram counter: the user sets the spool's remaining weight once,
// and we subtract live from the printer's usedMaterialLength while that slot is active.
import { jsonStore } from './config.js';

const store = jsonStore('spools.json', { slots: {}, jobs: {} });

export function gramsPerMm(diameter = 1.75, density = 1.24) {
  return Math.PI * (diameter / 2) ** 2 * density / 1000;
}

const DEFAULT_DENSITY = { PLA: 1.24, PETG: 1.27, ABS: 1.04, ASA: 1.07, TPU: 1.21, PA: 1.14, PC: 1.2, PVA: 1.23, HIPS: 1.04 };

export class SpoolTracker {
  constructor() {
    this.data = store.read();
    this._dirty = false;
    setInterval(() => this.flush(), 15_000).unref();
  }

  flush() {
    if (this._dirty) { store.write(this.data); this._dirty = false; }
  }

  get(key) { return this.data.slots[key] || null; }

  /** Multi-printer update: old keys ("1-0") belonged to the only printer; prefix them ("k2/1-0"). */
  migrate(printerId) {
    if (!printerId) return;
    let n = 0;
    for (const k of Object.keys(this.data.slots)) {
      if (k.includes('/')) continue;
      this.data.slots[`${printerId}/${k}`] = this.data.slots[k];
      delete this.data.slots[k];
      n++;
    }
    if (n) { this._dirty = true; this.flush(); }
    return n;
  }

  /** User edits: {spoolGrams, remainingGrams, density, diameter, preset, note} */
  set(key, patch) {
    const cur = this.data.slots[key] || {};
    const next = { ...cur };
    for (const k of ['spoolGrams', 'remainingGrams', 'density', 'diameter']) {
      if (patch[k] !== undefined && patch[k] !== null && patch[k] !== '') next[k] = Number(patch[k]);
    }
    for (const k of ['preset', 'note']) if (patch[k] !== undefined) next[k] = patch[k];
    if (patch.reset) next.remainingGrams = next.spoolGrams ?? 1000;
    next.updatedAt = Date.now();
    this.data.slots[key] = next;
    this._dirty = true;
    this.flush();
    return next;
  }

  densityFor(slot) {
    const own = this.get(slot.key);
    return own?.density || DEFAULT_DENSITY[String(slot.type || '').toUpperCase()] || 1.24;
  }

  /** Called on every printer state update. Subtracts usage from the active slot. */
  observe(state) {
    if (!state.printId || state.usedMaterialMm == null) return;
    const job = (this.data.jobs[state.printId] ||= { lastMm: 0, startedAt: Date.now(), file: state.file, perSlotMm: {} });
    const delta = state.usedMaterialMm - job.lastMm;
    if (delta < 0 || delta > 50_000) { job.lastMm = state.usedMaterialMm; return; } // counter reset / first sample
    if (delta === 0) return;
    job.lastMm = state.usedMaterialMm;
    const active = allSlots(state).find((s) => s.active);
    if (!active) return;
    job.perSlotMm[active.key] = (job.perSlotMm[active.key] || 0) + delta;
    const own = this.data.slots[active.key];
    if (own && own.remainingGrams != null) {
      own.remainingGrams = Math.max(0, own.remainingGrams - delta * gramsPerMm(own.diameter, this.densityFor(active)));
    }
    this._dirty = true;
    // Keep only the last 50 jobs.
    const ids = Object.keys(this.data.jobs);
    if (ids.length > 50) for (const id of ids.slice(0, ids.length - 50)) delete this.data.jobs[id];
  }

  /** Per-slot view: printer percent + our grams + a "will it finish" check for the active slot. */
  report(state, jobFilamentMm) {
    return allSlots(state).map((s) => {
      const own = this.get(s.key) || {};
      const density = this.densityFor(s);
      const gpm = gramsPerMm(own.diameter, density);
      const spoolGrams = own.spoolGrams ?? 1000;
      const fromPercent = s.percent != null ? (s.percent / 100) * spoolGrams : null;
      const grams = own.remainingGrams != null ? own.remainingGrams : fromPercent;
      const out = {
        ...s,
        spoolGrams,
        remainingGrams: grams == null ? null : Math.round(grams),
        remainingMeters: grams == null ? null : Math.round(grams / gpm / 1000),
        tracked: own.remainingGrams != null,
        preset: own.preset || null,
        density,
      };
      if (s.active && jobFilamentMm && state.usedMaterialMm != null && grams != null) {
        const needMm = Math.max(0, jobFilamentMm - state.usedMaterialMm);
        const needG = needMm * gpm;
        out.job = { needGrams: Math.round(needG), enough: grams >= needG, spareGrams: Math.round(grams - needG) };
      }
      return out;
    });
  }
}

/**
 * Every filament slot of a printer, with keys prefixed by printer id ("k2/1-0").
 * Printers without a multi-material unit get one virtual "Spool" slot so grams-left works anywhere.
 */
export function allSlots(state) {
  const pid = state.id || 'printer';
  const boxes = state.boxes || [];
  if (!boxes.length) {
    if (!state.connected) return [];
    return [{ key: `${pid}/spool`, label: 'Spool', boxName: 'Spool', loaded: true, active: true, type: state.jobFilamentType || null, name: state.jobFilamentName || null, color: null, percent: null, rfid: null, virtual: true }];
  }
  return boxes.flatMap((b) => b.slots.map((s) => ({ ...s, key: `${pid}/${s.key}`, boxName: b.name })));
}
