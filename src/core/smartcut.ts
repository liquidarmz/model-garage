import type { CrossSection, Manifold } from 'manifold-3d';
import { type Plane, getKernel, fromSolid, solidBounds, worldToPlane, planeBasis, normalize, cross, sectionAt, simplified } from './geometry';
import { type CutSpec, newId } from './pipeline';
import { cutLocally, regionDistance } from './localCut';
import { type PrinterProfile, PLATE_MARGIN, fitsPrinterAnyOrientation } from './printers';
import type { Vec3 } from './mesh';
import { supportEstimate } from './orient';
import { VisibilityMap } from './visibility';

export type PlanKind = 'fewest' | 'hidden' | 'easy' | 'claude';

export interface PlanPreset {
  kind: PlanKind;
  name: string;
  tagline: string;
  /** Split at natural necks this strong even when the part already fits. Infinity = only split to fit. */
  neckMin: number;
  maxParts: number;
  w: { neck: number; hide: number; short: number; balance: number; room: number; flat: number };
}

export const PRESETS: PlanPreset[] = [
  {
    kind: 'hidden', name: 'Hidden seams', tagline: 'Short seams at natural narrow points, in the least visible spots.',
    neckMin: 0.35, maxParts: 6, w: { neck: 2.4, hide: 2, short: 1.5, balance: 0.4, room: 1, flat: 0 },
  },
  {
    kind: 'fewest', name: 'Fewest parts', tagline: 'Only cuts what it must to fit your printer.',
    neckMin: Infinity, maxParts: 24, w: { neck: 1.2, hide: 1.2, short: 1, balance: 1, room: 1, flat: 0.2 },
  },
  {
    kind: 'easy', name: 'Easy printing', tagline: 'Flat, level cuts so parts sit on the plate with fewer supports.',
    neckMin: 0.45, maxParts: 4, w: { neck: 1, hide: 0.5, short: 0.6, balance: 0.8, room: 1.2, flat: 2 },
  },
];

/** One place the model could be cut: a single region of one plane. */
export interface Candidate {
  plane: Plane;
  anchor: Vec3;
  area: number;
  perimeter: number;
  /** 0-1, how much thinner this spot is than what it joins. */
  neck: number;
  /** 0-1, how suddenly the model widens right next to this spot (an ear on a head, an arm on a body). */
  joint: number;
  /** Smaller side's share of the volume, 0-0.5. */
  balance: number;
  /** A 5 mm connector fits. */
  room: boolean;
  /** Share of viewing angles the seam can be seen from, 0-1. */
  seen: number;
  /** Seam outline in model coordinates, one closed loop per entry. */
  outline: Vec3[][];
}

export interface PlanScores {
  /** Null when there are no seams to judge. */
  hidden: number | null;
  printability: number;
  simplicity: number;
  overall: number;
}

export interface SplitPlan {
  id: string;
  preset: PlanPreset;
  cuts: CutSpec[];
  partCount: number;
  allFit: boolean;
  scores: PlanScores;
  summary: string;
}

const SLICES = 40;
/** A seam on an open, rounded surface is seen from about this share of angles. */
const OPEN_SURFACE = 0.6;

const D = Math.SQRT1_2;
/** Level, upright and diagonal directions, so posed limbs get square cuts too. */
const DIRECTIONS: Vec3[] = [
  [0, 0, 1], [1, 0, 0], [0, 1, 0],
  [D, 0, D], [D, 0, -D], [0, D, D], [0, D, -D], [D, D, 0], [D, -D, 0],
];

type Pt = [number, number];

const signedArea = (poly: Pt[]) => poly.reduce((s, [x, y], i) => { const [X, Y] = poly[(i + 1) % poly.length]; return s + (x * Y - X * y) / 2; }, 0);

/** Only the outer outline shows on the model; hollow models have an inner one too. */
function outer(cs: CrossSection): Pt[][] {
  return (cs.toPolygons() as Pt[][]).filter((p) => signedArea(p) > 0);
}
const filledArea = (cs: CrossSection) => outer(cs).reduce((s, p) => s + signedArea(p), 0);
const outerLength = (cs: CrossSection) => outer(cs).reduce((s, p) => s + p.reduce((l, a, i) => { const b = p[(i + 1) % p.length]; return l + Math.hypot(b[0] - a[0], b[1] - a[1]); }, 0), 0);

/**
 * How big a region is as a shape. An open shell cut across is a thin C or U,
 * which is no narrow point: it counts as the space it wraps around.
 */
