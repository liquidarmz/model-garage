import type { LayerStats, SupportStats } from './layers';
import type { PrinterProfile } from './printers';
import { flushVolume } from './flush';
import { GRAMS, RATE, TUNING } from './tuning';

/** One object as it stands on a plate. */
export interface Standing {
  layers: LayerStats;
  support: SupportStats;
  /** Length of the lines where two colors meet, mm. */
  border?: number;
}

export interface PlateEstimate {
  hours: number;
  /** Filament, g: the model itself, supports, and purge plus prime tower. */
  model: number;
  support: number;
  waste: number;
  swaps: number;
  colors: number;
}

export interface PrintSettings { walls: number; infill: number; supports: boolean }
export const STANDARD: PrintSettings = { walls: 2, infill: 15, supports: true };

/** Raw amounts the time and filament estimates are built from. */
export interface Features {
  layers: number;
  /** Outline length, m. */
  wall: number;
  /** Outline length in anything but the main color, m: each color gets its own walls inside the model. */
  painted: number;
  /** Outline length lost to stops and starts where colors meet, in units of 5 m². */
  border: number;
  /** Area inside the walls summed over layers, cm². */
  inside: number;
  /** Plastic if every layer were solid, cm³, and how much of `inside` is solid top or bottom skin, cm². */
  volume: number;
  solid: number;
  /** Hanging area, cm², the space under it, cm³, and the side surface of that space, cm². */
  hang: number;
  under: number;
  sides: number;
  /** Color changes in all, and the ones where a nozzle has to take on another filament. */
  swaps: number;
  own: number;
  /** Filament purged at color changes, cm³. */
  purge: number;
  /** Layers from the plate up to the last color change (how tall the prime tower gets). */
  towerLayers: number;
  colors: number;
}

const bits = (n: number) => { let c = 0; for (; n; n &= n - 1) c++; return c; };
const list = (mask: number) => { const l: number[] = []; for (let i = 0; i < 32; i++) if (mask & (1 << i)) l.push(i); return l; };

/** Cheapest order to print a layer's colors in, starting from the color the last layer ended on. */
class Changes {
  private memo = new Map<string, { cost: number; end: number }>();
  private table: number[][];
  constructor(table: number[][]) { this.table = table; }
  path(mask: number, from: number): { cost: number; end: number } {
    const key = `${mask}:${from}`;
    const known = this.memo.get(key);
    if (known) return known;
    let left = mask, at = from, cost = 0;
    if (from >= 0 && mask & (1 << from)) left &= ~(1 << from);
    // Greedy nearest color: within a few percent of the best order for the handful of colors in one layer.
    while (left) {
      let best = -1, low = Infinity;
      for (const c of list(left)) { const v = at < 0 ? 0 : this.table[at][c]; if (v < low) { low = v; best = c; } }
      cost += low; at = best; left &= ~(1 << best);
    }
    const r = { cost, end: at };
    this.memo.set(key, r);
    return r;
  }
}

/** Colors per layer for everything on a plate. */
function plateColors(items: Standing[]): Uint32Array {
  const out = new Uint32Array(Math.max(...items.map((i) => i.layers.count)));
  for (const i of items) for (let k = 0; k < i.layers.count; k++) out[k] |= i.layers.colors[k];
  return out;
}

/** Filament purged, mm³, and how often a nozzle has to take on another filament. */
function reloads(colors: Uint32Array, printer: PrinterProfile, palette: string[], nozzle: number): { purge: number; own: number } {
  const all = colors.reduce((a, b) => a | b, 0), used = list(all);
  if (used.length <= printer.heads) return { purge: 0, own: 0 };
  const table = palette.map((a) => palette.map((b) => flushVolume(a, b, nozzle)));
  const total = (mask: number) => {
    const ch = new Changes(table);
    let at = -1, purge = 0, own = 0;
    for (const c of colors) {
      const m = c & mask;
      if (!m) continue;
      own += bits(m) - (at < 0 || m & (1 << at) ? 1 : 0);
      const r = ch.path(m, at);
      purge += r.cost; at = r.end;
    }
    return { purge, own };
  };
  let best = total(all);
  if (printer.heads === 2 && used.length <= 9) {
    // Two nozzles: try every way of sharing the filaments between them, as the slicer does.
    for (let s = 1; s < 1 << (used.length - 1); s++) {
      let a = 0;
      used.forEach((c, i) => { if (s & (1 << i)) a |= 1 << c; });
      const x = total(a), y = total(all & ~a);
      if (x.purge + y.purge < best.purge) best = { purge: x.purge + y.purge, own: x.own + y.own };
    }
  }
  // Filaments beyond the number of nozzles share; the rest keep a clean nozzle each.
  const shared = Math.max(0, used.length - printer.nozzles) / used.length;
  if (printer.nozzles > printer.heads) best.purge *= shared;
  else if (printer.heads > 2) best = { purge: best.purge * shared, own: best.own * shared };
  return best;
}

