import type { TriMesh, Vec3 } from './mesh';

const RES = 160;
const VIEWS = 32;

/**
 * Estimates how much of a point on the model can be seen. The model is drawn
 * as depth maps from directions people look at a print from (all around and
 * above, not from underneath); a point counts as seen when nothing is in
 * front of it.
 */
export class VisibilityMap {
  private views: { r: Vec3; u: Vec3; d: Vec3; depth: Float32Array }[] = [];
  private center: Vec3;
  private scale: number;
  private bias: number;

  constructor(mesh: TriMesh) {
    const p = mesh.positions, idx = mesh.indices;
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < p.length; i++) { const k = i % 3; if (p[i] < lo[k]) lo[k] = p[i]; if (p[i] > hi[k]) hi[k] = p[i]; }
    this.center = [0, 1, 2].map((k) => (lo[k] + hi[k]) / 2) as Vec3;
    const diag = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) || 1;
    this.scale = (RES - 4) / diag;
    this.bias = 2 / this.scale;
    for (let i = 0; i < VIEWS; i++) {
      // Even spread over the sphere from straight up down to 20 degrees below level.
      const z = 1 - ((i + 0.5) / VIEWS) * 1.34, s = Math.sqrt(Math.max(0, 1 - z * z)), a = i * 2.399963;
      const d: Vec3 = [s * Math.cos(a), s * Math.sin(a), z];
      const r: Vec3 = [-Math.sin(a), Math.cos(a), 0];
      const u: Vec3 = [d[1] * r[2] - d[2] * r[1], d[2] * r[0] - d[0] * r[2], d[0] * r[1] - d[1] * r[0]];
      this.views.push({ r, u, d, depth: new Float32Array(RES * RES).fill(-Infinity) });
    }
    const nv = p.length / 3, sx = new Float32Array(nv), sy = new Float32Array(nv), sz = new Float32Array(nv);
    for (const v of this.views) {
      for (let i = 0; i < nv; i++) {
        const x = p[i * 3] - this.center[0], y = p[i * 3 + 1] - this.center[1], z = p[i * 3 + 2] - this.center[2];
        sx[i] = (x * v.r[0] + y * v.r[1] + z * v.r[2]) * this.scale + RES / 2;
        sy[i] = (x * v.u[0] + y * v.u[1] + z * v.u[2]) * this.scale + RES / 2;
        sz[i] = x * v.d[0] + y * v.d[1] + z * v.d[2];
      }
      for (let t = 0; t < idx.length; t += 3) this.raster(v.depth, sx, sy, sz, idx[t], idx[t + 1], idx[t + 2]);
    }
  }

  private raster(depth: Float32Array, sx: Float32Array, sy: Float32Array, sz: Float32Array, a: number, b: number, c: number) {
    const ax = sx[a], ay = sy[a], bx = sx[b], by = sy[b], cx = sx[c], cy = sy[c];
    const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    if (area <= 0) return; // faces away
    const x0 = Math.max(0, Math.ceil(Math.min(ax, bx, cx) - 0.5)), x1 = Math.min(RES - 1, Math.floor(Math.max(ax, bx, cx) - 0.5));
    const y0 = Math.max(0, Math.ceil(Math.min(ay, by, cy) - 0.5)), y1 = Math.min(RES - 1, Math.floor(Math.max(ay, by, cy) - 0.5));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const px = x + 0.5, py = y + 0.5;
      const wa = ((bx - px) * (cy - py) - (by - py) * (cx - px)) / area;
      const wb = ((cx - px) * (ay - py) - (cy - py) * (ax - px)) / area;
      const wc = 1 - wa - wb;
      if (wa < 0 || wb < 0 || wc < 0) continue;
      const z = wa * sz[a] + wb * sz[b] + wc * sz[c], i = y * RES + x;
      if (z > depth[i]) depth[i] = z;
    }
  }

  /** Share of viewing directions (0-1) this surface point can be seen from. */
  seen(pt: Vec3): number {
    const x = pt[0] - this.center[0], y = pt[1] - this.center[1], z = pt[2] - this.center[2];
    let n = 0;
    for (const v of this.views) {
      const px = Math.floor((x * v.r[0] + y * v.r[1] + z * v.r[2]) * this.scale + RES / 2);
      const py = Math.floor((x * v.u[0] + y * v.u[1] + z * v.u[2]) * this.scale + RES / 2);
      const d = x * v.d[0] + y * v.d[1] + z * v.d[2];
      const front = px >= 0 && py >= 0 && px < RES && py < RES ? v.depth[py * RES + px] : -Infinity;
      if (d >= front - this.bias) n++;
    }
    return n / this.views.length;
  }

  /** Average share of directions a closed outline can be seen from. */
  seenAlong(points: Vec3[]): number {
    if (!points.length) return 0;
    const step = Math.max(1, Math.floor(points.length / 80));
    let s = 0, n = 0;
    for (let i = 0; i < points.length; i += step) { s += this.seen(points[i]); n++; }
    return s / n;
  }
}
