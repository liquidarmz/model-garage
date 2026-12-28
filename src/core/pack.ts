import type { PrinterProfile } from './printers';

/** Footprint of a part as grid cells. */
export interface Footprint { nx: number; ny: number; cells: Uint8Array }

/** Grid used for packing, mm. */
export const CELL = 2;
/** Clear space kept between parts (room for brims), in cells. */
const GAP = 2;
/** The same when parts need supports: tree supports lean out past the part, and two of them must not meet. */
const SUPPORT_GAP = 4;

export interface PackItem {
  /** Footprints to try, best first (the same part turned on the plate). */
  turns: Footprint[];
  /** Needs supports. */
  supports?: boolean;
  /** Height, mm. */
  tall?: number;
  colors: number;
}

export interface Spot { plate: number; turn: number; /** Center on the plate, mm from its corner. */ x: number; y: number }

export interface PackResult { spots: Spot[]; plates: number; /** Corner of the prime tower per plate, or null when none is needed. */ towers: ([number, number] | null)[] }

interface Plate { nx: number; ny: number; x0: number; taken: Uint8Array; colors: number; tall: number; tower: [number, number] | null; items: number; cx: number; cy: number }

const bits = (n: number) => { let c = 0; for (; n; n &= n - 1) c++; return c; };

/** Prime tower room for a plate, mm: [width, depth]. */
export function towerSize(p: PrinterProfile, colors: number, tall = 0): [number, number] {
  // Measured from sliced plates: slicers keep it about square and at least this wide, however few colors there are. The rest is its brim.
  const side = (p.id === 'bambu-h2c' ? 42 : 34) + 3 * Math.max(0, colors - 4) + 8
    // Slicers widen a tall tower so it does not tip: 40 mm deep at 250 mm high.
    + 8 * Math.min(1, Math.max(0, (tall - 100) / 100));
  return [side, side];
}

function emptyPlate(p: PrinterProfile, colors: number): Plate {
  const [lo, hi] = p.reach ? (colors > 1 ? p.reach.both : p.reach.one) : [0, p.volume[0]];
  const edge = 2.5;
  const nx = Math.floor((hi - lo - edge * 2) / CELL), ny = Math.floor((p.volume[1] - edge * 2) / CELL);
  return { nx, ny, x0: lo + edge, taken: new Uint8Array(nx * ny), colors: 0, tall: 0, tower: null, items: 0, cx: nx / 2, cy: ny / 2 };
}

/** Grow a footprint so neighbors keep their distance. */
function grown(f: Footprint, by: number): Footprint {
  const nx = f.nx + by * 2, ny = f.ny + by * 2, cells = new Uint8Array(nx * ny);
  for (let j = 0; j < f.ny; j++) for (let i = 0; i < f.nx; i++) {
    if (!f.cells[j * f.nx + i]) continue;
    for (let b = 0; b <= by * 2; b++) for (let a = 0; a <= by * 2; a++) if ((a - by) ** 2 + (b - by) ** 2 <= by * by + 1) cells[(j + b) * nx + i + a] = 1;
  }
  return { nx, ny, cells };
}

/** Cells of a footprint as flat lists, outline first: collisions nearly always show there. */
function listed(f: Footprint): Int32Array {
  const rim: number[] = [], inner: number[] = [];
  const at = (i: number, j: number) => i >= 0 && j >= 0 && i < f.nx && j < f.ny && f.cells[j * f.nx + i];
  for (let j = 0; j < f.ny; j++) for (let i = 0; i < f.nx; i++) if (at(i, j)) (at(i - 1, j) && at(i + 1, j) && at(i, j - 1) && at(i, j + 1) ? inner : rim).push(i, j);
  return Int32Array.from([...rim, ...inner]);
}

function hits(p: Plate, list: Int32Array, dx: number, dy: number): boolean {
  for (let k = 0; k < list.length; k += 2) {
    const x = list[k] + dx, y = list[k + 1] + dy;
    if (x >= 0 && y >= 0 && x < p.nx && y < p.ny && p.taken[y * p.nx + x]) return true;
  }
  return false;
}

interface Shape { f: Footprint; own: Int32Array; wide: Int32Array }

/** Best free position for a shape: tight against what is there, or centered on an empty plate. */
function find(p: Plate, s: Shape, gap: number): { x: number; y: number; cost: number } | null {
  let best: { x: number; y: number; cost: number } | null = null;
  const mx = p.nx - s.f.nx, my = p.ny - s.f.ny;
  if (mx < 0 || my < 0) return null;
  const step = mx * my > 4000 ? 2 : 1;
  for (let y = 0; y <= my; y += y === my ? 1 : Math.min(step, my - y)) {
    for (let x = 0; x <= mx; x += x === mx ? 1 : Math.min(step, mx - x)) {
      const cost = Math.hypot(x + s.f.nx / 2 - p.cx, y + s.f.ny / 2 - p.cy);
      if (best && cost >= best.cost) continue;
      if (!hits(p, s.wide, x - gap, y - gap)) best = { x, y, cost };
    }
  }
  return best;
}

