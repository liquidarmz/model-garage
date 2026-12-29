import type { ManifoldToplevel, Manifold } from 'manifold-3d';
import { MAX_SLOTS, dot, solidFromMesh } from './geometry';
import { type TriMesh, type Vec3, computeBounds, pickTriangles, triangleNormalsAndAreas, triAdjacency } from './mesh';
import type { TriTree } from './bvh';
import { type FlatFace, type Pt, lift } from './flatFaces';
import { type Mat4, mapDir, mapPoint } from './mat';

/** Slot marking seam filler until it takes the color of the surface next to it. */
export const FILLER = MAX_SLOTS - 1;
/** Filler reaches this far into both parts, so they fuse even when faces only touch. */
const BITE = 0.05;

/** Two flat faces that point at each other, described in A's face plane. */
export interface FlatSeam {
  /** A's face frame in world coordinates. */
  frame: { center: Vec3; u: Vec3; v: Vec3; normal: Vec3 };
  ringsA: Pt[][];
  ringsB: Pt[][];
  /** Height of B's face above A's face at a point of A's plane. */
  height: (x: number, y: number) => number;
  /** Gap at the middle of the shared area, mm (negative = overlapping). */
  gap: number;
  /** Shared area, mm2, and how alike the two outlines are (0-1). */
  shared: number;
  alike: number;
}

