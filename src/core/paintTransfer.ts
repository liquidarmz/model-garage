import { BufferAttribute, BufferGeometry, Vector3 } from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import type { TriMesh, Vec3 } from './mesh';
import type { Plane } from './geometry';
import { refineAndPaint } from './refine';

export interface PaintSource {
  mesh: TriMesh;
  colors: Uint8Array;
}

export interface Repainted {
  /** The target, with triangles split where a color edge crosses them. */
  mesh: TriMesh;
  colors: Uint8Array;
}

/** How far a surface may have moved and still count as the same spot, mm. */
const REACH = 0.05;

/** True when every triangle is still the first color. */
export function isBlank(sources: PaintSource[]): boolean {
  return sources.every((s) => s.colors.every((c) => c === 0));
}

/** Leave out triangles lying on cut faces, so only the model's own skin is carried over. */
export function skinOnly(s: PaintSource, cuts: Plane[]): PaintSource {
  if (!cuts.length) return s;
  const { positions: p, indices } = s.mesh;
  const nt = indices.length / 3;
  const keep: number[] = [];
  for (let t = 0; t < nt; t++) {
    const flat = cuts.some(({ normal: n, offset }) => [0, 1, 2].every((k) => {
      const v = indices[t * 3 + k] * 3;
      return Math.abs(n[0] * p[v] + n[1] * p[v + 1] + n[2] * p[v + 2] - offset) < 0.03;
    }));
    if (!flat) keep.push(t);
  }
  if (keep.length === nt) return s;
  const idx = new Uint32Array(keep.length * 3), colors = new Uint8Array(keep.length);
  keep.forEach((t, i) => { for (let k = 0; k < 3; k++) idx[i * 3 + k] = indices[t * 3 + k]; colors[i] = s.colors[t]; });
  return { mesh: { positions: p, indices: idx }, colors };
}

/**
 * Remembers what is painted where, so paint can be put back after the model
 * is cut, joined or given connectors. Triangles that came through unchanged
 * are matched directly; the rest look up the nearest painted surface.
 */
export class PaintMemory {
  private colors: Uint8Array;
  private normals: Float32Array;
  private positions: Float32Array;
  private indices: Uint32Array;
  private exact = new Map<number, number>();
  private bvh: MeshBVH | null = null;
  private last: { x: number; y: number; z: number; tri: number } | null = null;
  private hit = { point: new Vector3(), distance: 0, faceIndex: 0 };
  private q = new Vector3();

  constructor(sources: PaintSource[]) {
    const nv = sources.reduce((n, s) => n + s.mesh.positions.length, 0);
    const ni = sources.reduce((n, s) => n + s.mesh.indices.length, 0);
    this.positions = new Float32Array(nv);
    this.indices = new Uint32Array(ni);
    this.colors = new Uint8Array(ni / 3);
    this.normals = new Float32Array(ni);
    let v = 0, i = 0;
    for (const s of sources) {
      this.positions.set(s.mesh.positions, v);
      for (let k = 0; k < s.mesh.indices.length; k++) this.indices[i + k] = s.mesh.indices[k] + v / 3;
      this.colors.set(s.colors, i / 3);
      v += s.mesh.positions.length;
      i += s.mesh.indices.length;
    }
    for (let t = 0; t < this.colors.length; t++) {
      const f = face(this.positions, this.indices, t);
      this.normals.set(f.n, t * 3);
      this.exact.set(f.key, t);
    }
  }

  /** Nearest painted triangle to a point, or -1 if nothing is close. */
  private nearest(x: number, y: number, z: number): number {
    if (this.last && this.last.x === x && this.last.y === y && this.last.z === z) return this.last.tri;
    if (!this.bvh) {
      if (!this.colors.length) return -1;
      const g = new BufferGeometry();
      g.setAttribute('position', new BufferAttribute(this.positions, 3));
      g.setIndex(new BufferAttribute(this.indices, 1));
      this.bvh = new MeshBVH(g, { indirect: true });
    }
    const r = this.bvh.closestPointToPoint(this.q.set(x, y, z), this.hit, 0, REACH);
    const tri = r && r.distance <= REACH ? r.faceIndex : -1;
    this.last = { x, y, z, tri };
    return tri;
  }

