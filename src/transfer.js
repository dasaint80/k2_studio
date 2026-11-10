// Import / export of presets, backups and printer config.
//
// Import accepts:
//   * a single preset .json (Creality Print / OrcaSlicer / K2 Studio export)
//   * a .zip of presets (Creality Print or Orca "preset bundle", or a K2 Studio bundle)
//   * a K2 Studio backup .zip (presets + spools + settings)
//   * a Creality Print profile folder zipped up (system/Creality/... + user/<id>/...)
//   * a .3mf project saved by Creality Print / OrcaSlicer (presets embedded in Metadata/project_settings.config)
import fs from 'node:fs';
import path from 'node:path';
import { zipSync, unzipSync, strToU8, strFromU8 } from 'fflate';
import { DATA, jsonStore } from './config.js';
import { USER_DIR } from './profiles.js';

const TYPES = ['filament', 'process', 'machine'];
const MAX_UNZIPPED = 300 * 1024 * 1024;
const CREALITY_DIR = path.join(DATA, 'creality-import');

/** Guess a preset's type from explicit "type", the path inside an archive, or its keys. */
export function detectType(obj, hintPath = '') {
  if (TYPES.includes(obj.type)) return obj.type;
  if (obj.type === 'printer') return 'machine';
  const seg = hintPath.toLowerCase().split(/[\\/]/);
  for (const t of TYPES) if (seg.includes(t) || seg.includes(`${t}s`)) return t;
  if (seg.includes('printer') || seg.includes('printers')) return 'machine';
  if ('filament_settings_id' in obj || 'filament_type' in obj || 'nozzle_temperature' in obj) return 'filament';
  if ('printer_model' in obj || 'machine_start_gcode' in obj || 'printable_area' in obj || 'printer_settings_id' in obj) return 'machine';
  if ('layer_height' in obj || 'print_settings_id' in obj || 'sparse_infill_density' in obj || 'wall_loops' in obj) return 'process';
  return null;
}

function safeUnzip(buf) {
  let total = 0;
  return unzipSync(new Uint8Array(buf), {
    filter: (f) => {
      total += f.originalSize;
      if (total > MAX_UNZIPPED) throw new Error('archive is too large when unpacked');
      return !f.name.endsWith('/') && !/(^|\/)__MACOSX\//.test(f.name);
    },
  });
}

function parseJson(u8) {
  try { return JSON.parse(strFromU8(u8).replace(/^﻿/, '')); } catch { return null; }
}

export class Transfer {
  constructor({ profiles, spools, cfg }) {
    this.profiles = profiles;
    this.spools = spools;
    this.cfg = cfg;
  }

  // ---------------------------------------------------------------- export
  /** One preset. mode "own" keeps inheritance (re-imports into Creality Print/Orca); "flat" is self-contained. */
  exportPreset(type, name, mode = 'flat') {
    const entry = this.profiles.index[type]?.get(name);
    if (!entry) throw new Error(`${type} preset not found: ${name}`);
    let obj;
    if (mode === 'own') obj = { ...entry.raw };
    else { obj = this.profiles.resolve(type, name); delete obj.__chain; obj.inherits = ''; }
    obj.type = type;
    obj.from = 'User';
    if (type === 'filament') obj.filament_settings_id = [name];
    if (type === 'process') obj.print_settings_id = name;
    if (type === 'machine') obj.printer_settings_id = name;
    return { filename: `${safeName(name)}.json`, body: JSON.stringify(obj, null, 4) };
  }