function bulk(cs: CrossSection): number {
  const area = filledArea(cs), round = (4 * Math.PI * area) / outerLength(cs) ** 2;
  if (round >= 0.3) return area;
  const hull = cs.hull(), wrapped = hull.area(), t = Math.min(1, (0.3 - round) / 0.2);
  hull.delete();
  return area + (wrapped - area) * t;
}

interface Node {
  slice: number;
  cs: CrossSection;
  /** The region with its hollow filled in. Thin walls of neighboring slices often miss each other; these don't. */
  filled: CrossSection;
  /** Size as a shape, so hollow models measure like solid ones. */
  area: number;
  box: [number, number, number, number];
  up: number[];
  down: number[];
}

function outlineOf(cs: CrossSection, plane: Plane): Vec3[][] {
  const { u, v, n } = planeBasis(plane.normal);
  return outer(cs).map((poly) => poly.map(([x, y]) => [0, 1, 2].map((k) => u[k] * x + v[k] * y + n[k] * plane.offset) as Vec3));
}

/** Points about `gap` mm apart along a region's outline. */
function walk(loops: Vec3[][], gap: number): Vec3[] {
  const out: Vec3[] = [];
  for (const loop of loops) {
    let carry = 0;
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i], b = loop[(i + 1) % loop.length];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
      let t = gap - carry;
      while (t <= len) {
        out.push([0, 1, 2].map((k) => a[k] + ((b[k] - a[k]) * t) / len) as Vec3);
        t += gap;
      }
      carry = len - (t - gap);
    }
  }
  return out.length ? out : loops.flat();
}

/** A point well inside the region (its centroid can fall outside when it is concave). */
function insidePoint(cs: CrossSection): Pt {
  let cur = cs, r = Math.sqrt(cs.area()) / 3;
  for (let i = 0; i < 8 && r > 0.05; i++, r *= 0.6) {
    const next = cur.offset(-r, 'Round');
    if (next.isEmpty()) { next.delete(); continue; }
    if (cur !== cs) cur.delete();
    cur = next;
  }
  const comps = cur.decompose().sort((a, b) => b.area() - a.area());
  const box = cs.bounds();
  const poly = (comps[0]?.toPolygons() as Pt[][] | undefined)?.[0] ?? [[(box.min[0] + box.max[0]) / 2, (box.min[1] + box.max[1]) / 2] as Pt];
  const c = poly.reduce((s, p) => [s[0] + p[0] / poly.length, s[1] + p[1] / poly.length] as Pt, [0, 0] as Pt);
  for (const x of comps) x.delete();
  if (cur !== cs) cur.delete();
  return c;
}

function hasRoom(cs: CrossSection): boolean {
  const inner = cs.offset(-(2.5 + 0.15 + 1.6), 'Round');
  const ok = !inner.isEmpty();
  inner.delete();
  return ok;
}

function toWorldPoint(p: Pt, plane: Plane): Vec3 {
  const { u, v, n } = planeBasis(plane.normal);
  return [0, 1, 2].map((k) => u[k] * p[0] + v[k] * p[1] + n[k] * plane.offset) as Vec3;
}

/**
 * Slice the solid along one direction and link regions that sit on top of
 * each other. Taking one region out of that chain shows what a cut there
 * would free, how big it is, and how much the model narrows.
 */
