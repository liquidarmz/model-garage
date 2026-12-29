import { dot } from './geometry';
import type { Vec3 } from './mesh';

/** A round knob or the round hollow it sits in. */
export interface Ball { center: Vec3; r: number; hollow: boolean; /** Share of the full sphere that is there. */ share: number }

/** Finds parts of spheres in evenly spread surface points with normals. */
export function findBalls(p: Float32Array, n: Float32Array, count: number, each: number): Ball[] {
  const at = (a: Float32Array, i: number): Vec3 => [a[i * 3], a[i * 3 + 1], a[i * 3 + 2]];
  // Points by cell, to pair each with ones a few millimeters away.
  const cell = Math.max(2.5, Math.sqrt(each) * 2.5), grid = new Map<string, number[]>();
  const key = (x: number, y: number, z: number) => `${Math.floor(x / cell)},${Math.floor(y / cell)},${Math.floor(z / cell)}`;
  for (let i = 0; i < count; i++) {
    const k = key(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]), l = grid.get(k);
    if (l) l.push(i); else grid.set(k, [i]);
  }
  // Two points of a sphere have normals that meet at its center: let every pair vote for one.
  const votes = new Map<string, { n: number; c: Vec3; r: number }>();
  for (let i = 0; i < count; i++) {
    const a = at(p, i), na = at(n, i);
    for (const [dx, dy, dz] of [[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 0], [0, 1, 1], [1, 0, 1], [3, 0, 0], [0, 3, 0], [0, 0, 3], [2, 2, 0], [0, 2, 2], [2, 0, 2]]) {
      const l = grid.get(key(a[0] + dx * cell, a[1] + dy * cell, a[2] + dz * cell));
      if (!l) continue;
      const j = l[i % l.length], b = at(p, j), nb = at(n, j);
      const dn = [0, 1, 2].map((k) => na[k] - nb[k]) as Vec3, d = [0, 1, 2].map((k) => a[k] - b[k]) as Vec3, bend = dot(dn, dn);
      if (bend < 0.02) continue;
      const r = dot(d, dn) / bend;
      if (Math.abs(r) < 1.8 || Math.abs(r) > 40) continue;
      const c = [0, 1, 2].map((k) => (a[k] - r * na[k] + b[k] - r * nb[k]) / 2) as Vec3;
      if (Math.hypot(...d.map((x, k) => x - r * dn[k])) > 0.1 + Math.abs(r) * 0.04) continue;
      const w = Math.max(1, Math.abs(r) * 0.1), k = `${Math.round(c[0] / w)},${Math.round(c[1] / w)},${Math.round(c[2] / w)},${Math.sign(r) * Math.round(Math.log(Math.abs(r)) / 0.12)}`;
      const v = votes.get(k);
      if (v) { v.n++; for (let q = 0; q < 3; q++) v.c[q] += (c[q] - v.c[q]) / v.n; v.r += (r - v.r) / v.n; } else votes.set(k, { n: 1, c, r });
    }
  }
  const found: Ball[] = [];
  // Broad gentle curves and tiny bumps collect many stray votes, so every size gets its own turn.
  const bands = new Map<number, { n: number; c: Vec3; r: number }[]>();
  for (const v of votes.values()) {
    if (v.n < 4) continue;
    const k = Math.sign(v.r) * (1 + Math.floor(Math.log(Math.abs(v.r) / 1.8) / 0.35)), l = bands.get(k);
    if (l) l.push(v); else bands.set(k, [v]);
  }
  for (const v of [...bands.values()].flatMap((l) => l.sort((x, y) => y.n - x.n).slice(0, 25))) {
    if (found.some((b) => Math.hypot(...b.center.map((x, k) => x - v.c[k])) < b.r * 0.25 && b.share > 0.4 && b.hollow === v.r < 0)) continue;
    let { c, r } = v, hit = 0;
    for (let pass = 0; pass < 4; pass++) {
      const slack = pass < 2 ? 0.35 + Math.abs(r) * 0.03 : 0.15 + Math.abs(r) * 0.012;
      const move: Vec3 = [0, 0, 0], shape = [0, 0, 0];
      let grow = 0;
      hit = 0;
      const step = pass ? 1 : 4;
      for (let i = 0; i < count; i += step) {
        const d = [p[i * 3] - c[0], p[i * 3 + 1] - c[1], p[i * 3 + 2] - c[2]], len = Math.hypot(d[0], d[1], d[2]);
        const off = len - Math.abs(r);
        if (Math.abs(off) > slack || ((d[0] * n[i * 3] + d[1] * n[i * 3 + 1] + d[2] * n[i * 3 + 2]) / len) * Math.sign(r) < 0.95) continue;
        hit++; grow += off;
        for (let k = 0; k < 3; k++) { move[k] += (off * d[k]) / len; shape[k] += (d[k] / len) ** 2; }
      }
      if (hit * step < 8 || (hit * step * each) / (4 * Math.PI * r * r) < 0.06) { hit = 0; break; }
      const mean = grow / hit;
      c = c.map((x, k) => x + (move[k] / hit) / Math.max(0.15, shape[k] / hit) * 0.7) as Vec3;
      r += Math.sign(r) * mean * 0.7;
    }
    const share = (hit * each) / (4 * Math.PI * r * r);
    if (hit < 12 || share < (Math.abs(r) > 8 ? 0.13 : 0.28)) continue;
    const same = found.findIndex((b) => Math.hypot(...b.center.map((x, k) => x - c[k])) < Math.max(1, b.r * 0.3) && b.hollow === r < 0);
    if (same >= 0) { if (found[same].share >= share) continue; found.splice(same, 1); }
    found.push({ center: c, r: Math.abs(r), hollow: r < 0, share });
  }
  const best = found.sort((x, y) => y.share - x.share);
  return [...best.filter((b) => b.hollow).slice(0, 8), ...best.filter((b) => !b.hollow).slice(0, 8)];
}