/** Check whether two placed faces meet (or nearly meet) across a gap of up to `maxGap`. */
export function flatSeam(wasm: ManifoldToplevel, fa: FlatFace, ma: Mat4, fb: FlatFace, mb: Mat4, maxGap: number): FlatSeam | null {
  const normal = mapDir(ma, fa.normal), nb = mapDir(mb, fb.normal);
  const facing = dot(normal, nb);
  if (facing > -0.9995) return null;
  const center = mapPoint(ma, fa.center), cb = mapPoint(mb, fb.center);
  const d: Vec3 = [cb[0] - center[0], cb[1] - center[1], cb[2] - center[2]];
  const rough = dot(d, normal);
  if (rough < -0.6 || rough > maxGap + 0.6) return null;
  const reach = Math.hypot(d[0] - normal[0] * rough, d[1] - normal[1] * rough, d[2] - normal[2] * rough);
  const radius = (f: FlatFace) => Math.max(...f.rings[0].map((p) => Math.hypot(p[0], p[1])));
  if (reach > radius(fa) + radius(fb)) return null;
  const u = mapDir(ma, fa.u), v = mapDir(ma, fa.v);
  const bu = mapDir(mb, fb.u), bv = mapDir(mb, fb.v);
  const flat = (r: Pt[]): Pt[] => r.map(([x, y]): Pt => {
    const q = [0, 1, 2].map((k) => d[k] + bu[k] * x + bv[k] * y) as Vec3;
    return [dot(q, u), dot(q, v)];
  }).reverse();
  const ringsB = fb.rings.map(flat);
  const h0 = dot(nb, d) / facing, hx = -dot(nb, u) / facing, hy = -dot(nb, v) / facing;
  const height = (x: number, y: number) => h0 + hx * x + hy * y;
  const A = new wasm.CrossSection([fa.rings[0]]), B = new wasm.CrossSection([ringsB[0]]);
  const both = A.intersect(B);
  const shared = both.area(), alike = shared / (A.area() + B.area() - shared);
  let gap = rough;
  if (shared > 0) {
    const b = both.bounds();
    gap = height((b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2);
  }
  A.delete(); B.delete(); both.delete();
  // A foot resting on a base shares the whole foot; parts far apart must look like two sides of one cut.
  const smaller = Math.min(fa.area, fb.area);
  if (shared < 3 || gap < -0.3 || gap > maxGap) return null;
  if (alike < 0.8 && (gap > 0.6 || shared < smaller * 0.25)) return null;
  return { frame: { center, u, v, normal }, ringsA: fa.rings, ringsB, height, gap, shared, alike };
}

/** Area both faces cover, as 2D rings in A's plane (connector holes left out). */
export function sharedRegion(wasm: ManifoldToplevel, s: FlatSeam) {
  const A = new wasm.CrossSection([s.ringsA[0]]), B = new wasm.CrossSection([s.ringsB[0]]);
  const both = A.intersect(B);
  A.delete(); B.delete();
  return both;
}

/**
 * Solid filler for a flat seam. When the outlines are two sides of one cut, the
 * filler's side runs from A's edge straight to B's edge, so the outside surface
 * carries on with no step or groove.
 */
export function fillFlatSeam(wasm: ManifoldToplevel, s: FlatSeam): Manifold | null {
  let rings: Pt[][];
  if (s.alike >= 0.8) rings = s.ringsA.map((r) => densify(r, 2));
  else {
    const A = new wasm.CrossSection(s.ringsA), B = new wasm.CrossSection(s.ringsB);
    const both = A.intersect(B);
    rings = both.toPolygons() as Pt[][];
    A.delete(); B.delete(); both.delete();
  }
  const pts = rings.flat();
  if (pts.length < 3) return null;
  const tris = wasm.triangulate(rings);
  const n = pts.length;
  const pos = new Float32Array(n * 4 * 3);
  const put = (level: number, i: number, p: Vec3) => pos.set(p, (level * n + i) * 3);
  let base = 0;
  const idx: number[] = [];
  rings.forEach((ring, ri) => {
    const m = ring.length;
    for (let i = 0; i < m; i++) {
      const [x, y] = ring[i], a = ring[(i + m - 1) % m], b = ring[(i + 1) % m];
      // Inward direction, to keep the buried ends clear of the outside surface.
      let ix = -(b[1] - a[1]), iy = b[0] - a[0];
      const l = Math.hypot(ix, iy) || 1;
      ix = (ix / l) * 0.02; iy = (iy / l) * 0.02;
      const h = Math.max(0, s.height(x, y));
      const [tx, ty] = s.alike >= 0.8 ? nearestOnRings([x, y], ri === 0 ? [s.ringsB[0]] : s.ringsB.slice(1), 0.4 + 2 * h) : [x, y];
      const g = base + i;
      put(0, g, lift(s.frame, x + ix, y + iy, -BITE));
      put(1, g, lift(s.frame, x, y, 0));
      put(2, g, lift(s.frame, tx, ty, h));
      put(3, g, lift(s.frame, tx + ix, ty + iy, h + BITE));
      const j = base + ((i + 1) % m);
      for (let k = 0; k < 3; k++) idx.push(k * n + g, k * n + j, (k + 1) * n + j, k * n + g, (k + 1) * n + j, (k + 1) * n + g);
    }
    base += m;
  });
  for (const t of tris) idx.push(t[0], t[2], t[1], 3 * n + t[0], 3 * n + t[1], 3 * n + t[2]);
  return tagged(wasm, pos, idx);
}

/**
 * Fill the open slot a dovetail leaves in a part, so its ends don't show on the
 * outside. The plug's side runs from the cut outline to the part's outline just
 * below the slot. `part` is the solid the slot is in, in the face's own space.
 */
export function plugSlot(wasm: ManifoldToplevel, part: Manifold, whole: FlatFace, faces: FlatFace[]): Manifold | null {
  // The slot's floor faces the same way as the cut, a little further in.
  const floor = faces.filter((f) => dot(f.normal, whole.normal) > 0.999 && !whole.split!.includes(f)).map((f) => {
    const d: Vec3 = [f.center[0] - whole.center[0], f.center[1] - whole.center[1], f.center[2] - whole.center[2]];
    return { f, d, depth: -dot(d, whole.normal), reach: Math.hypot(dot(d, whole.u), dot(d, whole.v)) };
  }).filter((x) => x.depth > 0.5 && x.depth < 25 && x.reach < Math.sqrt(whole.area)).sort((a, b) => a.depth - b.depth)[0];
  if (!floor) return null;
  const { center, normal, u } = whole;
  // Look into the part: flip the frame so "up" runs down the slot.
  const v = whole.v.map((x) => -x) as Vec3, n = normal.map((x) => -x) as Vec3;
  const flip = (r: Pt[]): Pt[] => r.map(([x, y]): Pt => [x, -y]).reverse();
  const toFace: Mat4 = [u[0], v[0], n[0], 0, u[1], v[1], n[1], 0, u[2], v[2], n[2], 0, -dot(u, center), -dot(v, center), -dot(n, center), 1];
  const depth = floor.depth + 0.05;
  const local = part.transform(toFace as never);
  const cut = local.slice(depth);
  local.delete();
  const top = whole.rings.map(flip);
  const below = (cut.toPolygons() as Pt[][]).filter((r) => r.some((p) => nearestOnRings(p, [top[0]], depth * 3 + 1) !== p));
  cut.delete();
  if (!below.length) return null;
  const local3 = { center: [0, 0, 0] as Vec3, u: [1, 0, 0] as Vec3, v: [0, 1, 0] as Vec3, normal: [0, 0, 1] as Vec3 };
  const loft = fillFlatSeam(wasm, { frame: local3, ringsA: top, ringsB: below, height: () => depth, gap: depth, shared: whole.area, alike: 1 });
  if (!loft) return null;
  // Keep only the part above the slot; elsewhere the original surface stays untouched.
  const project = (f: FlatFace, r: Pt[]) => flip(r.map(([x, y]): Pt => {
    const q = [0, 1, 2].map((k) => f.center[k] - center[k] + f.u[k] * x + f.v[k] * y) as Vec3;
    return [dot(q, whole.u), dot(q, whole.v)];
  }));
  const outline = new wasm.CrossSection([top[0]]), wide = outline.offset(depth, 'Miter', 2);
  const sides = new wasm.CrossSection(whole.split!.map((f) => project(f, f.rings[0])));
  const slot = new wasm.CrossSection([project(floor.f, floor.f.rings[0])]), slotWide = slot.offset(0.05, 'Miter', 2);
  const keepOff = sides.subtract(slotWide), mask = wide.subtract(keepOff);
  const block = mask.extrude(depth + 2).translate([0, 0, -1]);
  const plug = loft.intersect(block);
  for (const x of [outline, wide, sides, slot, slotWide, keepOff, mask, block, loft]) x.delete();
  const back = plug.transform([u[0], u[1], u[2], 0, v[0], v[1], v[2], 0, n[0], n[1], n[2], 0, center[0], center[1], center[2], 1] as never);
  plug.delete();
  return back;
}

function tagged(wasm: ManifoldToplevel, positions: Float32Array, idx: number[]): Manifold | null {
  try {
    const s = solidFromMesh(wasm, { positions, indices: Uint32Array.from(idx), colors: new Uint8Array(idx.length / 3).fill(FILLER) });
    if (s.status() !== 'NoError' || s.isEmpty()) { s.delete(); return null; }
    if (idx.length < 60_000) return s;
    const thin = s.simplify(0.01);
    s.delete();
    return thin;
  } catch {
    return null;
  }
}

function densify(r: Pt[], max: number): Pt[] {
  return r.flatMap((a, i) => {
    const b = r[(i + 1) % r.length];
    const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / max));
    return Array.from({ length: n }, (_, k): Pt => [a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]);
  });
}

