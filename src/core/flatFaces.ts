import type { ManifoldToplevel } from 'manifold-3d';
import { type TriMesh, type Vec3, triAdjacency, triangleNormalsAndAreas } from './mesh';
import { planeBasis, dot } from './geometry';
import type { Mat4 } from './mat';

export type Pt = [number, number];

/** A sample on a face's outer edge, with what the side wall does there. */
interface RimPoint {
  x: number; y: number;
  /** Outward direction in the face plane. */
  ox: number; oy: number;
  /** How far the wall moves outward per mm travelled along the face normal; NaN when the wall is too flat to tell. */
  slope: number;
  slot: number;
}

/** A flat region of a part, such as the face left by a cut. 2D data is relative to `center` along `u`, `v`. */
export interface FlatFace {
  center: Vec3;
  normal: Vec3;
  u: Vec3;
  v: Vec3;
  /** Area inside the outer edge, connector holes included. */
  area: number;
  perimeter: number;
  /** Outer ring first (counter-clockwise), then holes (clockwise). */
  rings: Pt[][];
  holes: { x: number; y: number; r: number }[];
  rim: RimPoint[];
  tris: number[];
}

const ringArea = (r: Pt[]) => {
  let a = 0;
  for (let i = 0; i < r.length; i++) { const p = r[i], q = r[(i + 1) % r.length]; a += p[0] * q[1] - q[0] * p[1]; }
  return a / 2;
};

/** Finds flat regions on a mesh; adjacency and normals are computed once. */
export class FaceFinder {
  private adj: Int32Array;
  private info: ReturnType<typeof triangleNormalsAndAreas>;
  private mesh: TriMesh;

  constructor(mesh: TriMesh) {
    this.mesh = mesh;
    this.adj = triAdjacency(mesh);
    this.info = triangleNormalsAndAreas(mesh);
  }

  /** All flat faces of at least `minArea`, largest first. */
  all(minArea: number, limit = 40): FlatFace[] {
    const { areas } = this.info;
    const order = Uint32Array.from(areas.keys()).sort((a, b) => areas[b] - areas[a]);
    const seen = new Uint8Array(areas.length);
    const out: FlatFace[] = [];
    for (const t of order) {
      if (seen[t]) continue;
      // Every flat face has a few triangles bigger than its finest detail.
      if (areas[t] < minArea / 4000) break;
      const tris = this.grow(t, seen);
      let area = 0;
      for (const x of tris) area += areas[x];
      if (area < minArea) continue;
      const f = this.describe(tris, t);
      if (f) out.push(f);
    }
    return out.sort((a, b) => b.area - a.area).slice(0, limit);
  }

  /** The flat face a triangle belongs to. */
  at(tri: number): FlatFace | null {
    return this.describe(this.grow(tri, new Uint8Array(this.info.areas.length)), tri);
  }

  private normal(t: number): Vec3 {
    const n = this.info.normals;
    return [n[t * 3], n[t * 3 + 1], n[t * 3 + 2]];
  }

  private grow(seed: number, seen: Uint8Array): number[] {
    const { positions: p, indices: idx } = this.mesh;
    const n = this.normal(seed);
    const s = idx[seed * 3] * 3;
    const off = n[0] * p[s] + n[1] * p[s + 1] + n[2] * p[s + 2];
    const tris = [seed];
    seen[seed] = 1;
    for (let i = 0; i < tris.length; i++) {
      for (let e = 0; e < 3; e++) {
        const o = this.adj[tris[i] * 3 + e];
        if (o < 0 || seen[o]) continue;
        // Thin triangles have shaky normals, so distance from the plane decides.
        if (this.info.areas[o] > 1e-6 && dot(this.normal(o), n) < 0.9) continue;
        let flat = true;
        for (let k = 0; k < 3 && flat; k++) {
          const v = idx[o * 3 + k] * 3;
          flat = Math.abs(n[0] * p[v] + n[1] * p[v + 1] + n[2] * p[v + 2] - off) < 0.02;
        }
        if (flat) { seen[o] = 1; tris.push(o); }
      }
    }
    return tris;
  }

