// Headless slicing with the OrcaSlicer CLI, using flattened Creality Print presets.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { DATA } from './config.js';

export const JOBS_DIR = path.join(DATA, 'jobs');

export class Slicer {
  constructor(cfg, profiles, log = console) {
    this.cfg = cfg;
    this.profiles = profiles;
    this.log = log;
    this.jobs = new Map();
    this.queue = Promise.resolve();
    fs.mkdirSync(JOBS_DIR, { recursive: true });
  }

  available() { return fs.existsSync(this.cfg.orcaPath); }

  /**
   * @param {{modelPath:string, modelName:string, machine:string, process:string, filaments:string[], overrides?:object}} req
   */
  submit(req) {
    const id = crypto.randomBytes(6).toString('hex');
    const dir = path.join(JOBS_DIR, id);
    fs.mkdirSync(path.join(dir, 'out'), { recursive: true });
    const job = { id, dir, status: 'queued', createdAt: Date.now(), ...req, log: '' };
    this.jobs.set(id, job);
    this.queue = this.queue.then(() => this._run(job)).catch(() => {});
    return this.public(job);
  }

  get(id) { const j = this.jobs.get(id); return j && this.public(j); }

  public(j) {
    const { dir, modelPath, log, ...rest } = j;
    return { ...rest, logTail: log.slice(-3000) };
  }

