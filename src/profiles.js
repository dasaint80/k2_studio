// Slicer preset library for any printer.
//
// Sources, lowest to highest priority (a later source wins when two presets share a name):
//   1. OrcaSlicer's bundled profiles: data/orca-src/resources/profiles/<Vendor>/{machine,process,filament}
//      (72 brands; fetched by scripts/update-orca-profiles.sh)
//   2. Creality Print's profiles:      data/creality-import/{system/Creality, user/<id>}
//   3. Presets made or imported in K2 Studio: data/profiles/user/<type>/
//
// Presets "inherit" from each other by name. Base presets such as "fdm_filament_pla" exist
// separately in every brand folder with different contents, so inheritance is resolved inside
// the preset's own brand first, then in OrcaFilamentLibrary (shared filaments), then globally.
import fs from 'node:fs';
import path from 'node:path';
import { DATA } from './config.js';

const TYPES = ['machine', 'process', 'filament'];
const NOT_PROFILES = new Set(['machineList.json', 'materialList.json', 'filaments_color.json', 'profile_version.json']);
export const USER_DIR = path.join(DATA, 'profiles', 'user');
// Docker images bake the profiles in (K2_ORCA_PROFILES); a manual install keeps them under data/.
export const ORCA_DIR = process.env.K2_ORCA_PROFILES || path.join(DATA, 'orca-src', 'resources', 'profiles');
export const CREALITY_DIR = path.join(DATA, 'creality-import');
const SHARED_FILAMENTS = 'OrcaFilamentLibrary';

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.json') && !NOT_PROFILES.has(e.name)) out.push(p);
  }
  return out;
}

/** Guess the preset type from its folder (user presets often have no "type" key). */
function typeFromPath(file) {
  const parts = file.split(path.sep).reverse();
  return TYPES.find((t) => parts.includes(t));
}

export class ProfileLibrary {
  constructor(roots) {
    this.roots = roots || [
      { dir: ORCA_DIR, source: 'orca' },
      { dir: CREALITY_DIR, source: 'creality' },
      { dir: USER_DIR, source: 'k2studio' },
    ];
    this.reload();
  }

  reload() {
    /** name -> entry, highest-priority source wins. Includes base (non-instantiable) presets. */
    this.index = { machine: new Map(), process: new Map(), filament: new Map() };
    /** vendor -> type -> name -> entry, for brand-local inheritance. */
    this.byVendor = new Map();
    for (const { dir, source } of this.roots) {
      for (const file of walk(dir)) {
        const raw = readJson(file);
        if (!raw || typeof raw.name !== 'string') continue;
        if (raw.type === 'machine_model') continue; // printer model descriptors, not presets
        const type = TYPES.includes(raw.type) ? raw.type : typeFromPath(file);
        if (!type) continue;
        const vendor = source === 'orca' ? path.relative(dir, file).split(path.sep)[0]
          : source === 'creality' ? 'Creality Print' : 'User';
        const from = source === 'k2studio' || raw.from === 'User' || (source === 'creality' && file.includes(`${path.sep}user${path.sep}`)) ? 'user' : 'system';
        const entry = { raw, source, vendor, from, file };
        if (!this.byVendor.has(vendor)) this.byVendor.set(vendor, { machine: new Map(), process: new Map(), filament: new Map() });
        this.byVendor.get(vendor)[type].set(raw.name, entry);
        this.index[type].set(raw.name, entry);
      }
    }
    this.cache = new Map();
    this.listCache = new Map();
  }

  counts() {
    return Object.fromEntries(TYPES.map((t) => [t, [...this.index[t].values()].filter(visible).length]));
  }

  vendors() {
    const out = [];
    for (const [vendor, maps] of this.byVendor) {
      const machines = [...maps.machine.values()].filter(visible).length;
      if (machines) out.push({ vendor, machines });
    }
    return out.sort((a, b) => a.vendor.localeCompare(b.vendor));
  }

  /** Where to find a parent preset: same brand, then shared filaments, then anywhere. */
  _lookup(type, name, vendor) {
    return this.byVendor.get(vendor)?.[type]?.get(name)
      || (type === 'filament' ? this.byVendor.get(SHARED_FILAMENTS)?.filament.get(name) : null)
      || this.index[type].get(name)
      || null;
  }

  /** Fully flattened preset (no "inherits"), or null. */
  resolve(type, name, entry = this.index[type]?.get(name), seen = new Set()) {
    if (!entry) return null;
    const key = `${type}:${entry.vendor}:${name}`;
    if (this.cache.has(key)) return structuredClone(this.cache.get(key));
    if (seen.has(key)) return null;
    seen.add(key);
    const parentName = entry.raw.inherits;
    let parent = {};
    if (parentName) {
      const pe = this._lookup(type, parentName, entry.vendor);
      parent = (pe && pe !== entry ? this.resolve(type, parentName, pe, seen) : null) || null;
    }
    const merged = { ...(parent || {}), ...entry.raw, type, name };
    delete merged.inherits;
    merged.__chain = [name, ...((parent && parent.__chain) || (parentName ? [`${parentName} (missing)`] : []))];
    merged.__vendor = entry.vendor;
    this.cache.set(key, merged);
    return structuredClone(merged);
  }

