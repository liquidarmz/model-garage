import type { Manifold } from 'manifold-3d';
import { fromSolid } from './geometry';
import type { TriMesh, Vec3 } from './mesh';
import { triAdjacency, triangleNormalsAndAreas } from './mesh';
import { type LayerStats, type Rot, type SupportStats, UPRIGHT, layerStats, mulRot, rotDown, spin, supportStats, turnPositions } from './layers';
import { type PrintSettings, type Standing, estimatePlate } from './estimate';
import type { PrinterProfile } from './printers';
import type { SupportGuide } from './loaders';
import { CELL, type Footprint } from './pack';

/** A part ready for planning: full mesh, a light copy, and the points of its hull. */
export interface Part {
  name: string;
  mesh: TriMesh;
  light: TriMesh;
  hull: Float32Array;
  /** Flat sides it could rest on, biggest first. */
  rests: { down: Vec3; area: number }[];
  slot: number;
  volume: number;
  /** Length of the lines where two colors meet, mm. */
  border: number;
  /** Print exactly as the file has it: colors change at set heights, so turning or resizing would ruin them. */
  bands?: { z: number; slot: number }[];
  /** Support blockers and enforcers from the file; they only make sense while the part stands as it came. */
  guides?: SupportGuide[];
  /** Measurements already taken, by rotation and scale. */
  seen: Map<string, Standing & { size: Vec3 }>;
}

/** One way to stand a part, before turning it on the plate. */
export interface Pose extends Standing {
  rot: Rot;
  size: Vec3;
  /** Hours it would take alone, plus penalties for rough or risky printing. */
  cost: number;
  /** 0-1: likely to stay stuck to the plate. */
  steady: number;
  /** This is how the file had it. */
  asMade: boolean;
}

/** Break a solid down into what planning needs. */
export function preparePart(name: string, solid: Manifold, slot = 0): Part {
  const mesh = fromSolid(solid);
  if (mesh.colors && new Set(mesh.colors).size === 1) { slot = mesh.colors[0]; delete mesh.colors; }
  const box = solid.boundingBox();
  const diag = Math.hypot(...box.max.map((v, k) => v - box.min[k]));
  let light = mesh;
  if (mesh.indices.length > 90_000) {
    const plain = solid.asOriginal(), s = plain.simplify(diag * 0.0012);
    light = fromSolid(s);
    plain.delete(); s.delete();
  }
  const h = solid.hull(), hm = fromSolid(h);
  h.delete();
  return { name, mesh, light, hull: hm.positions, rests: restingSides(hm), slot, volume: solid.volume(), border: colorBorder(mesh), seen: new Map() };
}

/** Length of the edges shared by two triangles of different colors. */
export function colorBorder(m: TriMesh): number {
  if (!m.colors) return 0;
  const p = m.positions, own = triAdjacency(m), col = m.colors;
  let sum = 0;
  for (let t = 0; t < col.length; t++) for (let e = 0; e < 3; e++) {
    const o = own[t * 3 + e];
    if (o <= t || col[o] === col[t]) continue;
    const a = m.indices[t * 3 + e] * 3, b = m.indices[t * 3 + ((e + 1) % 3)] * 3;
    sum += Math.hypot(p[a] - p[b], p[a + 1] - p[b + 1], p[a + 2] - p[b + 2]);
  }
  return sum;
}

/** Sides of the convex hull, with nearly parallel faces counted together. */
function restingSides(hull: TriMesh): { down: Vec3; area: number }[] {
  const { normals, areas } = triangleNormalsAndAreas(hull);
  const order = Array.from(areas, (_, i) => i).sort((a, b) => areas[b] - areas[a]);
  const out: { down: Vec3; area: number }[] = [];
  for (const t of order) {
    const n: Vec3 = [normals[t * 3], normals[t * 3 + 1], normals[t * 3 + 2]];
    if (!areas[t]) continue;
    const near = out.find((o) => o.down[0] * n[0] + o.down[1] * n[1] + o.down[2] * n[2] > 0.998);
    if (near) near.area += areas[t]; else if (out.length < 400) out.push({ down: n, area: areas[t] });
  }
  return out.sort((a, b) => b.area - a.area);
}

/** Footprint and height for a rotation, using only the hull. */
function extent(hull: Float32Array, r: Rot): Vec3 {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < hull.length; i += 3) for (let k = 0; k < 3; k++) {
    const v = r[k * 3] * hull[i] + r[k * 3 + 1] * hull[i + 1] + r[k * 3 + 2] * hull[i + 2];
    if (v < lo[k]) lo[k] = v;
    if (v > hi[k]) hi[k] = v;
  }
  return [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
}

