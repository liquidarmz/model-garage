import { type TriMesh, type Vec3, computeBounds } from './mesh';

/** Farthest a point may be from the surface and still be reported as near it, at least, mm. */
export const NEAR = 1.7;

/** Coarse map of the space around a piece, so points far from its surface need no exact test. */
export class Zones {
  private cell: number;
  private lo: Vec3;
  private n: Vec3;
  /** 0 = near the surface, 1 = outside, 2 = deep inside. */
  private kind: Uint8Array;

  constructor(mesh: TriMesh) {
    const { min, max } = computeBounds(mesh.positions), size = max.map((v, k) => v - min[k]);
    this.cell = Math.max(NEAR, Math.cbrt((size[0] * size[1] * size[2]) / 1.2e6));
    const c = this.cell, pad = 2;
    this.lo = min.map((v) => v - pad * c) as Vec3;
    this.n = size.map((v) => Math.ceil(v / c) + 2 * pad + 1) as Vec3;
    const [nx, ny, nz] = this.n, { positions: p, indices: idx } = mesh;
    const kind = (this.kind = new Uint8Array(nx * ny * nz).fill(2));
    for (let t = 0; t < idx.length; t += 3) {
      const a = [0, 0, 0], b = [0, 0, 0];
      for (let k = 0; k < 3; k++) {
        const x = p[idx[t] * 3 + k], y = p[idx[t + 1] * 3 + k], z = p[idx[t + 2] * 3 + k];
        a[k] = Math.floor((Math.min(x, y, z) - this.lo[k]) / c) - 1;
        b[k] = Math.floor((Math.max(x, y, z) - this.lo[k]) / c) + 1;
      }
      // Big slanted triangles would fill their whole box: split those up.
      const spans = b.map((v, k) => v - a[k] - 2);
      if (spans.filter((v) => v > 3).length > 1) { this.walk(p, idx, t, kind); continue; }
      for (let z = a[2]; z <= b[2]; z++) for (let y = a[1]; y <= b[1]; y++) kind.fill(0, (z * ny + y) * nx + a[0], (z * ny + y) * nx + b[0] + 1);
    }
    // Everything reachable from the corner without touching the surface is outside.
    const stack = new Int32Array(kind.length);
    let top = 1;
    kind[0] = 1;
    while (top) {
      const i = stack[--top], x = i % nx, y = Math.floor(i / nx) % ny, z = Math.floor(i / (nx * ny));
      const go = (j: number) => { if (kind[j] === 2) { kind[j] = 1; stack[top++] = j; } };
      if (x) go(i - 1);
      if (x < nx - 1) go(i + 1);
      if (y) go(i - nx);
      if (y < ny - 1) go(i + nx);
      if (z) go(i - nx * ny);
      if (z < nz - 1) go(i + nx * ny);
    }
  }

  private walk(p: Float32Array, idx: Uint32Array, t: number, kind: Uint8Array) {
    const [A, B, C] = [0, 1, 2].map((k) => idx[t + k] * 3), c = this.cell, [nx, ny] = this.n;
    const long = (i: number, j: number) => Math.hypot(p[i] - p[j], p[i + 1] - p[j + 1], p[i + 2] - p[j + 2]);
    const steps = Math.ceil(Math.max(long(A, B), long(B, C), long(C, A)) / (c * 0.6));
    for (let i = 0; i <= steps; i++) for (let j = 0; j <= steps - i; j++) {
      const u = i / steps, v = j / steps, w = 1 - u - v;
      const at = [0, 1, 2].map((k) => Math.floor((p[A + k] * w + p[B + k] * u + p[C + k] * v - this.lo[k]) / c));
      // Two cells around, since the steps skip a little.
      for (let z = at[2] - 1; z <= at[2] + 1; z++) for (let y = at[1] - 1; y <= at[1] + 1; y++) {
        const o = (z * ny + y) * nx;
        kind.fill(0, o + Math.max(0, at[0] - 1), o + at[0] + 2);
      }
    }
  }

  /** 0 = near the surface (or unsure), 1 = outside, 2 = deep inside. */
  at(x: number, y: number, z: number): number {
    const i = Math.floor((x - this.lo[0]) / this.cell), j = Math.floor((y - this.lo[1]) / this.cell), k = Math.floor((z - this.lo[2]) / this.cell);
    if (i < 0 || j < 0 || k < 0 || i >= this.n[0] || j >= this.n[1] || k >= this.n[2]) return 1;
    return this.kind[(k * this.n[1] + j) * this.n[0] + i];
  }
}