  async _run(job) {
    job.status = 'slicing';
    job.startedAt = Date.now();
    try {
      const machine = this.profiles.forSlicer('machine', job.machine);
      const proc = this.profiles.forSlicer('process', job.process);
      Object.assign(proc, job.overrides || {});
      const files = [];
      const write = (name, obj) => { const p = path.join(job.dir, name); fs.writeFileSync(p, JSON.stringify(obj, null, 2)); return p; };
      // Creality Print has template variables OrcaSlicer doesn't know. Creality writes
      // multicolor_method = 0 for single-filament jobs (plain "T0" start) and 1 for CFS colour jobs.
      const creality = { multicolor_method: job.filaments.length > 1, flush_into_skeleton: false };
      for (const [k, v] of Object.entries(creality)) substituteVar(machine, k, v);
      const mPath = write('machine.json', machine);
      const pPath = write('process.json', proc);
      job.filaments.forEach((f, i) => files.push(write(`filament_${i}.json`, this.profiles.forSlicer('filament', f))));

      const args = [
        '--slice', '0',
        '--load-settings', `${mPath};${pPath}`,
        '--load-filaments', files.join(';'),
        '--allow-newer-file',
        '--export-statistics',
        '--outputdir', path.join(job.dir, 'out'),
      ];
      // Bambu printers print sliced project files (.gcode.3mf with Metadata/plate_1.gcode inside).
      if (job.projectFile) args.push('--export-3mf', 'print.gcode.3mf');
      if (/\.(stl|obj|step|stp)$/i.test(job.modelPath)) args.push('--arrange', '1', '--orient', String(job.orient ? 1 : 0));
      // Never use Orca's --scale: it scales around the object's centre and leaves it floating
      // above the bed (supports then fill the gap, or it fails with "empty first layer").
      // Scale STL geometry ourselves and set it on the bed instead.
      if (job.scale && Math.abs(job.scale - 1) > 1e-6) {
        if (!/\.stl$/i.test(job.modelPath)) throw new Error('Scaling only works for STL/OBJ files (use the preview). Scale 3MF/STEP models in your CAD or Creality Print.');
        const scaled = path.join(job.dir, 'scaled.stl');
        scaleStl(job.modelPath, scaled, job.scale);
        job.modelPath = scaled;
        job.adjustments = [`Scaled to ${Math.round(job.scale * 1000) / 10}% and set flat on the bed`];
      }
      args.push(job.modelPath);

      // Creality Print allows some values OrcaSlicer rejects ("x: 30 not in range [10, 18]").
      // Clamp them into range, note it, and retry.
      job.adjustments = job.adjustments || [];
      for (let attempt = 0; ; attempt++) {
        const mark = job.log.length;
        try {
          await this._exec(job, args);
          break;
        } catch (e) {
          const fresh = job.log.slice(mark);
          if (attempt >= 8) throw e;
          // Unknown template variable: "<key> Parsing error at line N: Not a variable name\n<line>\n   ^"
          const pe = fresh.match(/(\w+) Parsing error at line \d+: Not a variable name\r?\n(.*)\r?\n( *)\^/);
          if (pe) {
            const ident = (pe[2].slice(pe[3].length).match(/^\w+/) || [])[0];
            // Used as a condition ({if x}, !x, x || y) -> false, otherwise a number -> 0.
            const boolish = ident && new RegExp(`(\bif|\belsif|!|\|\||&&)\s*${ident}\b(?!\s*[<>=!+*/-])`).test(pe[2]);
            if (!ident || !substituteVar(machine, ident, boolish ? false : 0)) throw e;
            fs.writeFileSync(mPath, JSON.stringify(machine, null, 2));
            job.adjustments.push(`G-code variable "${ident}" is Creality-only; used ${boolish ? 'false' : '0'}`);
            job.log += '\n--- retrying with adjusted G-code ---\n';
            continue;
          }
          // Model doesn't fit as placed: let Arrange rotate it on the bed (a slightly too-wide part
          // often fits at an angle). If that still fails, explain with real sizes.
          // Orca also writes a side log (00000.log in the job dir); with --allow-rotations the
          // console only says "return -50" and the reason ("Nothing to be sliced") is in there.
          let side = '';
          try { side = fs.readdirSync(job.dir).filter((f) => /^\d+\.log$/.test(f)).map((f) => fs.readFileSync(path.join(job.dir, f), 'utf8')).join('\n'); } catch {}
          const notInside = /No object is fully inside the print volume|Nothing to be sliced/i;
          if (notInside.test(fresh) || (args.includes('--allow-rotations') && /return -50\b/.test(fresh) && notInside.test(side))) {
            if (!args.includes('--allow-rotations')) {
              args.splice(args.length - 1, 0, '--allow-rotations');
              job.adjustments.push('Model didn\'t fit the bed as placed, so OrcaSlicer was allowed to rotate it on the plate');
              job.log += '\n--- retrying with rotation allowed ---\n';
              continue;
            }
            throw new Error(tooBigMessage(job.modelPath, machine, 1));
          }
          const fixes = [...fresh.matchAll(/^(\w+): (.+?) not in range \[([-\d.]+), ([-\d.]+)\]/gm)];
          if (!fixes.length) throw e;
          const files = { machine: [mPath, machine], process: [pPath, proc] };
          for (const [, key, val, lo, hi] of fixes) {
            const clamp = (v) => String(Math.min(Number(hi), Math.max(Number(lo), Number(v))));
            let hit = false;
            for (const [p, obj] of Object.values(files)) {
              if (key in obj) { obj[key] = Array.isArray(obj[key]) ? obj[key].map(clamp) : clamp(obj[key]); fs.writeFileSync(p, JSON.stringify(obj, null, 2)); hit = true; }
            }
            job.filaments.forEach((f, i) => {
              const p = path.join(job.dir, `filament_${i}.json`);
              const obj = JSON.parse(fs.readFileSync(p, 'utf8'));
              if (key in obj) { obj[key] = Array.isArray(obj[key]) ? obj[key].map(clamp) : clamp(obj[key]); fs.writeFileSync(p, JSON.stringify(obj, null, 2)); hit = true; }
            });
            if (!hit) throw e;
            job.adjustments.push(`${key}: ${val} → clamped to [${lo}, ${hi}] (OrcaSlicer limit)`);
          }
          job.log += '\n--- retrying with adjusted values ---\n';
        }
      }

      const out = path.join(job.dir, 'out');
      const gcode = fs.readdirSync(out).find((f) => f.endsWith('.gcode'));
      if (!gcode) throw new Error('OrcaSlicer finished but produced no G-code (see log)');
      const base = job.modelName.replace(/\.(stl|3mf|obj|step|stp)$/i, '').replace(/[^\w.-]+/g, '_');
      const fil = String(job.filaments[0] || '').split(' @')[0].replace(/[^\w.-]+/g, '_');
      job.gcodeName = `${base}_${fil}.gcode`;
      job.gcodePath = path.join(out, gcode);
      if (job.projectFile) {
        const proj = path.join(out, 'print.gcode.3mf');
        if (!fs.existsSync(proj)) throw new Error('OrcaSlicer did not write the .gcode.3mf project this printer needs');
        job.projectPath = proj;
        job.projectName = `${base}_${fil}.gcode.3mf`;
      }
      job.stats = parseGcodeStats(job.gcodePath);
      const statFile = fs.readdirSync(out).find((f) => f.endsWith('.statistics.json'));
      if (statFile) { try { job.statistics = summariseStats(JSON.parse(fs.readFileSync(path.join(out, statFile), 'utf8'))); } catch {} }
      job.status = 'done';
    } catch (e) {
      job.status = 'failed';
      job.error = e.message;
    } finally {
      job.finishedAt = Date.now();
      fs.writeFileSync(path.join(job.dir, 'job.json'), JSON.stringify(this.public(job), null, 2));
    }
  }