  /** Put remembered paint onto a mesh. New faces (cuts, connectors) take the part's main color. */
  repaint(mesh: TriMesh): Repainted {
    const nt = mesh.indices.length / 3;
    const colors = new Uint8Array(nt);
    const only = new Uint8Array(nt);
    const share = new Float64Array(256);
    let open = 0;
    const tally = (t: number, slot: number, area: number) => { colors[t] = slot; share[slot] += area; };
    const areas = new Float32Array(nt);
    for (let t = 0; t < nt; t++) {
      const f = face(mesh.positions, mesh.indices, t);
      areas[t] = f.area;
      const same = this.exact.get(f.key);
      if (same !== undefined && this.agrees(same, f.n)) tally(t, this.colors[same], f.area);
      else { only[t] = 1; open++; }
    }
    if (!open) return { mesh, colors };
    // Unmatched triangles: trimmed by a cut, or brand new.
    for (let t = 0; t < nt; t++) {
      if (!only[t]) continue;
      const f = face(mesh.positions, mesh.indices, t);
      const near = this.nearest(f.c[0], f.c[1], f.c[2]);
      if (near >= 0 && this.agrees(near, f.n)) tally(t, this.colors[near], areas[t]);
      else colors[t] = 255;
    }
    const main = share.reduce((b, v, i) => (v > share[b] ? i : b), 0);
    for (let t = 0; t < nt; t++) if (colors[t] === 255) colors[t] = main;
    const r = refineAndPaint(mesh, colors, [], {
      pixelAt: () => [0, 0],
      colorAt: (_m, x, y, z) => { const t = this.nearest(x, y, z); return t < 0 ? null : [this.colors[t], 0, 0]; },
      sees: (_m, a, b, c, w = [1 / 3, 1 / 3, 1 / 3]) => {
        const at = (k: number) => a[k] * w[0] + b[k] * w[1] + c[k] * w[2];
        const t = this.nearest(at(0), at(1), at(2));
        return t >= 0 && this.agrees(t, normalOf(a, b, c));
      },
    }, (c) => c[0], { minEdge: 0.2, maxTris: nt + 400_000, minPixels: 0, only });
    return { mesh: r.added ? r.mesh : mesh, colors: r.colors };
  }

  private agrees(t: number, n: ArrayLike<number>): boolean {
    return this.normals[t * 3] * n[0] + this.normals[t * 3 + 1] * n[1] + this.normals[t * 3 + 2] * n[2] > 0.6;
  }
}

function normalOf(a: ArrayLike<number>, b: ArrayLike<number>, c: ArrayLike<number>): Vec3 {
  const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
  const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx, l = Math.hypot(x, y, z) || 1;
  return [x / l, y / l, z / l];
}

function face(p: Float32Array, idx: Uint32Array, t: number) {
  const a = idx[t * 3] * 3, b = idx[t * 3 + 1] * 3, c = idx[t * 3 + 2] * 3;
  const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
  const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
  const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx, l = Math.hypot(x, y, z);
  const ctr: Vec3 = [(p[a] + p[b] + p[c]) / 3, (p[a + 1] + p[b + 1] + p[c + 1]) / 3, (p[a + 2] + p[b + 2] + p[c + 2]) / 3];
  // Center plus area: a split triangle's middle piece shares its parent's center but not its size.
  const q = [Math.round(ctr[0] * 500), Math.round(ctr[1] * 500), Math.round(ctr[2] * 500), l ? Math.round(Math.log2(l) * 32) : 0];
  const mix = (m: number[]) => (Math.imul(q[0], m[0]) ^ Math.imul(q[1], m[1]) ^ Math.imul(q[2], m[2]) ^ Math.imul(q[3], m[3])) >>> 0;
  const key = (mix([73856093, 19349663, 83492791, 49979687]) >>> 6) * 67108864 + (mix([-1640531535, 32416190071 | 0, 15485863, 86028121]) >>> 6);
  return { c: ctr, n: (l ? [x / l, y / l, z / l] : [0, 0, 0]) as Vec3, area: l / 2, key };
}