function sliceAlong(solid: Manifold, normal: Vec3, fill: (cs: CrossSection) => CrossSection): Omit<Candidate, 'seen'>[] {
  const local = solid.transform(worldToPlane(normal) as never);
  const bb = solidBounds(local);
  const lo = bb.min[2], len = bb.max[2] - lo;
  const nodes: Node[] = [];
  const offs: number[] = [];
  let prev: number[] = [];
  if (len >= 4) for (let s = 0; s < SLICES; s++) {
    const off = lo + len * (0.015 + 0.97 * (s / (SLICES - 1)));
    offs.push(off);
    const whole = local.slice(off);
    const cur: number[] = [];
    for (const cs of whole.decompose()) {
      const area = bulk(cs);
      if (filledArea(cs) < 0.5) { cs.delete(); continue; }
      const r = cs.bounds();
      const id = nodes.length;
      nodes.push({ slice: s, cs, filled: fill(cs), area, box: [r.min[0], r.min[1], r.max[0], r.max[1]], up: [], down: [] });
      cur.push(id);
      for (const o of prev) {
        const a = nodes[id].box, b = nodes[o].box;
        if (a[0] > b[2] || b[0] > a[2] || a[1] > b[3] || b[1] > a[3]) continue;
        const x = nodes[id].filled.intersect(nodes[o].filled), shared = x.area();
        x.delete();
        if (shared > 0.03 * Math.min(area, nodes[o].area)) { nodes[id].down.push(o); nodes[o].up.push(id); }
      }
    }
    whole.delete();
    prev = cur;
  }
  local.delete();
  const total = nodes.reduce((s, n) => s + n.area, 0) || 1;
  const reach = (from: number[], block: number) => {
    const seen = new Set<number>([block, ...from]);
    const stack = [...from];
    let sum = 0, max = 0;
    while (stack.length) {
      const n = nodes[stack.pop()!];
      sum += n.area; max = Math.max(max, n.area);
      for (const o of [...n.up, ...n.down]) if (!seen.has(o)) { seen.add(o); stack.push(o); }
    }
    return { sum, max, seen };
  };
  const out: Omit<Candidate, 'seen'>[] = [];
  nodes.forEach((n, i) => {
    if (!n.up.length || !n.down.length) return;
    const above = reach(n.up, i);
    if (n.down.some((d) => above.seen.has(d))) return; // still joined some other way round
    const below = reach(n.down, i);
    const balance = Math.min(above.sum, below.sum) / total;
    if (balance < 0.004) return;
    const neck = Math.max(0, 1 - n.area / Math.min(above.max, below.max));
    // Keep only the narrowest slice of each stretch, plus evenly spaced ones for fitting.
    const near = [...n.up, ...n.down].map((o) => nodes[o].area);
    const joint = Math.max(0, 1 - n.area / Math.max(...near));
    if (joint < 0.45 && n.area > Math.min(...near) * 1.0001 && n.slice % 5) return;
    const plane = { normal, offset: offs[n.slice] };
    out.push({
      plane, anchor: toWorldPoint(insidePoint(n.cs), plane), area: n.area,
      perimeter: outerLength(n.cs), neck, joint, balance, room: hasRoom(n.cs), outline: outlineOf(n.cs, plane),
    });
  });
  for (const n of nodes) { n.cs.delete(); n.filled.delete(); }
  return out;
}

/** Every sensible place to cut this solid, unscored. */
export async function findCandidates(solid: Manifold, vis: VisibilityMap): Promise<Candidate[]> {
  const { CrossSection: Shape } = await getKernel();
  const fill = (cs: CrossSection) => new Shape(outer(cs), 'Positive');
  return DIRECTIONS.flatMap((d) => sliceAlong(solid, d, fill)).map((c) => ({ ...c, seen: vis.seenAlong(walk(c.outline, 2)) }));
}

/** 0 = on open surface in plain sight, 1 = can't be seen. */
export function hiddenness(seen: number): number {
  return Math.max(0, Math.min(1, 1 - seen / OPEN_SURFACE));
}

export function scoreCandidate(c: Candidate, preset: PlanPreset, scale: number): number {
  const w = preset.w;
  return w.neck * Math.max(c.neck, c.joint * 0.9) + w.hide * hiddenness(c.seen) + w.short * Math.max(0, 1 - c.perimeter / scale) +
    w.balance * Math.min(1, c.balance * 4) + w.room * (c.room ? 1 : 0) + w.flat * (Math.abs(c.plane.normal[2]) > 0.99 ? 1 : 0);
}

/** Region of a plane nearest the anchor, as a candidate's shape numbers. */
function measureAt(solid: Manifold, plane: Plane, anchor: Vec3) {
  const cs = sectionAt(solid, plane);
  const { u, v } = planeBasis(plane.normal);
  const p: Pt = [0, 1].map((i) => anchor.reduce((s, a, k) => s + a * (i ? v : u)[k], 0)) as Pt;
  const probe = cs.decompose();
  cs.delete();
  let best: CrossSection | null = null;
  for (const r of probe) {
    if (filledArea(r) < 0.5) continue;
    const b = r.bounds();
    if (p[0] < b.min[0] || p[0] > b.max[0] || p[1] < b.min[1] || p[1] > b.max[1]) continue;
    if (!best || r.area() < best.area()) best = r;
  }
  const res = best && { area: bulk(best), perimeter: outerLength(best), room: hasRoom(best), outline: outlineOf(best, plane), anchor: toWorldPoint(insidePoint(best), plane) };
  for (const r of probe) r.delete();
  return res;
}