function nearestOnRings(p: Pt, rings: Pt[][], within: number): Pt {
  let best = within * within, hit = p;
  for (const r of rings) {
    for (let i = 0; i < r.length; i++) {
      const a = r[i], b = r[(i + 1) % r.length];
      const dx = b[0] - a[0], dy = b[1] - a[1];
      const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)));
      const q: Pt = [a[0] + dx * t, a[1] + dy * t];
      const d = (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2;
      if (d < best) { best = d; hit = q; }
    }
  }
  return hit;
}

/** The part of A's surface that faces B across a small gap, with the point of B each corner meets. */
export interface Contact {
  patch: TriMesh;
  target: Float32Array;
  normals: Float32Array;
  area: number;
  /** Widest gap in the patch, mm. */
  gap: number;
}

/** Find where A's surface faces B's within `tol`. Works for curved seams, sockets and inlays. */
export function findContact(a: TriMesh, b: TriMesh, treeB: TriTree, tol: number): Contact | null {
  const bb = computeBounds(b.positions);
  let patch: TriMesh | null = null;
  {
    const near: number[] = [];
    const p = a.positions, idx = a.indices;
    for (let t = 0; t < idx.length; t += 3) {
      let out = false;
      for (let k = 0; k < 3 && !out; k++) {
        const x = p[idx[t] * 3 + k], y = p[idx[t + 1] * 3 + k], z = p[idx[t + 2] * 3 + k];
        out = Math.max(x, y, z) < bb.min[k] - tol || Math.min(x, y, z) > bb.max[k] + tol;
      }
      if (!out) near.push(t / 3);
    }
    if (!near.length) return null;
    patch = pickTriangles(a, near);
  }
  const maxEdge = Math.max(1, Math.min(3, tol * 5));
  for (let pass = 0; pass < 14; pass++) {
    // Drop triangles that can't reach B, then halve long edges (shared edges split alike, so no cracks).
    const p: Float32Array = patch.positions, idx: Uint32Array = patch.indices;
    const keep: number[] = [];
    for (let t = 0; t < idx.length / 3; t++) {
      const c = center(p, idx, t);
      let r = 0;
      for (let k = 0; k < 3; k++) { const v = idx[t * 3 + k] * 3; r = Math.max(r, Math.hypot(p[v] - c[0], p[v + 1] - c[1], p[v + 2] - c[2])); }
      if (treeB.closest(c[0], c[1], c[2], r + tol)) keep.push(t);
    }
    if (!keep.length) return null;
    patch = pickTriangles(patch, keep);
    const split = splitLongEdges(patch, maxEdge);
    if (!split) break;
    patch = split;
  }
  // Keep triangles that face B: every corner close by, and the surfaces opposed.
  const p = patch.positions, idx = patch.indices;
  const { normals, areas } = triangleNormalsAndAreas(patch);
  const bn = triNormal(b);
  const nv = p.length / 3;
  const target = new Float32Array(nv * 3), ok = new Uint8Array(nv);
  for (let v = 0; v < nv; v++) {
    const h = treeB.closest(p[v * 3], p[v * 3 + 1], p[v * 3 + 2], tol);
    if (!h) continue;
    target.set(h.point, v * 3);
    ok[v] = 1;
  }
  const keep: number[] = [];
  let area = 0, gap = 0;
  for (let t = 0; t < areas.length; t++) {
    if (!ok[idx[t * 3]] || !ok[idx[t * 3 + 1]] || !ok[idx[t * 3 + 2]]) continue;
    const c = center(p, idx, t);
    const h = treeB.closest(c[0], c[1], c[2], tol);
    if (!h) continue;
    const n: Vec3 = [normals[t * 3], normals[t * 3 + 1], normals[t * 3 + 2]];
    const m = bn(h.tri);
    if (dot(n, m) > -0.5) continue;
    const away: Vec3 = [h.point[0] - c[0], h.point[1] - c[1], h.point[2] - c[2]];
    if (dot(away, n) < (h.dist > 0.05 ? h.dist * 0.5 : -0.05)) continue; // sideways, or already overlapping
    keep.push(t);
    area += areas[t];
    gap = Math.max(gap, h.dist);
  }
  if (area < 0.5) return null;
  // Carry targets along with the kept triangles.
  const kept = pickTriangles(patch, keep);
  const order = new Map<number, number>();
  for (const t of keep) for (let k = 0; k < 3; k++) if (!order.has(idx[t * 3 + k])) order.set(idx[t * 3 + k], order.size);
  const tgt = new Float32Array(order.size * 3);
  for (const [from, to] of order) tgt.set(target.subarray(from * 3, from * 3 + 3), to * 3);
  const vn = new Float32Array(order.size * 3);
  keep.forEach((t, i) => {
    for (let k = 0; k < 3; k++) for (let x = 0; x < 3; x++) vn[kept.indices[i * 3 + k] * 3 + x] += normals[t * 3 + x] * areas[t];
  });
  for (let v = 0; v < order.size; v++) {
    const l = Math.hypot(vn[v * 3], vn[v * 3 + 1], vn[v * 3 + 2]) || 1;
    for (let x = 0; x < 3; x++) vn[v * 3 + x] /= l;
  }
  return { patch: kept, target: tgt, normals: vn, area, gap };
}