  private describe(tris: number[], seed: number): FlatFace | null {
    const { positions: p, indices: idx } = this.mesh;
    const member = new Set(tris);
    const next = new Map<number, number[]>(); // start vertex -> half-edges on the border
    for (const t of tris) {
      for (let e = 0; e < 3; e++) {
        const o = this.adj[t * 3 + e];
        if (o >= 0 && member.has(o)) continue;
        const list = next.get(idx[t * 3 + e]);
        if (list) list.push(t * 3 + e); else next.set(idx[t * 3 + e], [t * 3 + e]);
      }
    }
    const end = (h: number) => idx[h % 3 === 2 ? h - 2 : h + 1];
    const rings: number[][] = [];
    for (const list of next.values()) {
      while (list.length) {
        const ring = [list.pop()!];
        const start = idx[ring[0]];
        while (end(ring[ring.length - 1]) !== start) {
          const h = next.get(end(ring[ring.length - 1]))?.pop();
          if (h === undefined) break;
          ring.push(h);
        }
        if (ring.length >= 3 && end(ring[ring.length - 1]) === start) rings.push(ring);
      }
    }
    if (!rings.length) return null;
    const { u, v, n } = planeBasis(this.normal(seed));
    const flat = rings.map((r) => r.map((h): Pt => {
      const a = idx[h] * 3, q: Vec3 = [p[a], p[a + 1], p[a + 2]];
      return [dot(q, u), dot(q, v)];
    }));
    const areas = flat.map(ringArea);
    const outer = areas.indexOf(Math.max(...areas));
    if (areas[outer] <= 0) return null;
    // Center of the filled outline.
    let cx = 0, cy = 0;
    const ring = flat[outer], [rx, ry] = ring[0];
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i + 1) % ring.length];
      const w = (a[0] - rx) * (b[1] - ry) - (b[0] - rx) * (a[1] - ry);
      cx += (a[0] + b[0] + rx) * w; cy += (a[1] + b[1] + ry) * w;
    }
    cx /= 6 * areas[outer]; cy /= 6 * areas[outer];
    const s = idx[seed * 3] * 3;
    const off = n[0] * p[s] + n[1] * p[s + 1] + n[2] * p[s + 2];
    const center = [0, 1, 2].map((k) => u[k] * cx + v[k] * cy + n[k] * off) as Vec3;
    const local = flat.map((r) => r.map((q): Pt => [q[0] - cx, q[1] - cy]));
    const holes = local.flatMap((r, i) => {
      if (areas[i] >= -0.5) return [];
      const x = r.reduce((a, q) => a + q[0], 0) / r.length, y = r.reduce((a, q) => a + q[1], 0) / r.length;
      return [{ x, y, r: Math.sqrt(-areas[i] / Math.PI) }];
    });
    const { rim, perimeter } = this.sampleRim(rings[outer], local[outer], u, v, n);
    return { center, normal: n, u, v, area: areas[outer], perimeter, holes, rim, tris, rings: [local[outer], ...local.filter((_, i) => i !== outer)] };
  }

  private sampleRim(ring: number[], pts: Pt[], u: Vec3, v: Vec3, n: Vec3) {
    let perimeter = 0;
    const len = pts.map((a, i) => { const b = pts[(i + 1) % pts.length]; const l = Math.hypot(b[0] - a[0], b[1] - a[1]); perimeter += l; return l; });
    const count = 200, step = perimeter / count;
    const rim: RimPoint[] = [];
    let i = 0, run = 0;
    for (let k = 0; k < count; k++) {
      const want = (k + 0.5) * step;
      while (i < len.length - 1 && run + len[i] < want) run += len[i++];
      const a = pts[i], b = pts[(i + 1) % pts.length], l = len[i] || 1;
      const f = Math.min(1, Math.max(0, (want - run) / l));
      const ox = (b[1] - a[1]) / l, oy = -(b[0] - a[0]) / l;
      const wall = this.adj[ring[i]];
      let slope = NaN, slot = 0;
      if (wall >= 0) {
        const m = this.normal(wall);
        const out = dot(m, u) * ox + dot(m, v) * oy;
        if (out > 0.15) slope = -dot(m, n) / out;
        slot = this.mesh.colors?.[wall] ?? 0;
      }
      rim.push({ x: a[0] + (b[0] - a[0]) * f, y: a[1] + (b[1] - a[1]) * f, ox, oy, slope, slot });
    }
    return { rim, perimeter };
  }
}

