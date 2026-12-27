import type { Manifold, CrossSection } from 'manifold-3d';
import { type Plane, getKernel, planeBasis, planeToWorld, sectionAt, solidBounds, splitSolid } from './geometry';
import type { Vec3 } from './mesh';

/** Thickness removed by a local cut. Far below what a printer can resolve. */
const KERF = 0.02;

export interface LocalCut {
  /** Side the normal points away from; its cut face lies exactly on the plane. */
  back: Manifold;
  /** Side the normal points to. */
  front: Manifold;
  /** The cut face, in plane-local 2D. Only the regions that were really cut. */
  section: CrossSection;
  /** Regions of the plane that were left joined. */
  spared: number;
}

type Pt = [number, number];

function inside(p: Pt, polys: Pt[][]): boolean {
  let c = false;
  for (const poly of polys) for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

/** Distance from a point to a region's outline; 0 when the point is inside. */
function distanceTo(p: Pt, polys: Pt[][]): number {
  if (inside(p, polys)) return 0;
  let best = Infinity;
  for (const poly of polys) for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
    const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
    best = Math.min(best, Math.hypot(p[0] - a[0] - dx * t, p[1] - a[1] - dy * t));
  }
  return best;
}

/**
 * Cut a solid at `anchor` only. A plain plane cut slices everything the plane
 * meets, so a neck cut would also take off a raised hand. This cuts the one
 * region of the plane under the anchor. If that alone doesn't free a piece
 * (the model loops back on itself, like a tail touching a hip), the next
 * nearest regions are cut too, until it does.
 * Returns null when the plane misses the solid. Never frees `solid`.
 */
export async function cutLocally(solid: Manifold, plane: Plane, anchor: Vec3): Promise<LocalCut | null> {
  const wasm = await getKernel();
  const full = sectionAt(solid, plane);
  if (full.isEmpty()) { full.delete(); return null; }
  const { u, v } = planeBasis(plane.normal);
  const at: Pt = [0, 1].map((i) => anchor.reduce((s, a, k) => s + a * (i ? v : u)[k], 0)) as Pt;
  const regions = full.decompose()
    .map((cs) => ({ cs, d: distanceTo(at, cs.toPolygons() as Pt[][]), area: cs.area() }))
    .sort((a, b) => a.d - b.d || b.area - a.area);
  const wholePlane = (): LocalCut | null => {
    const [front, back] = splitSolid(solid, plane);
    if (front.isEmpty() || back.isEmpty()) { front.delete(); back.delete(); full.delete(); return null; }
    return { front, back, section: full, spared: 0 };
  };
  const done = (r: LocalCut | null) => { for (const x of regions) x.cs.delete(); return r; };
  if (regions.length === 1) return done(wholePlane());

  const toWorld = planeToWorld(plane) as never;
  for (let n = 1; n < regions.length; n++) {
    const picked = wasm.CrossSection.union(regions.slice(0, n).map((r) => r.cs));
    const others = wasm.CrossSection.union(regions.slice(n).map((r) => r.cs));
    // Grow a little so shallow surfaces are cut right through, without nicking the neighbors.
    const grown = picked.offset(0.6, 'Round');
    const guard = others.offset(0.1, 'Round');
    const shape = grown.subtract(guard);
    const slab0 = shape.extrude(KERF);
    const slab = slab0.transform(toWorld);
    const cut = solid.subtract(slab);
    const pieces = cut.decompose();
    for (const x of [others, grown, guard, shape, slab0, slab, cut]) x.delete();
    const sides = sortPieces(pieces, plane, picked);
    if (sides) {
      const join = (list: Manifold[]) => (list.length === 1 ? list[0].translate([0, 0, 0]) : wasm.Manifold.compose(list));
      const back = join(sides.back), front = join(sides.front);
      for (const p of pieces) p.delete();
      full.delete();
      return done({ back, front, section: picked, spared: regions.length - n });
    }
    for (const p of pieces) p.delete();
    picked.delete();
  }
  return done(wholePlane());
}

/** Decide which side of the cut each piece belongs to, or null if the cut didn't separate anything. */
function sortPieces(pieces: Manifold[], plane: Plane, picked: CrossSection): { back: Manifold[]; front: Manifold[] } | null {
  const touches = (p: Manifold, offset: number) => {
    const cs = sectionAt(p, { normal: plane.normal, offset });
    const hit = cs.intersect(picked);
    const a = hit.area();
    cs.delete(); hit.delete();
    return a;
  };
  const min = picked.area() * 0.02;
  const back: Manifold[] = [], front: Manifold[] = [], loose: Manifold[] = [];
  for (const p of pieces) {
    const below = touches(p, plane.offset - 0.005), above = touches(p, plane.offset + KERF + 0.005);
    if (below > min && above > min) return null; // still one piece
    if (below > above) back.push(p); else if (above > 0) front.push(p); else loose.push(p);
  }
  if (!back.length || !front.length) return null;
  // Pieces that were already separate go with the side they sit on.
  for (const p of loose) {
    const b = solidBounds(p);
    const mid = plane.normal.reduce((s, n, k) => s + (n * (b.min[k] + b.max[k])) / 2, 0);
    (mid < plane.offset ? back : front).push(p);
  }
  return { back, front };
}

/** How far the nearest region of the cut's plane is from its anchor, on this solid. */
export function regionDistance(solid: Manifold, cut: { plane: Plane; anchor: Vec3 }): number {
  const b = solidBounds(solid);
  if (!cut.anchor.every((v, k) => v >= b.min[k] - 5 && v <= b.max[k] + 5)) return Infinity;
  const cs = sectionAt(solid, cut.plane);
  if (cs.isEmpty()) { cs.delete(); return Infinity; }
  const { u, v } = planeBasis(cut.plane.normal);
  const p: Pt = [0, 1].map((i) => cut.anchor.reduce((s, a, k) => s + a * (i ? v : u)[k], 0)) as Pt;
  const d = distanceTo(p, cs.toPolygons() as Pt[][]);
  cs.delete();
  return d;
}