/** Thin solid between a contact patch and the surface it faces, biting slightly into both. */
export function fillContact(wasm: ManifoldToplevel, c: Contact): Manifold | null {
  const nv = c.patch.positions.length / 3;
  const adj = triAdjacency(c.patch);
  const idx = c.patch.indices;
  const rim = new Uint8Array(nv);
  const walls: number[] = [];
  for (let h = 0; h < idx.length; h++) {
    if (adj[h] >= 0) continue;
    const a = idx[h], b = idx[h % 3 === 2 ? h - 2 : h + 1];
    rim[a] = rim[b] = 1;
    walls.push(a, b, b + nv, a, b + nv, a + nv);
  }
  const pos = new Float32Array(nv * 6);
  for (let v = 0; v < nv; v++) {
    const bite = rim[v] ? 0.004 : BITE;
    for (let k = 0; k < 3; k++) {
      pos[v * 3 + k] = c.patch.positions[v * 3 + k] - c.normals[v * 3 + k] * bite;
      pos[(v + nv) * 3 + k] = c.target[v * 3 + k] + c.normals[v * 3 + k] * bite;
    }
  }
  const out: number[] = [...walls];
  for (let t = 0; t < idx.length; t += 3) out.push(idx[t], idx[t + 2], idx[t + 1], idx[t] + nv, idx[t + 1] + nv, idx[t + 2] + nv);
  return tagged(wasm, pos, out);
}