  /** Visible presets, optionally only those compatible with a machine preset name. */
  list(type, { machine, q, vendor } = {}) {
    const ck = `${type}|${machine || ''}|${vendor || ''}`;
    let all = this.listCache.get(ck);
    if (!all) {
      const m = machine ? this.resolve('machine', machine) : null;
      all = [];
      for (const [name, entry] of this.index[type]) {
        if (!visible(entry)) continue;
        if (vendor && entry.vendor !== vendor) continue;
        const p = this.resolve(type, name, entry);
        if (!p) continue;
        if (m && type !== 'machine' && !isCompatible(p, m)) continue;
        all.push(summary(type, p, entry));
      }
      all.sort((a, b) => (a.from === b.from ? a.name.localeCompare(b.name) : a.from === 'user' ? -1 : 1));
      this.listCache.set(ck, all);
    }
    return q ? all.filter((p) => p.name.toLowerCase().includes(q.toLowerCase())) : all;
  }

  /** Save a user filament/process preset into data/profiles/user/<type>/. */
  saveUser(type, preset) {
    if (!TYPES.includes(type)) throw new Error('bad type');
    if (!preset?.name || /[\\/]/.test(preset.name)) throw new Error('preset needs a name without slashes');
    const dir = path.join(USER_DIR, type);
    fs.mkdirSync(dir, { recursive: true });
    const clean = { ...preset, type, from: 'User' };
    delete clean.__chain; delete clean.__vendor;
    fs.writeFileSync(path.join(dir, `${preset.name}.json`), JSON.stringify(clean, null, 2));
    this.reload();
    return this.resolve(type, preset.name);
  }

  deleteUser(type, name) {
    const entry = this.index[type]?.get(name);
    if (!entry || entry.source !== 'k2studio') throw new Error('only presets created in K2 Studio can be deleted here');
    fs.unlinkSync(entry.file);
    this.reload();
  }

  /** Preset ready for the OrcaSlicer CLI: flat, no compatibility filter, plain strings. */
  forSlicer(type, name) {
    const p = this.resolve(type, name);
    if (!p) throw new Error(`${type} preset not found: ${name}`);
    delete p.__chain; delete p.__vendor;
    p.from = 'User';
    p.inherits = '';
    if (type !== 'machine') {
      p.compatible_printers = [];
      p.compatible_printers_condition = '';
    }
    if (type === 'process') p.compatible_prints = [];
    return p;
  }
}

function visible(entry) {
  const r = entry.raw;
  if (r.instantiation === 'false' || r.instantiation === false) return false;
  return !/^fdm_/.test(r.name);
}

function first(v) {
  return Array.isArray(v) ? v[0] : v;
}

/** Bed size from a resolved machine preset: printable_area is "0x0,260x0,..." or ["0x0","260x0",...]. */
export function bedSize(m) {
  const area = Array.isArray(m?.printable_area) ? m.printable_area : String(m?.printable_area || '').split(',');
  const pts = area.map((p) => String(p).split('x').map(Number)).filter((p) => p.length === 2 && p.every(Number.isFinite));
  if (!pts.length) return null;
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  return { x: Math.max(...xs) - Math.min(...xs), y: Math.max(...ys) - Math.min(...ys), z: Number(first(m.printable_height)) || null };
}

/**
 * Is a process/filament preset usable on this machine?
 *   1. explicit compatible_printers list  2. compatible_printers_condition expression
 *   3. Creality-style "<thing> @<machine>" name suffix   4. otherwise yes
 */
export function isCompatible(p, m) {
  const machine = m.name;
  const list = p.compatible_printers;
  if (Array.isArray(list) && list.length) return list.includes(machine);
  const cond = p.compatible_printers_condition;
  if (typeof cond === 'string' && cond.trim()) {
    const r = evalCondition(cond, m);
    if (r !== null) return r;
  }
  const at = p.name.lastIndexOf(' @');
  if (at > 0) {
    const target = p.name.slice(at + 2).replace(/ - Copy.*$/, '');
    if (/^(System|Generic|base)$/i.test(target)) return true;
    if (target === machine || machine.startsWith(target)) return true;
    // "@Voron", "@BBL X1C": accept when it names the machine's brand/model loosely.
    const t = target.toLowerCase(), mm = `${machine} ${first(m.printer_model) || ''} ${m.__vendor || ''}`.toLowerCase();
    return t.split(/\s+/).every((w) => mm.includes(w));
  }
  return true;
}