  /**
   * Zip of presets: { filament/<name>.json, process/..., machine/..., bundle_structure.json }.
   * scope: "user" = presets you created/edited (K2 Studio + Creality user presets), or a list of {type,name}.
   */
  exportBundle({ scope = 'user', items, mode = 'flat' } = {}) {
    const files = {};
    const picked = items?.length ? items : this.userPresets();
    const structure = { bundle_type: 'k2studio', version: 1, exported_at: new Date().toISOString(), printer_preset: [], process_presets: [], filament_presets: [] };
    for (const { type, name } of picked) {
      const { filename, body } = this.exportPreset(type, name, mode);
      const p = `${type}/${filename}`;
      files[p] = strToU8(body);
      structure[type === 'machine' ? 'printer_preset' : `${type}_presets`].push(p);
    }
    if (!picked.length) throw new Error(scope === 'user' ? 'you have no presets of your own yet' : 'nothing selected');
    files['bundle_structure.json'] = strToU8(JSON.stringify(structure, null, 2));
    return { filename: `k2studio-presets-${stamp()}.zip`, body: Buffer.from(zipSync(files, { level: 6 })), count: picked.length };
  }

  userPresets() {
    const out = [];
    for (const type of TYPES) for (const [name, e] of this.profiles.index[type]) if (e.from === 'user') out.push({ type, name });
    return out;
  }

  /** Full K2 Studio backup: your presets, spool weights, settings (secrets only if asked). */
  exportBackup({ includeSecrets = false } = {}) {
    const files = {};
    for (const { type, name } of this.userPresets()) {
      const { filename, body } = this.exportPreset(type, name, 'own');
      files[`presets/${type}/${filename}`] = strToU8(body);
    }
    const cfgCopy = structuredClone(this.cfg);
    if (!includeSecrets) { delete cfgCopy.apiToken; if (cfgCopy.alerts) cfgCopy.alerts.webhookUrl = cfgCopy.alerts.webhookUrl ? '(removed)' : ''; }
    const manifest = {
      kind: 'k2studio-backup', version: 1, exported_at: new Date().toISOString(),
      includesSecrets: includeSecrets,
      spools: this.spools.data.slots,
      config: cfgCopy,
    };
    files['k2studio-backup.json'] = strToU8(JSON.stringify(manifest, null, 2));
    return { filename: `k2studio-backup-${stamp()}.zip`, body: Buffer.from(zipSync(files, { level: 6 })) };
  }