/** One way to put face B against face A. */
export interface Fit {
  /** Moves part B (its own coordinates) into part A's coordinates. */
  matrix: Mat4;
  /** 0-1: outline, side walls, connector holes and colors all agree. */
  score: number;
  overlap: number;
  /** Material the cut seems to have eaten, mm (0 = none found). */
  lost: number;
}

/** Position of B's outline in A's plane: mirrored, turned by `a`, moved by (x, y). */
interface Pose { a: number; x: number; y: number; g: number }

const place = (q: { x: number; y: number }, p: Pose): Pt => {
  const c = Math.cos(p.a), s = Math.sin(p.a), y = -q.y;
  return [c * q.x - s * y + p.x, s * q.x + c * y + p.y];
};

/**
 * Ways to mate two cut faces, best first. A cut leaves two mirror-image
 * outlines, so B's outline is flipped over and turned until it lands on A's.
 * Turns that match equally well (squares, circles) are told apart by how the
 * side walls, connector holes and colors carry on across the seam.
 */
export function fitFaces(wasm: ManifoldToplevel, A: FlatFace, B: FlatFace, force = false): Fit[] {
  const near = (p: number, q: number, tol: number) => Math.abs(p - q) <= tol * Math.max(p, q);
  if (!force && (!near(A.area, B.area, 0.2) || !near(A.perimeter, B.perimeter, 0.2))) return [];
  const size = Math.sqrt(A.area);
  const angles = turnGuesses(A, B);
  const poses: { pose: Pose; score: number }[] = [];
  for (const a of angles) {
    let pose: Pose = { a, x: 0, y: 0, g: 0 };
    for (let i = 0; i < 6; i++) pose = nudge(A, B, pose, false);
    const flush = rimFit(A, B, pose);
    if (!force && flush.rms > size * 0.12) continue;
    // Would the outlines meet better if some height were missing between them?
    let wide = pose;
    for (let i = 0; i < 6; i++) wide = nudge(A, B, wide, true);
    const spaced = rimFit(A, B, wide);
    if (wide.g > 0.15 && wide.g < 5 && spaced.rms < flush.rms * 0.5 && flush.rms > 0.03) pose = wide;
    else pose = { ...pose, g: 0 };
    const r = rimFit(A, B, pose);
    const score = 0.45 * Math.max(0, 1 - r.rms / (size * 0.06)) + 0.4 * r.walls + 0.15 * r.colors + holeScore(A, B, pose);
    if (!poses.some((p) => Math.abs(Math.atan2(Math.sin(p.pose.a - pose.a), Math.cos(p.pose.a - pose.a))) < 0.1 && p.score >= score)) poses.push({ pose, score });
  }
  poses.sort((p, q) => q.score - p.score);
  const outA = new wasm.CrossSection([A.rings[0]]);
  const areaA = outA.area();
  const fits: Fit[] = [];
  for (const { pose, score } of poses.slice(0, 8)) {
    const ring = B.rings[0].map(([x, y]) => place({ x, y }, pose)).reverse();
    const outB = new wasm.CrossSection([ring]);
    const both = outA.intersect(outB);
    const i = both.area(), overlap = i / (areaA + outB.area() - i);
    outB.delete(); both.delete();
    if (!force && overlap < 0.85) continue;
    fits.push({ matrix: poseMatrix(A, B, pose), score: Math.max(0, Math.min(1, score)), overlap, lost: pose.g });
  }
  outA.delete();
  return fits;
}

