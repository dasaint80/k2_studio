// Phone alerts via a Home Assistant webhook (POST {"title","message"}).
// Fires on: print finished, error / paused (incl. AI detection), progress milestones,
// and low filament / "not enough filament to finish this job".
import { jsonStore } from './config.js';

const store = jsonStore('alerts-state.json', { sent: {}, history: [] });

export class Alerts {
  constructor(cfg, log = console) {
    this.cfg = cfg;
    this.log = log;
    this.data = store.read();
    this.prev = null;
  }

  async send(title, message, kind = 'info') {
    const entry = { at: Date.now(), title, message, kind, delivered: false };
    this.data.history.unshift(entry);
    this.data.history = this.data.history.slice(0, 100);
    if (this.cfg.webhookUrl) {
      try {
        const res = await fetch(this.cfg.webhookUrl, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title, message }), signal: AbortSignal.timeout(10_000),
        });
        entry.delivered = res.ok;
        if (!res.ok) this.log.warn?.(`alert webhook HTTP ${res.status}`);
      } catch (e) {
        this.log.warn?.(`alert webhook failed: ${e.message}`);
      }
    }
    store.write(this.data);
    return entry;
  }

  /** Send once per (job, key). */
  async once(jobId, key, title, message, kind) {
    const id = `${jobId}:${key}`;
    if (this.data.sent[id]) return;
    this.data.sent[id] = Date.now();
    const keys = Object.keys(this.data.sent);
    if (keys.length > 500) for (const k of keys.slice(0, keys.length - 500)) delete this.data.sent[k];
    await this.send(title, message, kind);
  }

  history() { return this.data.history; }

  /** Compare with the previous snapshot and fire alerts. `slots` comes from SpoolTracker.report(). */
  async evaluate(state, slots, label = null) {
    this.prevBy ||= new Map();
    const pid = state.id || 'printer';
    const prev = this.prevBy.get(pid);
    this.prevBy.set(pid, state);
    if (!state.connected || !prev) return;
    const job = `${pid}:${state.printId || state.file || 'nojob'}`;
    // With several printers, say which one ("Voron: Benchy.gcode finished").
    const name = `${label ? `${label}: ` : ''}${state.file || 'Print'}`;
    const c = this.cfg;

    if (c.finished && prev.status === 'printing' && (state.status === 'complete' || state.status === 'finished' || ((state.status === 'standby' || state.status === 'idle') && (prev.progress ?? 0) >= 99))) {
      await this.once(job, 'done', '✅ Print finished', `${name} finished${state.elapsedSec ? ` in ${fmtDur(state.elapsedSec)}` : ''}.`, 'done');
    }
    if (c.errors) {
      if (state.status === 'paused' && prev.status !== 'paused') {
        await this.once(job, `paused-${state.layer}`, '⏸️ Print paused', `${name} paused at layer ${state.layer ?? '?'} (${state.progress ?? '?'}%). Could be AI detection, filament runout or a manual pause.`, 'warn');
      }
      if (state.error && (!prev.error || prev.error.code !== state.error.code)) {
        await this.once(job, `err-${state.error.code}`, '⚠️ Printer error', `Error ${state.error.code}${state.error.message ? `: ${state.error.message}` : ''} on ${name}.`, 'error');
      }
      if ((state.status === 'error' || state.status === 'cancelled') && prev.status === 'printing') {
        await this.once(job, state.status, state.status === 'error' ? '⚠️ Print failed' : '🛑 Print cancelled', `${name} stopped at ${state.progress ?? '?'}%.`, 'error');
      }
    }
    if (state.status === 'printing' && state.progress != null) {
      for (const m of c.milestones || []) {
        if (state.progress >= m && (prev.progress ?? 0) < m) {
          await this.once(job, `m${m}`, `🖨️ ${m}% done`, `${name}: layer ${state.layer}/${state.totalLayers}, about ${fmtDur(state.remainingSec)} left.`, 'info');
        }
      }
    }
    for (const s of slots || []) {
      if (!s.loaded || s.remainingGrams == null) continue;
      if (s.active && s.job && !s.job.enough && state.status === 'printing') {
        await this.once(job, `short-${s.key}`, '🧵 Not enough filament', `${s.label} (${s.name || s.type}) has ~${s.remainingGrams} g but ${name} needs ~${s.job.needGrams} g more.`, 'warn');
      }
      if (c.lowFilamentGrams && s.remainingGrams < c.lowFilamentGrams && s.tracked) {
        await this.once(`spool-${s.key}-${Math.floor(Date.now() / 86_400_000)}`, 'low', '🧵 Filament low', `${label ? `${label} ` : ''}${s.label} (${s.name || s.type || 'filament'}) is down to ~${s.remainingGrams} g.`, 'warn');
      }
    }
  }
}

export function fmtDur(sec) {
  if (sec == null) return '?';
  const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
  return h ? `${h}h ${m}m` : `${m}m`;
}