  _exec(job, args) {
    return new Promise((resolve, reject) => {
      // AppImage-extracted Orca is a GUI app; --slice runs without a display.
      const child = spawn(this.cfg.orcaPath, args, { cwd: job.dir, env: { ...process.env, QT_QPA_PLATFORM: 'offscreen', GDK_BACKEND: 'x11', HOME: job.dir } });
      const add = (d) => { job.log += d.toString(); if (job.log.length > 200_000) job.log = job.log.slice(-100_000); };
      child.stdout.on('data', add);
      child.stderr.on('data', add);
      const t = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`slicing timed out after ${this.cfg.timeoutSec}s`)); }, this.cfg.timeoutSec * 1000);
      child.on('error', (e) => { clearTimeout(t); reject(e); });
      child.on('close', (code) => {
        clearTimeout(t);
        fs.writeFileSync(path.join(job.dir, 'orca.log'), job.log);
        if (code === 0) resolve();
        else reject(new Error(`OrcaSlicer exited with code ${code}: ${lastError(job.log)}`));
      });
    });
  }
}

/** Replace a template variable with a literal in every *_gcode field. Returns true if anything changed. */
function substituteVar(machine, name, value) {
  let changed = false;
  const re = new RegExp(`\\b${name}\\b(?!\\s*=)`, 'g');
  for (const k of Object.keys(machine)) {
    if (!/gcode$/.test(k) || typeof machine[k] !== 'string') continue;
    const next = machine[k].replace(re, String(value));
    if (next !== machine[k]) { machine[k] = next; changed = true; }
  }
  return changed;
}

function lastError(log) {
  // Prefer OrcaSlicer's own explanation over its generic "run found error, return -N, exit..." line.
  const lines = log.split('\n').map((l) => l.trim()).filter((l) => l && !/^run found error|^---/.test(l));
  const useful = lines.filter((l) => /error|fail|invalid|not |no object|outside|exceed|can't|cannot|empty/i.test(l));
  return (useful.pop() || lines.pop() || log.trim().split('\n').pop() || '').slice(0, 300);
}

/** Write a uniformly scaled copy of an STL (binary or ASCII) as binary STL, centred in XY and sitting on Z=0. */
export function scaleStl(src, dest, k) {
  const d = fs.readFileSync(src);
  const tris = [];
  const n = d.length >= 84 ? d.readUInt32LE(80) : 0;
  if (d.length === 84 + n * 50) {
    for (let i = 0; i < n; i++) {
      const o = 84 + i * 50 + 12;
      const t = [];
      for (let j = 0; j < 9; j++) t.push(d.readFloatLE(o + j * 4));
      tris.push(t);
    }
  } else {
    let cur = [];
    for (const m of d.toString('latin1').matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/g)) {
      cur.push(+m[1], +m[2], +m[3]);
      if (cur.length === 9) { tris.push(cur); cur = []; }
    }
  }
  if (!tris.length) throw new Error('STL has no triangles');
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (const t of tris) for (let j = 0; j < 9; j++) { const a = j % 3; if (t[j] < mn[a]) mn[a] = t[j]; if (t[j] > mx[a]) mx[a] = t[j]; }
  const off = [-(mn[0] + mx[0]) / 2, -(mn[1] + mx[1]) / 2, -mn[2]];
  const out = Buffer.alloc(84 + tris.length * 50);
  out.write('K2 Studio scaled STL', 0, 'ascii');
  out.writeUInt32LE(tris.length, 80);
  tris.forEach((t, i) => {
    const o = 84 + i * 50;
    const p = t.map((v, j) => (v + off[j % 3]) * k);
    // Recompute the facet normal (scaling keeps direction, but ASCII sources may have none).
    const ux = p[3] - p[0], uy = p[4] - p[1], uz = p[5] - p[2], vx = p[6] - p[0], vy = p[7] - p[1], vz = p[8] - p[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    out.writeFloatLE(nx / len, o); out.writeFloatLE(ny / len, o + 4); out.writeFloatLE(nz / len, o + 8);
    p.forEach((v, j) => out.writeFloatLE(v, o + 12 + j * 4));
  });
  fs.writeFileSync(dest, out);
}

/** Bounding box (mm) of an STL, binary or ASCII; null for other formats. */
export function stlSize(file) {
  if (!/\.stl$/i.test(file)) return null;
  const d = fs.readFileSync(file);
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  const add = (x, y, z) => { [x, y, z].forEach((v, i) => { if (v < mn[i]) mn[i] = v; if (v > mx[i]) mx[i] = v; }); };
  const n = d.length >= 84 ? d.readUInt32LE(80) : 0;
  if (d.length === 84 + n * 50) {
    for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) { const o = 84 + i * 50 + 12 + k * 12; add(d.readFloatLE(o), d.readFloatLE(o + 4), d.readFloatLE(o + 8)); }
  } else {
    for (const m of d.toString('latin1').matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/g)) add(+m[1], +m[2], +m[3]);
  }
  if (!Number.isFinite(mn[0])) return null;
  return mx.map((v, i) => Math.round((v - mn[i]) * 10) / 10);
}