export function features(items: Standing[], printer: PrinterProfile, palette: string[]): Features {
  const colors = plateColors(items);
  let swaps = 0, last = 0, towerLayers = 0;
  colors.forEach((c, k) => {
    if (!c) return;
    // The last color of one layer carries on into the next when both use it.
    const n = bits(c) - (last & c || !last ? 1 : 0);
    if (n > 0) towerLayers = k + 1;
    swaps += n;
    last = bits(c) > 1 && last & c ? c & ~(last & c & -(last & c)) || c : c;
  });
  const f: Features = { layers: colors.length, wall: 0, painted: 0, border: 0, inside: 0, volume: 0, solid: 0, hang: 0, under: 0, sides: 0, swaps, own: 0, purge: 0, towerLayers, colors: bits(colors.reduce((a, b) => a | b, 0)) };
  for (const { layers: l, support: s, border } of items) {
    let sum = 0, main = 0;
    for (const c of l.colorArea) { sum += c; main = Math.max(main, c); }
    f.painted += (sum - main) / l.h / 1000;
    f.border += (border ?? 0) / l.h / 1000;
    // Shells are about 1 mm thick under a top face and 0.6 mm above a bottom one.
    const under = Math.max(1, Math.round(1 / l.h)), over = Math.max(1, Math.round(0.6 / l.h));
    let near = 0;
    for (let k = 0; k < under - 1 && k < l.count; k++) near += l.top[k];
    for (let k = 0; k < l.count; k++) {
      near += l.bottom[k] - (k >= over ? l.bottom[k - over] : 0) + (k + under - 1 < l.count ? l.top[k + under - 1] : 0) - (k ? l.top[k - 1] : 0);
      f.solid += Math.min(near, Math.max(0, l.area[k] - l.wall[k] * 0.87)) / 100;
      f.volume += (l.area[k] * l.h) / 1000;
      f.wall += l.wall[k] / 1000;
      f.inside += Math.max(0, l.area[k] - l.wall[k] * 0.87) / 100;
    }
    f.hang += s.overhang / 100;
    f.under += s.volume / 1000;
    f.sides += s.sides / 100;
  }
  if (swaps) {
    const r = reloads(colors, printer, palette, TUNING[printer.id].nozzleVolume);
    f.purge = r.purge / 1000; f.own = r.own;
  }
  return f;
}

/** Time and filament for one plate. Rates were fitted to plates sliced in Bambu Studio and Orca. */
export function estimatePlate(items: Standing[], printer: PrinterProfile, palette: string[], s: PrintSettings = STANDARD): PlateEstimate {
  const f = features(items, printer, palette), t = TUNING[printer.id];
  // Rates are for 0.2 mm layers; thinner layers print about as fast per meter.
  const thick = items[0].layers.h / 0.2;
  const walls = 0.55 + 0.225 * s.walls, fill = 0.4 + 0.04 * s.infill;
  const body = RATE.wall * f.wall * walls + RATE.painted * f.painted + RATE.border * f.border + RATE.inside * (f.inside - f.solid) * fill + RATE.solid * f.solid + RATE.layer * f.layers;
  const props = s.supports ? RATE.hang * f.hang + RATE.sides * f.sides / thick : 0;
  const seconds = t.start + (body + props) * t.pace * (f.colors > 1 ? t.both : 1)
    + t.cross * (f.swaps - f.own) + t.own * f.own + t.purge * f.purge + t.tower * f.towerLayers;
  const dense = s.infill / 100, plain = GRAMS.wall * s.walls * f.wall + GRAMS.inside * (f.inside * dense + f.solid * (1 - dense));
  return {
    hours: seconds / 3600,
    // Thin walls can't hold more plastic than a solid block of the same shape.
    model: Math.min(plain * thick, f.volume * 1.24 * 1.03) + (GRAMS.painted * f.painted + GRAMS.border * f.border) * thick,
    support: s.supports ? GRAMS.hang * f.hang + GRAMS.sides * f.sides : 0,
    waste: f.purge * 1.26 + (t.towerG + t.towerMore * Math.max(0, f.colors - 2)) * f.towerLayers * thick,
    swaps: f.swaps,
    colors: f.colors,
  };
}