  // ---------------------------------------------------------------- import
  /**
   * @param {string} filename
   * @param {Buffer} buf
   * @param {{overwrite?: boolean, restoreSettings?: boolean}} opts
   * @returns {{kind: string, imported: Array, skipped: Array, notes: string[]}}
   */
  import(filename, buf, opts = {}) {
    const ext = path.extname(filename).toLowerCase();
    const report = { kind: 'presets', imported: [], skipped: [], notes: [] };
    if (ext === '.json') {
      const obj = parseJson(buf);
      if (!obj) throw new Error('not valid JSON');
      if (obj.kind === 'k2studio-backup') return this._restoreBackup({ 'k2studio-backup.json': buf }, report, opts);
      this._importPreset(obj, filename, report, opts);
    } else if (ext === '.3mf') {
      this._import3mf(safeUnzip(buf), filename, report, opts);
    } else if (ext === '.zip' || ext === '.orca_printer' || ext === '.orca_filament') {
      const files = safeUnzip(buf);
      const names = Object.keys(files);
      if (names.includes('k2studio-backup.json')) return this._restoreBackup(files, report, opts);
      if (names.some((n) => /(^|\/)system\/Creality\/(filament|process|machine)\//.test(n))) return this._importCrealityFolder(files, report);
      for (const n of names) {
        if (!n.toLowerCase().endsWith('.json') || /bundle_structure\.json$|\.info$/.test(n)) continue;
        const obj = parseJson(files[n]);
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) { report.skipped.push({ file: n, reason: 'not a preset' }); continue; }
        this._importPreset(obj, n, report, opts);
      }
      for (const n of names) if (n.toLowerCase().endsWith('.3mf')) this._import3mf(safeUnzip(files[n]), n, report, opts);
    } else {
      throw new Error('import a .json preset, a .zip bundle/backup, or a .3mf project');
    }
    this.profiles.reload();
    for (const it of report.imported) {
      const p = this.profiles.resolve(it.type, it.name);
      if (p && (p.__chain || []).some((c) => c.endsWith('(missing)'))) {
        report.notes.push(`"${it.name}" inherits "${p.__chain.find((c) => c.endsWith('(missing)')).replace(' (missing)', '')}", which isn't in your library. Missing settings fall back to defaults; import that parent or re-import your Creality Print profiles.`);
      }
    }
    return report;
  }

  _importPreset(obj, file, report, { overwrite = false } = {}) {
    const type = detectType(obj, file);
    if (!type) { report.skipped.push({ file, reason: "can't tell if it's a filament, process or printer preset" }); return; }
    let name = String(obj.name || first(obj.filament_settings_id) || obj.print_settings_id || obj.printer_settings_id || path.basename(file, '.json')).replace(/[\\/]/g, '-').trim();
    if (!name) { report.skipped.push({ file, reason: 'no name' }); return; }
    const existing = this.profiles.index[type].get(name);
    const flatExisting = () => { const r = this.profiles.resolve(type, name); if (r) r.inherits = ''; return r; };
    if (existing && (sameSettings(existing.raw, obj) || (!obj.inherits && sameSettings(flatExisting() || {}, obj)))) { report.skipped.push({ file, reason: `identical "${name}" is already in the library` }); return; }
    if (existing && !(overwrite && existing.source === 'k2studio')) {
      // Never overwrite Creality's own presets; rename instead.
      const at = name.indexOf(' @');
      const [stem, tail] = at > 0 ? [name.slice(0, at), name.slice(at)] : [name, ''];
      for (let i = 1; this.profiles.index[type].has(name); i++) name = `${stem} (imported${i > 1 ? ` ${i}` : ''})${tail}`;
    }
    const clean = { ...obj, name, type, from: 'User' };
    delete clean.__chain;
    if (type === 'filament') clean.filament_settings_id = [name];
    if (type === 'process') clean.print_settings_id = name;
    if (type === 'machine') clean.printer_settings_id = name;
    const dir = path.join(USER_DIR, type);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${safeName(name)}.json`), JSON.stringify(clean, null, 2));
    this.profiles.index[type].set(name, { raw: clean, source: 'k2studio', from: 'user', file: path.join(dir, `${safeName(name)}.json`) });
    report.imported.push({ type, name, file, renamed: name !== (obj.name || name) ? obj.name : undefined });
  }

  /** Creality Print / OrcaSlicer 3MF: Metadata/project_settings.config holds the full flattened config. */
  _import3mf(files, file, report, opts) {
    const cfgFile = Object.keys(files).find((n) => /Metadata\/project_settings\.config$/i.test(n));
    if (!cfgFile) { report.skipped.push({ file, reason: '3MF has no slicer settings (plain model)' }); return; }
    const all = parseJson(files[cfgFile]);
    if (!all) { report.skipped.push({ file, reason: 'unreadable project_settings.config' }); return; }
    const project = path.basename(file, path.extname(file));
    // Split the flat config using the key sets of known presets of each type.
    const keysOf = (type) => {
      const any = [...this.profiles.index[type].keys()].find((n) => !n.startsWith('fdm_') && this.profiles.index[type].get(n).raw.instantiation !== 'false');
      return new Set(Object.keys(any ? this.profiles.resolve(type, any) : {}));
    };
    const mk = keysOf('machine'), pk = keysOf('process'), fk = keysOf('filament');
    const IDENTITY = new Set(['name', 'inherits', 'from', 'type', 'instantiation', 'setting_id', 'filament_id', 'filament_settings_id', 'print_settings_id', 'printer_settings_id', 'compatible_printers', 'compatible_prints', 'base_id', 'version', 'is_custom_defined']);
    for (const k of IDENTITY) { mk.delete(k); pk.delete(k); fk.delete(k); }
    const pickKeys = (keys) => Object.fromEntries(Object.entries(all).filter(([k]) => keys.has(k)));
    const machine = { ...pickKeys(mk), name: `${all.printer_settings_id || 'Printer'} (from ${project})`, inherits: '' };
    const proc = { ...pickKeys(pk), name: `${all.print_settings_id || 'Process'} (from ${project})`, inherits: '' };
    const filNames = Array.isArray(all.filament_settings_id) ? all.filament_settings_id : [all.filament_settings_id || 'Filament'];
    if (mk.size) this._importPreset({ ...machine, type: 'machine' }, file, report, opts);
    if (pk.size) this._importPreset({ ...proc, type: 'process' }, file, report, opts);
    filNames.forEach((fname, i) => {
      const f = { type: 'filament', inherits: '' };
      for (const k of fk) if (k in all) f[k] = Array.isArray(all[k]) ? [all[k][i] ?? all[k][0]] : all[k];
      // "Hyper PLA @Creality K2 0.4 nozzle" -> "Hyper PLA (from proj) @Creality K2 0.4 nozzle"
      const at = fname.indexOf(' @');
      f.name = at > 0 ? `${fname.slice(0, at)} (from ${project})${fname.slice(at)}` : `${fname} (from ${project})`;
      this._importPreset(f, file, report, opts);
    });
    if (!mk.size || !fk.size) report.notes.push('Import your Creality Print profiles first so 3MF settings can be split correctly.');
  }

  /** A zipped Creality Print profile folder → merged into data/creality-import. */
  _importCrealityFolder(files, report) {
    report.kind = 'creality-folder';
    let n = 0;
    for (const [name, data] of Object.entries(files)) {
      const m = name.match(/(?:^|\/)((?:system|user)\/.+\.json)$/);
      if (!m) continue;
      const rel = path.normalize(m[1]);
      if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
      const dest = path.join(CREALITY_DIR, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, data);
      n++;
    }
    this.profiles.reload();
    report.imported.push({ type: 'creality-folder', name: `${n} files`, file: 'Creality Print profiles' });
    report.notes.push(`Library now has ${JSON.stringify(this.profiles.counts())}.`);
    return report;
  }

  _restoreBackup(files, report, opts) {
    report.kind = 'backup';
    const manifest = parseJson(files['k2studio-backup.json']);
    if (!manifest) throw new Error('backup manifest is unreadable');
    for (const [n, data] of Object.entries(files)) {
      if (!n.startsWith('presets/') || !n.endsWith('.json')) continue;
      const obj = parseJson(data);
      if (obj) this._importPreset(obj, n, report, { overwrite: true });
    }
    if (manifest.spools) {
      for (const [key, val] of Object.entries(manifest.spools)) this.spools.data.slots[key] = val;
      this.spools._dirty = true; this.spools.flush();
      report.notes.push(`Restored ${Object.keys(manifest.spools).length} spool record(s).`);
    }
    if (opts.restoreSettings && manifest.config) {
      const store = jsonStore('config.json', {});
      const cur = store.read();
      const next = { ...cur, ...manifest.config };
      // Keep current secrets unless the backup really has them.
      if (!manifest.includesSecrets) { next.apiToken = cur.apiToken; next.alerts = { ...manifest.config.alerts, webhookUrl: cur.alerts?.webhookUrl || '' }; }
      store.write(next);
      report.notes.push('Settings restored. Restart K2 Studio to apply them.');
    } else if (manifest.config) {
      report.notes.push('Settings in the backup were not applied (tick "restore settings" to apply them).');
    }
    this.profiles.reload();
    return report;
  }
}

function first(v) { return Array.isArray(v) ? v[0] : v; }

/** Same settings, ignoring bookkeeping fields that exports rewrite. */
function sameSettings(a, b) {
  const skip = new Set(['from', 'type', 'name', 'filament_settings_id', 'print_settings_id', 'printer_settings_id', 'version', '__chain']);
  const norm = (o) => JSON.stringify(Object.keys(o).filter((k) => !skip.has(k)).sort().map((k) => [k, Array.isArray(o[k]) && o[k].length === 1 ? o[k][0] : o[k]]));
  return norm(a) === norm(b);
}
export function safeName(s) { return String(s).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 180); }
function stamp() { return new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-'); }