function center(p: Float32Array, idx: Uint32Array, t: number): Vec3 {
  const a = idx[t * 3] * 3, b = idx[t * 3 + 1] * 3, c = idx[t * 3 + 2] * 3;
  return [(p[a] + p[b] + p[c]) / 3, (p[a + 1] + p[b + 1] + p[c + 1]) / 3, (p[a + 2] + p[b + 2] + p[c + 2]) / 3];
}

function triNormal(m: TriMesh) {
  const p = m.positions;
  return (t: number): Vec3 => {
    const a = m.indices[t * 3] * 3, b = m.indices[t * 3 + 1] * 3, c = m.indices[t * 3 + 2] * 3;
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
    const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
    const n: Vec3 = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
    const l = Math.hypot(...n) || 1;
    return [n[0] / l, n[1] / l, n[2] / l];
  };
}

function splitLongEdges(m: TriMesh, max: number): TriMesh | null {
  const nv = m.positions.length / 3;
  const pos = Array.from(m.positions);
  const mids = new Map<number, number>();
  const p = m.positions, idx = m.indices;
  const mid = (a: number, b: number): number => {
    const key = a < b ? a * nv + b : b * nv + a;
    const known = mids.get(key);
    if (known !== undefined) return known;
    const l = Math.hypot(p[a * 3] - p[b * 3], p[a * 3 + 1] - p[b * 3 + 1], p[a * 3 + 2] - p[b * 3 + 2]);
    let id = -1;
    if (l > max) {
      id = pos.length / 3;
      for (let k = 0; k < 3; k++) pos.push((p[a * 3 + k] + p[b * 3 + k]) / 2);
    }
    mids.set(key, id);
    return id;
  };
  const out: number[] = [];
  let any = false;
  for (let t = 0; t < idx.length; t += 3) {
    const v = [idx[t], idx[t + 1], idx[t + 2]];
    const e = [mid(v[0], v[1]), mid(v[1], v[2]), mid(v[2], v[0])];
    const cuts = e.filter((x) => x >= 0).length;
    if (!cuts) { out.push(...v); continue; }
    any = true;
    if (cuts === 3) { out.push(v[0], e[0], e[2], e[0], v[1], e[1], e[2], e[1], v[2], e[0], e[1], e[2]); continue; }
    // Turn the triangle so the pattern starts at a known edge.
    const r = cuts === 1 ? e.findIndex((x) => x >= 0) : (e.findIndex((x) => x < 0) + 1) % 3;
    const [a, b, c] = [v[r], v[(r + 1) % 3], v[(r + 2) % 3]];
    const ab = e[r], bc = e[(r + 1) % 3];
    if (cuts === 1) out.push(a, ab, c, ab, b, c);
    else out.push(ab, b, bc, a, ab, bc, a, bc, c);
  }
  return any ? { positions: new Float32Array(pos), indices: Uint32Array.from(out) } : null;
}
