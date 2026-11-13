// Usage: node scripts/slice-smoke.mjs model.stl "<process>" "<filament>"
import { ProfileLibrary } from '../src/profiles.js';
import { Slicer } from '../src/slicer.js';
import { loadConfig } from '../src/config.js';
const [model, proc = '0.20mm Standard @Creality K2 0.4 nozzle', fil = 'Hyper PLA @Creality K2 0.4 nozzle', plate = 'Textured PEI Plate', scalePct = '100'] = process.argv.slice(2);
const cfg = loadConfig();
const modelAbs = (await import('node:path')).resolve(model);
const s = new Slicer(cfg.slicer, new ProfileLibrary());
const j = s.submit({ modelPath: modelAbs, modelName: model.split('/').pop(), machine: cfg.slicer.defaultMachine, process: proc, filaments: [fil], overrides: { curr_bed_type: plate }, scale: Number(scalePct) / 100 });
const t0 = Date.now();
const iv = setInterval(() => {
  const g = s.get(j.id);
  if (g.status !== 'done' && g.status !== 'failed') return;
  clearInterval(iv);
  console.log(g.status, `${(Date.now() - t0) / 1000}s`, g.error || '');
  console.log('adjustments', g.adjustments, '\nstats', g.stats, '\ngcode', g.gcodeName);
  if (g.status === 'failed') console.log(g.logTail.slice(-1500));
}, 500);