/** Tilt and slide a cut a little to find the shortest, best hidden seam nearby. */
export function refineCandidate(solid: Manifold, vis: VisibilityMap, c: Candidate, diag: number): Candidate {
  const cost = (perimeter: number, seen: number) => perimeter * (0.4 + seen);
  let cur = c, curCost = cost(c.perimeter, c.seen);
  let angle = 14, slide = diag * 0.012;
  for (let round = 0; round < 4; round++) {
    const { u, v, n } = planeBasis(cur.plane.normal);
    const t = Math.tan((angle * Math.PI) / 180);
    const tries: { normal: Vec3; d: number }[] = [
      ...[u, v].flatMap((a) => [t, -t].map((k) => ({ normal: normalize([n[0] + a[0] * k, n[1] + a[1] * k, n[2] + a[2] * k]), d: 0 }))),
      { normal: n, d: slide }, { normal: n, d: -slide },
    ];
    let moved = false;
    for (const tr of tries) {
      const offset = tr.normal.reduce((s, x, k) => s + x * cur.anchor[k], 0) + tr.d;
      const at = cur.anchor.map((x, k) => x + tr.normal[k] * tr.d) as Vec3;
      const plane = { normal: tr.normal, offset };
      const m = measureAt(solid, plane, at);
      // A sudden drop means the plane slid off onto a different feature.
      if (!m || m.area < cur.area * 0.4 || (c.room && !m.room)) continue;
      const seen = vis.seenAlong(walk(m.outline, 2));
      const k = cost(m.perimeter, seen);
      if (k < curCost * 0.985) { cur = { ...c, ...m, plane, seen, }; curCost = k; moved = true; }
    }
    if (!moved) { angle /= 2; slide /= 2; }
  }
  return cur;
}

function size(s: Manifold): Vec3 {
  const b = solidBounds(s);
  return [b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]];
}

/** How far a box sticks out of the printer, best way round, mm. */
function overhang(sz: Vec3, printer: PrinterProfile): number {
  if (fitsPrinterAnyOrientation(sz, printer)) return 0;
  const a = [...sz].sort((x, y) => x - y), b = printer.volume.map((v) => v - PLATE_MARGIN * 2).sort((x, y) => x - y);
  return Math.max(0.1, a.reduce((s, v, i) => s + Math.max(0, v - b[i]), 0));
}

const facing = (n: Vec3) => {
  const a = n.map(Math.abs), m = Math.max(...a);
  return m < 0.97 ? 'Angled cut' : a[2] === m ? 'Level cut' : a[0] === m ? 'Upright cut, side to side' : 'Upright cut, front to back';
};

export function reasonsFor(c: Candidate): string[] {
  const r = [facing(c.plane.normal)];
  if (c.neck > 0.3) r.push(`natural narrow point (${Math.round(c.neck * 100)}% thinner than around it)`);
  else if (c.joint > 0.45) r.push('where a smaller part joins a bigger one');
  r.push(`${Math.round(c.perimeter)} mm seam, seen from about ${Math.round(c.seen * 100)}% of angles`);
  if (!c.room) r.push('too thin for connectors, glue only');
  return r;
}

export function toCut(c: Candidate, reasons = reasonsFor(c)): CutSpec {
  return { id: newId('cut'), plane: c.plane, anchor: c.anchor, neck: c.neck, seen: c.seen, seam: c.perimeter, reasons };
}

interface Ctx { vis: VisibilityMap; diag: number; printer: PrinterProfile; cache: Map<Manifold, Candidate[]> }