function tooBigMessage(modelPath, machine, scale = 1) {
  const area = Array.isArray(machine.printable_area) ? machine.printable_area : String(machine.printable_area || '').split(',');
  const pts = area.map((p) => String(p).split('x').map(Number));
  const bedX = pts.length ? Math.max(...pts.map((p) => p[0])) - Math.min(...pts.map((p) => p[0])) : null;
  const bedY = pts.length ? Math.max(...pts.map((p) => p[1])) - Math.min(...pts.map((p) => p[1])) : null;
  const bedZ = Number(machine.printable_height) || null;
  const size = (() => { try { return stlSize(modelPath); } catch { return null; } })();
  const bed = bedX ? `${bedX} × ${bedY} × ${bedZ} mm` : 'the bed';
  if (!size) return `The model doesn't fit on the print bed (${bed}), even rotated. Scale it down or split it.`;
  const [x, y, z] = size.map((v) => Math.round(v * scale * 10) / 10);
  const tooTall = bedZ && z > bedZ;
  // Scale (relative to the original file) that fits flat with a 2 mm margin, ignoring rotation.
  let hint = ' Scale it down, lay it on a different side, or split it.';
  if (bedX && bedY && bedZ) {
    const k = Math.min((Math.min(bedX, bedY) - 4) / Math.max(x, y), (bedZ - 2) / z);
    const pct = Math.floor(scale * k * 100);
    if (k < 1 && pct >= 50) hint = ` Scaling to about ${pct}% would fit (Quick overrides → Scale %). Check that's OK for a part that has to fit something; otherwise split it.`;
  }
  return `The model is ${x} × ${y} × ${z} mm and doesn't fit the print volume (${bed})${tooTall ? ': it\'s too tall' : ', even rotated on the bed'}.${hint}`;
}

/** Read Orca/Creality-style comments from the G-code head and tail. */
export function parseGcodeStats(file) {
  const fd = fs.openSync(file, 'r');
  const size = fs.fstatSync(fd).size;
  const read = (pos, len) => { const b = Buffer.alloc(len); const n = fs.readSync(fd, b, 0, len, pos); return b.subarray(0, n).toString(); };
  const text = read(0, Math.min(size, 300_000)) + '\n' + read(Math.max(0, size - 300_000), Math.min(size, 300_000));
  fs.closeSync(fd);
  const pick = (re) => { const m = text.match(re); return m ? m[1].trim() : null; };
  const nums = (s) => (s ? s.split(',').map((x) => Number(x.trim())).filter((n) => !Number.isNaN(n)) : []);
  const mm = nums(pick(/; filament used \[mm\] = ([^\n]+)/));
  const g = nums(pick(/; filament used \[g\] = ([^\n]+)/));
  const cost = nums(pick(/; filament cost = ([^\n]+)/));
  return {
    sizeBytes: size,
    // Orca/Creality: "; estimated printing time (normal mode) = 1h 2m"; Bambu: "; model printing time: 9m; total estimated time: 15m"
    estimatedTime: pick(/; (?:estimated printing time \(normal mode\)|total estimated time|model printing time) ?[=:] ([^\n;]+)/),
    estimatedSec: parseDur(pick(/; (?:estimated printing time \(normal mode\)|total estimated time) ?[=:] ([^\n;]+)/)),
    filamentMm: mm.reduce((a, b) => a + b, 0) || null,
    filamentGrams: g.reduce((a, b) => a + b, 0) || null,
    filamentCost: cost.reduce((a, b) => a + b, 0) || null,
    perFilamentGrams: g,
    layers: Number(pick(/; total layer number: (\d+)/) || pick(/;LAYER_COUNT:(\d+)/)) || null,
  };
}

function parseDur(s) {
  if (!s) return null;
  let t = 0;
  for (const [, n, u] of s.matchAll(/(\d+)\s*([dhms])/g)) t += Number(n) * { d: 86400, h: 3600, m: 60, s: 1 }[u];
  return t || null;
}

function summariseStats(st) {
  // Shape differs between Orca versions; keep the totals we recognise.
  const pick = (o, ...keys) => keys.map((k) => o?.[k]).find((v) => v !== undefined);
  return { printTime: pick(st, 'print_time', 'total_time', 'prediction'), filament: pick(st, 'filament', 'filaments', 'total_filament') };
}