/** Room a printer offers: width, depth, height. Two-nozzle printers lose some width when both nozzles work. */
export function room(p: PrinterProfile, colors: number): Vec3 {
  const w = p.reach ? (colors > 1 ? p.reach.both[1] - p.reach.both[0] : p.reach.one[1] - p.reach.one[0]) : p.volume[0];
  // The nozzle lifts 3 mm at every filament change, and the printer refuses a file that lifts past its top.
  return [w - 6, p.volume[1] - 6, p.volume[2] - (colors > 1 ? 4 : 1)];
}

/** How much the part could grow (or must shrink, below 1) to fill the room, and the turn on the plate that allows it. */
export function bestFit(hull: Float32Array, r: Rot, space: Vec3): { scale: number; yaw: number } {
  let best = { scale: 0, yaw: 0 };
  for (let yaw = 0; yaw < 180; yaw += 5) {
    const e = extent(hull, mulRot(spin(yaw), r));
    const scale = Math.min(space[0] / e[0], space[1] / e[1], space[2] / e[2]);
    // Prefer the way it came unless turning really buys space.
    if (scale > best.scale * (best.scale >= 1 ? 1.15 : 1.004)) best = { scale, yaw };
  }
  return best;
}

export function directions(n: number): Vec3[] {
  return Array.from({ length: n }, (_, i) => {
    const z = 1 - (2 * i + 1) / n, r = Math.sqrt(1 - z * z), a = i * 2.399963;
    return [r * Math.cos(a), r * Math.sin(a), z];
  });
}

/** Every rotation worth trying: as made, on its flat sides, square to the axes and leaning. */
function rotations(part: Part): Rot[] {
  if (part.bands) return [UPRIGHT];
  const downs: Vec3[] = [[0, 0, -1]];
  const add = (d: Vec3) => { if (!downs.some((o) => o[0] * d[0] + o[1] * d[1] + o[2] * d[2] > 0.995)) downs.push(d); };
  for (const r of part.rests.slice(0, 16)) add(r.down);
  for (const d of [[0, 0, 1], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0]] as Vec3[]) add(d);
  for (const d of directions(26)) add(d);
  return downs.map(rotDown);
}

/** Sample every `f`-th layer, then stand each sample in for the layers it skipped. */
function stretched(l: LayerStats, f: number, h: number): LayerStats {
  const count = l.count * f;
  const spread = (a: Float32Array, k: number) => Float32Array.from({ length: count }, (_, i) => a[Math.floor(i / f)] * k);
  return { h, count, wall: spread(l.wall, 1), area: spread(l.area, 1), top: spread(l.top, 1 / f), bottom: spread(l.bottom, 1 / f), colors: Uint32Array.from({ length: count }, (_, i) => l.colors[Math.floor(i / f)]), colorArea: l.colorArea };
}

/** Measure a part standing a certain way. Turning it on the plate changes nothing here, so results are kept. */
export function measure(part: Part, rot: Rot, h: number, scale = 1, rough = false): Standing & { size: Vec3 } {
  const key = `${rot.map((v) => v.toFixed(3))}|${h}|${scale.toFixed(3)}|${rough}`;
  const known = part.seen.get(key);
  if (known) return known;
  const painted = !!part.mesh.colors, mesh = painted ? part.mesh : part.light;
  const r = rot.map((v) => v * scale) as Rot;
  const t = turnPositions(mesh.positions, r), f = rough ? 4 : 1;
  let layers = layerStats(t.p, mesh, t.min[2], t.max[2], h * f, part.slot);
  if (rough) layers = stretched(layers, f, h);
  if (part.bands) layers.colors.forEach((_, k) => { layers.colors[k] = 1 << (part.bands!.findLast((b) => b.z <= (k + 0.5) * h)?.slot ?? part.slot); });
  const l = painted ? turnPositions(part.light.positions, r) : t;
  // Support blockers are nearly always plain boxes, so their extent is close enough.
  const blocked = rot === UPRIGHT && scale === 1 ? part.guides?.filter((g) => g.role === 'support_blocker').map((g) => turnPositions(g.mesh.positions, r)) : undefined;
  const support = supportStats(l.p, part.light.indices, l.min, l.max, rough ? 56 : 96, undefined, blocked);
  const out = { layers, support, border: part.border * scale, size: [t.max[0] - t.min[0], t.max[1] - t.min[1], t.max[2] - t.min[2]] as Vec3 };
  part.seen.set(key, out);
  return out;
}

