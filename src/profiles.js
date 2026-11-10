// Creality Print / OrcaSlicer profile library.
//
// Creality Print stores presets as JSON files that "inherit" from each other by name
// (e.g. "Hyper PLA @Creality K2 0.4 nozzle" -> "fdm_filament_pla" -> "fdm_filament_common").
// We index everything under data/creality-import (a copy of Creality Print's
// system/Creality + user/<id> folders) plus our own data/profiles/user, and flatten
// the inheritance chain so a preset can be handed to the OrcaSlicer CLI on its own.
import fs from 'node:fs';
import path from 'node:path';
import { DATA } from './config.js';

const TYPES = ['machine', 'process', 'filament'];
const NOT_PROFILES = new Set(['machineList.json', 'materialList.json', 'filaments_color.json', 'profile_version.json']);
export const USER_DIR = path.join(DATA, 'profiles', 'user');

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
  constructor(roots = [path.join(DATA, 'creality-import'), USER_DIR]) {
    this.roots = roots;
    this.reload();
  }

  reload() {
    /** @type {Record<string, Map<string, {raw: object, source: string, file: string}>>} */
    this.index = { machine: new Map(), process: new Map(), filament: new Map() };
    for (const root of this.roots) {
      const source = root === USER_DIR ? 'k2studio' : 'creality';
      for (const file of walk(root)) {
        const raw = readJson(file);
        if (!raw || typeof raw.name !== 'string') continue;
        const type = TYPES.includes(raw.type) ? raw.type : typeFromPath(file);
        if (!type) continue;
        const from = raw.from === 'User' || file.includes(`${path.sep}user${path.sep}`) ? 'user' : 'system';
        // Later roots (our own user dir) override earlier ones with the same name.
        this.index[type].set(raw.name, { raw, source, from: source === 'k2studio' ? 'user' : from, file });
      }
    }
    this.cache = new Map();
  }

  counts() {
    return Object.fromEntries(TYPES.map((t) => [t, this.index[t].size]));
  }

  /** Fully flattened preset (no "inherits"), or null. */
  resolve(type, name, seen = new Set()) {
    const key = `${type}:${name}`;
    if (this.cache.has(key)) return structuredClone(this.cache.get(key));
    const entry = this.index[type]?.get(name);
    if (!entry || seen.has(name)) return null;
    seen.add(name);
    const parentName = entry.raw.inherits;
    const parent = parentName ? this.resolve(type, parentName, seen) : {};
    const merged = { ...(parent || {}), ...entry.raw, type, name };
    delete merged.inherits;
    merged.__chain = [name, ...((parent && parent.__chain) || (parentName ? [`${parentName} (missing)`] : []))];
    this.cache.set(key, merged);
    return structuredClone(merged);
  }

  /** Visible presets (instantiation != "false"), optionally only those compatible with a machine. */
  list(type, { machine, q } = {}) {
    const out = [];
    for (const [name, entry] of this.index[type]) {
      if (entry.raw.instantiation === 'false') continue;
      if (type !== 'machine' && name.startsWith('fdm_')) continue;
      if (q && !name.toLowerCase().includes(q.toLowerCase())) continue;
      const p = this.resolve(type, name);
      if (!p) continue;
      if (machine && type !== 'machine' && !isCompatible(p, machine)) continue;
      out.push(summary(type, p, entry));
    }
    out.sort((a, b) => (a.from === b.from ? a.name.localeCompare(b.name) : a.from === 'user' ? -1 : 1));
    return out;
  }

  /** Save a user filament/process preset into data/profiles/user/<type>/. */
  saveUser(type, preset) {
    if (!TYPES.includes(type)) throw new Error('bad type');
    if (!preset?.name || /[\\/]/.test(preset.name)) throw new Error('preset needs a name without slashes');
    const dir = path.join(USER_DIR, type);
    fs.mkdirSync(dir, { recursive: true });
    const clean = { ...preset, type, from: 'User' };
    delete clean.__chain;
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
    delete p.__chain;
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

function first(v) {
  return Array.isArray(v) ? v[0] : v;
}

export function isCompatible(p, machine) {
  const list = p.compatible_printers;
  if (Array.isArray(list) && list.length) return list.includes(machine);
  // Creality names its presets "<thing> @<machine>"; use that when the list is empty.
  const at = p.name.lastIndexOf(' @');
  if (at > 0) {
    const target = p.name.slice(at + 2).replace(/ - Copy.*$/, '');
    return target === machine || machine.startsWith(target);
  }
  return true;
}

function summary(type, p, entry) {
  const base = { name: p.name, from: entry.from, source: entry.source, chain: p.__chain };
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
  if (type === 'process') return { ...base, layerHeight: Number(p.layer_height) || null };
  return { ...base, nozzle: first(p.nozzle_diameter) };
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