function poseMatrix(A: FlatFace, B: FlatFace, p: Pose): Mat4 {
  // Images of B's u, v, n axes in A's coordinates.
  const c = Math.cos(p.a), s = Math.sin(p.a);
  const col = (x: number, y: number, z: number) => [0, 1, 2].map((k) => A.u[k] * x + A.v[k] * y + A.normal[k] * z) as Vec3;
  const U = col(c, s, 0), V = col(s, -c, 0), N = col(0, 0, -1);
  const m: Mat4 = new Array(16).fill(0);
  for (let r = 0; r < 3; r++) for (let k = 0; k < 3; k++) m[k * 4 + r] = U[r] * B.u[k] + V[r] * B.v[k] + N[r] * B.normal[k];
  const at = col(p.x, p.y, p.g);
  for (let r = 0; r < 3; r++) m[12 + r] = A.center[r] + at[r] - (m[r] * B.center[0] + m[4 + r] * B.center[1] + m[8 + r] * B.center[2]);
  m[15] = 1;
  return m;
}

/** Turns worth trying, from the outlines' distance-by-direction profiles and the connector holes. */
function turnGuesses(A: FlatFace, B: FlatFace): number[] {
  const bins = 180;
  const profile = (f: FlatFace, flip: number) => {
    const r = new Float64Array(bins);
    const ring = f.rings[0];
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i + 1) % ring.length];
      const n = Math.max(1, Math.ceil((Math.hypot(b[0] - a[0], b[1] - a[1]) / f.perimeter) * bins * 4));
      for (let k = 0; k < n; k++) {
        const x = a[0] + ((b[0] - a[0]) * k) / n, y = (a[1] + ((b[1] - a[1]) * k) / n) * flip;
        const bin = Math.floor(((Math.atan2(y, x) / (2 * Math.PI) + 1) % 1) * bins) % bins;
        r[bin] = Math.max(r[bin], Math.hypot(x, y));
      }
    }
    for (let i = 0; i < bins; i++) if (!r[i]) r[i] = r[(i + bins - 1) % bins];
    return r;
  };
  const pa = profile(A, 1), pb = profile(B, -1);
  const err = new Float64Array(bins);
  for (let s = 0; s < bins; s++) for (let i = 0; i < bins; i++) err[s] += (pa[(i + s) % bins] - pb[i]) ** 2;
  const step = (2 * Math.PI) / bins;
  const picks = [...err.keys()].filter((s) => err[s] <= err[(s + 1) % bins] && err[s] <= err[(s + bins - 1) % bins]).sort((x, y) => err[x] - err[y]).slice(0, 10).map((s) => s * step);
  // Round outlines give no hint; look all the way around.
  const mean = pa.reduce((a, x) => a + x, 0) / bins;
  if (pa.every((x) => Math.abs(x - mean) < mean * 0.04)) for (let k = 0; k < 24; k++) picks.push((k * Math.PI) / 12);
  for (const h of A.holes.slice(0, 6)) {
    for (const o of B.holes.slice(0, 6)) {
      const ra = Math.hypot(h.x, h.y), rb = Math.hypot(o.x, o.y);
      if (ra > 1 && Math.abs(ra - rb) < 0.05 * ra + 0.3) picks.push(Math.atan2(h.y, h.x) - Math.atan2(-o.y, o.x));
    }
  }
  return picks;
}

/** For each rim sample of B: the closest rim sample of A. */
function pairs(A: FlatFace, B: FlatFace, p: Pose) {
  const c = Math.cos(p.a), s = Math.sin(p.a);
  return B.rim.map((b) => {
    const [x, y] = place(b, p);
    // Outward direction of B's edge once flipped over.
    const ox = c * b.ox + s * b.oy, oy = s * b.ox - c * b.oy;
    let best = Infinity, hit = A.rim[0];
    for (const a of A.rim) {
      const d = (a.x - x) ** 2 + (a.y - y) ** 2 - 0.2 * (a.ox * ox + a.oy * oy);
      if (d < best) { best = d; hit = a; }
    }
    // Distance across the edge, the way it points; travel along it is just sampling.
    const off = (x - hit.x) * hit.ox + (y - hit.y) * hit.oy;
    const slopes = [hit.slope, -b.slope].filter((v) => Number.isFinite(v));
    return { x, y, a: hit, b, off, drift: slopes.length ? Math.max(-3, Math.min(3, slopes.reduce((m, v) => m + v, 0) / slopes.length)) : 0 };
  });
}