/** Recursively split until parts fit and no strong necks remain. */
async function planSolid(solid: Manifold, preset: PlanPreset, ctx: Ctx, cuts: CutSpec[], budget: { parts: number }, depth: number): Promise<void> {
  if (depth > 8) return;
  const over = overhang(size(solid), ctx.printer);
  if (!over && (preset.neckMin === Infinity || budget.parts >= preset.maxParts)) return;
  let raw = ctx.cache.get(solid);
  if (!raw) { raw = await findCandidates(solid, ctx.vis); if (depth === 0) ctx.cache.set(solid, raw); }
  const ranked = raw.map((c) => ({ c, s: scoreCandidate(c, preset, ctx.diag) })).sort((a, b) => b.s - a.s).map((x) => x.c);
  let pick: Candidate | undefined;
  if (over) {
    // Must split: of the best-looking cuts, take the first whose halves fit, else the one that helps most.
    let best = over;
    for (const c of spread(ranked.filter((x) => x.balance > 0.03), ctx.diag * 0.04).slice(0, 14)) {
      const r = await cutLocally(solid, c.plane, c.anchor);
      if (!r) continue;
      const left = Math.max(overhang(size(r.front), ctx.printer), overhang(size(r.back), ctx.printer));
      r.front.delete(); r.back.delete(); r.section.delete();
      if (left < best - 0.5) { best = left; pick = c; }
      if (left === 0) break;
    }
    pick ??= ranked[0];
  } else {
    pick = ranked.find((c) => c.neck >= preset.neckMin && c.room && c.balance > 0.015);
  }
  if (!pick) return;
  if (!(preset.kind === 'easy' && Math.abs(pick.plane.normal[2]) > 0.99)) {
    const better = refineCandidate(solid, ctx.vis, pick, ctx.diag);
    // Nudging must not undo a cut that makes the parts fit.
    if (better !== pick && over) {
      const [a, b] = [await cutLocally(solid, pick.plane, pick.anchor), await cutLocally(solid, better.plane, better.anchor)];
      const left = (r: typeof a) => (r ? Math.max(overhang(size(r.front), ctx.printer), overhang(size(r.back), ctx.printer)) : Infinity);
      if (left(b) <= left(a)) pick = better;
      for (const r of [a, b]) if (r) { r.front.delete(); r.back.delete(); r.section.delete(); }
    } else pick = better;
  }
  const r = await cutLocally(solid, pick.plane, pick.anchor);
  if (!r) return;
  r.section.delete();
  cuts.push(toCut(pick));
  budget.parts += 1;
  // Recurse into the larger half first so the budget goes where it matters.
  for (const h of [r.front, r.back].sort((a, b) => b.volume() - a.volume())) {
    await planSolid(h, preset, ctx, cuts, budget, depth + 1);
    h.delete();
  }
}

/** Keep the best candidate of each neighborhood. */
function spread(ranked: Candidate[], gap: number): Candidate[] {
  const out: Candidate[] = [];
  for (const c of ranked) if (!out.some((o) => Math.hypot(...o.anchor.map((v, k) => v - c.anchor[k])) < gap)) out.push(c);
  return out;
}

/** A lighter copy for planning (cuts are applied to the full model later). */
function lighten(solid: Manifold): { work: Manifold; diag: number } {
  const diag = Math.hypot(...size(solid));
  return { work: solid.numTri() > 40000 ? simplified(solid, diag * 0.0015) : solid, diag };
}

/** Produce one plan per preset, scored. */
export async function suggestPlans(solid: Manifold, printer: PrinterProfile): Promise<SplitPlan[]> {
  await getKernel();
  const { work, diag } = lighten(solid);
  const ctx: Ctx = { vis: new VisibilityMap(fromSolid(work)), diag, printer, cache: new Map() };
  const plans: SplitPlan[] = [];
  for (const preset of PRESETS) {
    const cuts: CutSpec[] = [];
    await planSolid(work, preset, ctx, cuts, { parts: 1 }, 0);
    plans.push(await scorePlan(work, preset, cuts, printer));
  }
  if (work !== solid) work.delete();
  const unique: SplitPlan[] = [];
  for (const p of plans) if (!unique.some((u) => samePlan(u, p))) unique.push(p);
  return unique;
}

/** A numbered shortlist of distinct cuts for Claude to choose from, best first. */
export async function shortlist(solid: Manifold, max = 24): Promise<Candidate[]> {
  await getKernel();
  const { work, diag } = lighten(solid);
  const vis = new VisibilityMap(fromSolid(work));
  const ranked = (await findCandidates(work, vis))
    // Skip long slashes across the middle of a shape: they follow nothing, and crowd out real choices.
    .filter((c) => (Math.max(c.neck, c.joint) > 0.08 || c.balance > 0.12) && (c.neck > 0.25 || c.perimeter < diag * 0.9))
    .map((c) => ({ c, s: scoreCandidate(c, PRESETS[0], diag) })).sort((a, b) => b.s - a.s).map((x) => x.c);
  const picked = spread(ranked, diag * 0.045).slice(0, max).map((c) => refineCandidate(work, vis, c, diag));
  if (work !== solid) work.delete();
  return spread(picked, diag * 0.03);
}

