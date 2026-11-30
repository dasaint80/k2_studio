// Driver registry. To support a new brand: write src/drivers/<brand>.js extending PrinterDriver
// (or MoonrakerDriver for Klipper-based printers) and add it here.
import { MoonrakerDriver } from './moonraker.js';
import { CrealityDriver } from './creality.js';
import { OctoPrintDriver } from './octoprint.js';
import { PrusaLinkDriver } from './prusalink.js';
import { BambuDriver } from './bambu.js';
import { ElegooDriver } from './elegoo.js';
import { FlashforgeDriver } from './flashforge.js';

export const DRIVERS = [CrealityDriver, MoonrakerDriver, BambuDriver, PrusaLinkDriver, ElegooDriver, FlashforgeDriver, OctoPrintDriver];

export function driverClass(type) {
  const cls = DRIVERS.find((d) => d.type === type);
  if (!cls) { const e = new Error(`unknown printer type "${type}"`); e.statusCode = 400; throw e; }
  return cls;
}

/** Description for the "Add printer" form. */
export function driverInfo() {
  return DRIVERS.map((d) => ({ type: d.type, label: d.label, examples: d.examples, tested: !!d.tested, fields: d.fields }));
}