/** One least-squares step moving B's outline onto A's (optionally with a gap the walls slope across). */
function nudge(A: FlatFace, B: FlatFace, p: Pose, withGap: boolean): Pose {
  const n = withGap ? 4 : 3;
  const M = Array.from({ length: n }, () => new Array(n + 1).fill(0));
  const list = pairs(A, B, p);
  const scale = Math.sqrt(A.area);
  for (const q of list) {
    const row = [q.a.ox, q.a.oy, (q.x * q.a.oy - q.y * q.a.ox) / scale, -q.drift];
    const w = 1 / (1 + (q.off / (scale * 0.03)) ** 2);
    const rhs = -(q.off);
    for (let i = 0; i < n; i++) { for (let j = 0; j < n; j++) M[i][j] += w * row[i] * row[j]; M[i][n] += w * rhs * row[i]; }
  }
  // Light damping keeps symmetric outlines (circles) and straight walls stable.
  for (let i = 0; i < n; i++) M[i][i] += i === 3 ? 0.5 : i === 2 ? 0.05 : 1e-6;
  const x = solve(M);
  // The gap is solved fresh each time, so it replaces the old value.
  return { x: p.x + x[0], y: p.y + x[1], a: p.a + x[2] / scale, g: withGap ? x[3] : 0 };
}

function solve(M: number[][]): number[] {
  const n = M.length;
  for (let i = 0; i < n; i++) {
    let piv = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(M[r][i]) > Math.abs(M[piv][i])) piv = r;
    [M[i], M[piv]] = [M[piv], M[i]];
    if (Math.abs(M[i][i]) < 1e-12) continue;
    for (let r = 0; r < n; r++) {
      if (r === i) continue;
      const f = M[r][i] / M[i][i];
      for (let c = i; c <= n; c++) M[r][c] -= f * M[i][c];
    }
  }
  return M.map((row, i) => (Math.abs(row[i]) < 1e-12 ? 0 : row[n] / row[i]));
}

function rimFit(A: FlatFace, B: FlatFace, p: Pose) {
  let sum = 0, walls = 0, seen = 0, same = 0;
  const list = pairs(A, B, p);
  for (const q of list) {
    sum += (q.off - p.g * q.drift) ** 2;
    if (Number.isFinite(q.a.slope) && Number.isFinite(q.b.slope)) {
      walls += Math.max(0, 1 - Math.abs(Math.atan(q.a.slope) - Math.atan(-q.b.slope)) / 0.6);
      seen++;
    }
    if (q.a.slot === q.b.slot) same++;
  }
  return { rms: Math.sqrt(sum / list.length), walls: seen > list.length * 0.2 ? walls / seen : 0.5, colors: same / list.length };
}

/** Pins and sockets that line up are strong evidence; ones with no partner count against. */
function holeScore(A: FlatFace, B: FlatFace, p: Pose): number {
  const small = (f: FlatFace) => f.holes.filter((h) => Math.PI * h.r * h.r < f.area * 0.5);
  const ha = small(A), hb = small(B);
  if (!ha.length && !hb.length) return 0;
  if (!ha.length || !hb.length) return -0.1;
  const hit = hb.filter((b) => { const [x, y] = place(b, p); return ha.some((a) => Math.hypot(a.x - x, a.y - y) < 0.8 && Math.abs(a.r - b.r) < 0.8); }).length;
  const share = hit / Math.max(ha.length, hb.length);
  return share * 0.25 - 0.1;
}

/** 2D point on face `A`'s plane -> 3D, at `h` mm above it. */
export function lift(A: { center: Vec3; u: Vec3; v: Vec3; normal: Vec3 }, x: number, y: number, h: number): Vec3 {
  return [0, 1, 2].map((k) => A.center[k] + A.u[k] * x + A.v[k] * y + A.normal[k] * h) as Vec3;
}

