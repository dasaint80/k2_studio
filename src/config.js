import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA = process.env.K2_DATA || path.join(ROOT, 'data');

function deepMerge(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) ? deepMerge(a?.[k] || {}, v) : v;
  }
  return out;
}

export function loadConfig() {
  const defaults = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));
  const file = process.env.K2_CONFIG || path.join(DATA, 'config.json');
  const user = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const cfg = deepMerge(defaults, user);
  if (process.env.K2_PRINTER_HOST) (cfg.printer ||= {}).host = process.env.K2_PRINTER_HOST; // only used to seed printers.json on first run
  if (process.env.K2_WEBHOOK_URL) cfg.alerts.webhookUrl = process.env.K2_WEBHOOK_URL;
  if (process.env.PORT) cfg.port = Number(process.env.PORT);
  fs.mkdirSync(DATA, { recursive: true });
  return cfg;
}

/** Small JSON-file store under data/. */
export function jsonStore(name, fallback, { mode } = {}) {
  const file = path.join(DATA, name);
  return {
    read() {
      try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return structuredClone(fallback); }
    },
    write(obj) {
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), mode ? { mode } : undefined);
      if (mode) fs.chmodSync(tmp, mode);
      fs.renameSync(tmp, file);
    },
  };
}