// Tiny evaluator for OrcaSlicer/PrusaSlicer compatibility conditions, e.g.
//   printer_notes=~/.*PRINTER_VENDOR_PRUSA3D.*/ and nozzle_diameter[0]==0.4
//   printer_model=="MK4" or printer_model=="MK4S"
// Returns true/false, or null when the expression uses something we don't understand.
export function evalCondition(expr, m) {
  const toks = [];
  const re = /\s*(?:(\()|(\))|(and|or|not)\b|(!)|([A-Za-z_][A-Za-z0-9_]*(?:\[\d+\])?)\s*(=~|!~|==|!=|<=|>=|<|>)\s*(\/(?:\\\/|[^/])*\/|"[^"]*"|-?[\d.]+|true|false)|(\S+))/gy;
  let mt;
  while (re.lastIndex < expr.length && (mt = re.exec(expr))) {
    if (mt[8]) return null;
    if (mt[1]) toks.push('(');
    else if (mt[2]) toks.push(')');
    else if (mt[3]) toks.push(mt[3]);
    else if (mt[4]) toks.push('not');
    else if (mt[5]) toks.push({ key: mt[5], op: mt[6], val: mt[7] });
    if (!mt[0]) break;
  }
  const value = (key) => {
    const k = key.match(/^(\w+)(?:\[(\d+)\])?$/);
    let v = m[k[1]];
    if (Array.isArray(v)) v = k[2] !== undefined ? v[Number(k[2])] : v.join(';');
    return v === undefined || v === null ? '' : v;
  };
  const test = ({ key, op, val }) => {
    const v = value(key);
    if (op === '=~' || op === '!~') {
      const rx = new RegExp(val.slice(1, -1).replace(/\\\//g, '/'));
      const hit = rx.test(String(v));
      return op === '=~' ? hit : !hit;
    }
    const rhs = val.startsWith('"') ? val.slice(1, -1) : val;
    const num = Number(rhs), lhsNum = Number(v);
    const numeric = rhs !== '' && Number.isFinite(num) && String(v) !== '' && Number.isFinite(lhsNum);
    const a = numeric ? lhsNum : String(v), b = numeric ? num : rhs;
    switch (op) {
      case '==': return numeric ? Math.abs(a - b) < 1e-6 : a === b;
      case '!=': return numeric ? Math.abs(a - b) >= 1e-6 : a !== b;
      case '<': return a < b; case '>': return a > b; case '<=': return a <= b; case '>=': return a >= b;
    }
    return false;
  };
  let i = 0;
  const orE = () => { let v = andE(); while (toks[i] === 'or') { i++; const r = andE(); v = v || r; } return v; };
  const andE = () => { let v = notE(); while (toks[i] === 'and') { i++; const r = notE(); v = v && r; } return v; };
  const notE = () => { if (toks[i] === 'not') { i++; return !notE(); } return prim(); };
  const prim = () => {
    const t = toks[i++];
    if (t === '(') { const v = orE(); if (toks[i++] !== ')') throw new Error('paren'); return v; }
    if (t && typeof t === 'object') return test(t);
    throw new Error('syntax');
  };
  try {
    const v = orE();
    return i === toks.length ? v : null;
  } catch { return null; }
}

function summary(type, p, entry) {
  const base = { name: p.name, from: entry.from, source: entry.source, brand: entry.vendor, chain: p.__chain };
  if (type === 'filament') {
    return {
      ...base,
      type: first(p.filament_type),
      vendor: first(p.filament_vendor),
      nozzle: [Number(first(p.nozzle_temperature_initial_layer)), Number(first(p.nozzle_temperature))],
      bed: Number(first(p.hot_plate_temp)),
      density: Number(first(p.filament_density)) || null,
      cost: Number(first(p.filament_cost)) || null,
      maxVolSpeed: Number(first(p.filament_max_volumetric_speed)) || null,
      color: first(p.default_filament_colour) || null,
    };
  }
  if (type === 'process') return { ...base, layerHeight: Number(first(p.layer_height)) || null };
  return { ...base, nozzle: first(p.nozzle_diameter), model: first(p.printer_model) || null, bed: bedSize(p), flavor: first(p.gcode_flavor) || null };
}

/** Sanity checks surfaced in the UI, e.g. an "ASA" preset that still inherits PLA temperatures. */
export function lint(p) {
  const warn = [];
  const declared = first(p.filament_type);
  const nameType = (p.name.match(/\b(PLA|PETG|ABS|ASA|TPU|PA|PC|PET|PVA|HIPS|PP)\b/i) || [])[1];
  if (nameType && declared && nameType.toUpperCase() !== String(declared).toUpperCase()) {
    warn.push(`Name says ${nameType.toUpperCase()} but filament_type is ${declared}.`);
  }
  const chainTypes = (p.__chain || []).map((n) => (n.match(/\b(PLA|PETG|ABS|ASA|TPU)\b/i) || [])[1]).filter(Boolean);
  const parentType = chainTypes.slice(1).find(Boolean);
  if (declared && parentType && parentType.toUpperCase() !== String(declared).toUpperCase()) {
    warn.push(`Inherits from a ${parentType.toUpperCase()} preset; check temperatures, fan and bed settings.`);
  }
  return warn;
}