function mark(p: Plate, list: Int32Array, dx: number, dy: number) {
  for (let k = 0; k < list.length; k += 2) p.taken[(list[k + 1] + dy) * p.nx + list[k] + dx] = 1;
}

/** Keep a corner free for the prime tower, or null when no corner is left. */
function towerSpot(p: Plate, printer: PrinterProfile, colors: number, tall: number): [number, number] | null {
  const [w, d] = towerSize(printer, colors, tall).map((v) => Math.ceil(v / CELL));
  const free = (x: number, y: number) => {
    for (let j = y; j < y + d; j++) for (let i = x; i < x + w; i++) if (i < 0 || j < 0 || i >= p.nx || j >= p.ny || p.taken[j * p.nx + i]) return false;
    return true;
  };
  for (const [x, y] of [[0, p.ny - d], [p.nx - w, p.ny - d], [0, 0], [p.nx - w, 0], [Math.floor((p.nx - w) / 2), p.ny - d], [Math.floor((p.nx - w) / 2), 0], [0, Math.floor((p.ny - d) / 2)], [p.nx - w, Math.floor((p.ny - d) / 2)]]) {
    if (free(x, y)) return [p.x0 + (x + 2) * CELL, 2.5 + (y + 2) * CELL];
  }
  return null;
}

/**
 * Place parts on as few plates as possible by their real outlines, so parts
 * nest into each other's gaps. Plates printing several filaments keep room for
 * the prime tower. `groups` keeps parts apart: only equal numbers share a plate.
 * Returns null when a part does not fit an empty plate.
 */
export function pack(items: PackItem[], printer: PrinterProfile, groups?: number[], needTower = true, maxColors = 32): PackResult | null {
  const gap = items.some((i) => i.supports) ? SUPPORT_GAP : GAP;
  const shapes = items.map((it) => it.turns.map((f): Shape => ({ f, own: listed(f), wide: listed(grown(f, gap)) })));
  const order = items.map((_, i) => i).sort((a, b) => shapes[b][0].own.length - shapes[a][0].own.length);
  const plates: (Plate & { group: number })[] = [];
  const spots: Spot[] = new Array(items.length);
  const tryOn = (p: Plate & { group: number }, i: number): boolean => {
    const mix = p.colors | items[i].colors, many = bits(mix) > 1, tall = Math.max(p.tall, items[i].tall ?? 0);
    if (p.items && bits(mix) > maxColors) return false;
    if (many && printer.reach && printer.reach.both[1] - printer.reach.both[0] !== printer.reach.one[1] - printer.reach.one[0] && bits(p.colors) <= 1 && p.items) return false;
    const options = shapes[i].map((s, turn) => ({ turn, s, at: find(p, s, gap) })).filter((o) => o.at).sort((a, b) => a.at!.cost - b.at!.cost);
    for (const o of options) {
      const spare = p.taken.slice();
      const { x, y } = o.at!;
      mark(p, o.s.own, x, y);
      const tower = many && needTower ? towerSpot(p, printer, bits(mix), tall) : null;
      if (many && needTower && !tower) {
        // Shove the part toward one side and look again before giving up.
        let ok = false;
        for (const [sx, sy] of [[0, 0], [p.nx - o.s.f.nx, 0], [0, p.ny - o.s.f.ny], [p.nx - o.s.f.nx, p.ny - o.s.f.ny], [x, 0], [x, p.ny - o.s.f.ny], [0, y], [p.nx - o.s.f.nx, y]]) {
          p.taken.set(spare);
          if (hits(p, o.s.wide, sx - gap, sy - gap)) continue;
          mark(p, o.s.own, sx, sy);
          const t = towerSpot(p, printer, bits(mix), tall);
          if (t) { commit(p, i, o.turn, o.s, sx, sy, mix, t); ok = true; break; }
        }
        if (ok) return true;
        p.taken.set(spare);
        continue;
      }
      commit(p, i, o.turn, o.s, x, y, mix, tower);
      return true;
    }
    return false;
  };
  const commit = (p: Plate, i: number, turn: number, s: Shape, x: number, y: number, mix: number, tower: [number, number] | null) => {
    p.colors = mix; p.tall = Math.max(p.tall, items[i].tall ?? 0); p.tower = tower; p.items++;
    spots[i] = { plate: plates.indexOf(p as never), turn, x: p.x0 + (x + s.f.nx / 2) * CELL, y: 2.5 + (y + s.f.ny / 2) * CELL };
  };
  for (const i of order) {
    const group = groups?.[i] ?? 0;
    if (plates.some((p) => p.group === group && tryOn(p, i))) continue;
    const fresh = { ...emptyPlate(printer, bits(items[i].colors)), group };
    plates.push(fresh);
    if (!tryOn(fresh, i)) return null;
  }
  return { spots, plates: plates.length, towers: plates.map((p) => p.tower) };
}