/** Extra "hours" for things a clock doesn't show: scars where support touched, and prints that may fall over. */
function worry(s: SupportStats, size: Vec3): { cost: number; steady: number } {
  const lean = size[2] / Math.sqrt(Math.max(1, s.contact));
  const steady = Math.max(0, Math.min(1, 1.35 - lean / 9));
  return { cost: (s.overhang / 100) * 0.03 + (1 - steady) * 1.5, steady };
}

/**
 * Best ways to stand a part on the plate, cheapest first. Painted parts are
 * judged on color changes too: turning a model so its colors stack up instead
 * of sitting side by side can save most of the print time.
 */
export function findPoses(part: Part, printer: PrinterProfile, palette: string[], s: PrintSettings, h: number, opts: { keep?: number; scale?: number; colors?: number } = {}): Pose[] {
  const k = opts.scale ?? 1, keep = opts.keep ?? 4;
  const painted = !!part.mesh.colors;
  const space = room(printer, opts.colors ?? (painted || part.bands ? 2 : 1)).map((v) => v / k) as Vec3;
  const judge = (rot: Rot, rough: boolean): Pose => {
    const m = measure(part, rot, h, k, rough);
    const e = estimatePlate([m], printer, palette, s), w = worry(m.support, m.size);
    return { ...m, rot, asMade: rot === UPRIGHT, steady: w.steady, cost: e.hours + w.cost + (e.waste + e.support) * 0.01 };
  };
  const first = rotations(part).filter((rot) => bestFit(part.hull, rot, space).scale >= 1).map((rot) => ({ rot: rot.every((v, i) => v === UPRIGHT[i]) ? UPRIGHT : rot, rough: 0 }));
  if (first.length > keep + 1) {
    for (const f of first) f.rough = judge(f.rot, true).cost;
    first.sort((a, b) => a.rough - b.rough);
  }
  const second = first.filter((f, i) => i < keep + 4 || f.rot === UPRIGHT).map((f) => judge(f.rot, false)).sort((a, b) => a.cost - b.cost);
  return second.filter((p, i) => i < keep || p.asMade);
}

/** Outline of a standing part on the packing grid, turned on the plate by `yaw` degrees and measured from its own corner. */
export function footprint(part: Part, m: Standing, rot: Rot, yaw: number, scale: number, grow = 1): Footprint & { w: number; d: number } {
  const turn = mulRot(spin(yaw), rot), hull = part.hull;
  const lo = [Infinity, Infinity], hi = [-Infinity, -Infinity], base = [Infinity, Infinity];
  for (let i = 0; i < hull.length; i += 3) for (let k = 0; k < 2; k++) {
    const v = (turn[k * 3] * hull[i] + turn[k * 3 + 1] * hull[i + 1] + turn[k * 3 + 2] * hull[i + 2]) * scale * grow;
    lo[k] = Math.min(lo[k], v); hi[k] = Math.max(hi[k], v);
    base[k] = Math.min(base[k], (rot[k * 3] * hull[i] + rot[k * 3 + 1] * hull[i + 1] + rot[k * 3 + 2] * hull[i + 2]) * scale);
  }
  const w = hi[0] - lo[0], d = hi[1] - lo[1], nx = Math.max(1, Math.ceil(w / CELL - 0.01)), ny = Math.max(1, Math.ceil(d / CELL - 0.01));
  const cells = new Uint8Array(nx * ny), s = m.support, a = (yaw * Math.PI) / 180, c = Math.cos(a), q = Math.sin(a);
  const parts = Math.ceil((s.cell * grow) / (CELL * 0.7));
  for (let j = 0; j < s.ny; j++) for (let i = 0; i < s.nx; i++) {
    if (!s.shadow[j * s.nx + i]) continue;
    for (let v = 0; v < parts; v++) for (let u = 0; u < parts; u++) {
      const x = (base[0] + (i - 1 + (u + 0.5) / parts) * s.cell) * grow, y = (base[1] + (j - 1 + (v + 0.5) / parts) * s.cell) * grow;
      const X = Math.floor((c * x - q * y - lo[0]) / CELL), Y = Math.floor((q * x + c * y - lo[1]) / CELL);
      if (X >= 0 && Y >= 0 && X < nx && Y < ny) cells[Y * nx + X] = 1;
    }
  }
  return { nx, ny, cells, w, d };
}