/** Turn chosen cuts into a full plan, adding cuts where a part still would not fit. */
export async function completePlan(solid: Manifold, printer: PrinterProfile, chosen: CutSpec[], preset: PlanPreset): Promise<SplitPlan> {
  await getKernel();
  const { work, diag } = lighten(solid);
  const cuts = [...chosen];
  const parts = await applyCuts(work, cuts);
  const extra: CutSpec[] = [];
  const fewest = PRESETS.find((p) => p.kind === 'fewest')!;
  if (parts.some((p) => overhang(size(p.s), printer) > 0)) {
    const ctx: Ctx = { vis: new VisibilityMap(fromSolid(work)), diag, printer, cache: new Map() };
    for (const p of parts) await planSolid(p.s, fewest, ctx, extra, { parts: 1 }, 1);
  }
  for (const p of parts) if (p.s !== work) p.s.delete();
  for (const c of extra) c.reasons = ['Added by the app so every part fits', ...c.reasons];
  const plan = await scorePlan(work, preset, [...cuts, ...extra], printer);
  if (work !== solid) work.delete();
  return plan;
}

function samePlan(a: SplitPlan, b: SplitPlan): boolean {
  if (a.cuts.length !== b.cuts.length) return false;
  return a.cuts.every((c, i) => {
    const d = b.cuts[i];
    return Math.hypot(...cross(c.plane.normal, d.plane.normal)) < 0.05 && Math.hypot(...c.anchor.map((v, k) => v - d.anchor[k])) < 2;
  });
}

/** Split without connectors. Returned solids are new, except when nothing was cut. */
async function applyCuts(solid: Manifold, cuts: CutSpec[]): Promise<{ s: Manifold; faces: Vec3[] }[]> {
  let parts: { s: Manifold; faces: Vec3[] }[] = [{ s: solid, faces: [] }];
  for (const c of cuts) {
    const order = parts.map((p, i) => ({ i, d: regionDistance(p.s, c) })).filter((x) => x.d < Infinity).sort((a, b) => a.d - b.d);
    if (!order.length) continue;
    const idx = order[0].i;
    const r = await cutLocally(parts[idx].s, c.plane, c.anchor);
    if (!r) continue;
    r.section.delete();
    const n = c.plane.normal, old = parts[idx];
    parts = parts.flatMap((p, i) => (i !== idx ? [p] : [
      { s: r.back, faces: [...old.faces, n] },
      { s: r.front, faces: [...old.faces, [-n[0], -n[1], -n[2]] as Vec3] },
    ]));
    if (old.s !== solid) old.s.delete();
  }
  return parts;
}

export async function scorePlan(solid: Manifold, preset: PlanPreset, cuts: CutSpec[], printer: PrinterProfile): Promise<SplitPlan> {
  const total = solid.volume();
  const parts = (await applyCuts(solid, cuts)).flatMap((p) => {
    const islands = p.s.decompose();
    if (p.s !== solid) p.s.delete();
    return islands.map((s) => ({ s, faces: p.faces }));
  }).filter((p) => { const keep = p.s.volume() > Math.min(1, total * 1e-5); if (!keep) p.s.delete(); return keep; });
  const allFit = parts.every((p) => fitsPrinterAnyOrientation(size(p.s), printer));
  let support = 0, area = 0;
  for (const p of parts) {
    const est = supportEstimate(p.s, p.faces[p.faces.length - 1]);
    support += est.overhangArea;
    area += est.totalArea;
    p.s.delete();
  }
  const supportFrac = area > 0 ? support / area : 0;
  // Longer seams count for more.
  const len = cuts.reduce((s, c) => s + (c.seam ?? 1), 0);
  const hidden = cuts.length ? cuts.reduce((s, c) => s + hiddenness(c.seen ?? OPEN_SURFACE) * (c.seam ?? 1), 0) / len : null;
  const printability = (allFit ? 1 : 0.3) * Math.max(0, 1 - supportFrac * 2.5);
  const simplicity = 1 / Math.sqrt(parts.length);
  const overall = hidden === null ? 0.65 * printability + 0.35 * simplicity : 0.4 * hidden + 0.4 * printability + 0.2 * simplicity;
  const pct = (v: number) => Math.round(v * 100);
  const summary = cuts.length === 0
    ? (allFit ? 'No cuts needed: the whole model fits your printer.' : 'Too big for your printer, and no good place to cut was found.')
    : `${parts.length} parts, ${cuts.length} cut${cuts.length > 1 ? 's' : ''}${allFit ? ', every part fits your printer' : ', some parts are still too big'}.`;
  return {
    id: newId('plan'), preset, cuts, partCount: parts.length, allFit,
    scores: { hidden: hidden === null ? null : pct(hidden), printability: pct(printability), simplicity: pct(simplicity), overall: pct(overall) },
    summary,
  };
}
