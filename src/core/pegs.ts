/**
 * Pegs and the holes they go into, on scanned or sculpted meshes where the flat end is too rough
 * to count as one flat face: grow a nearly flat patch, then look at which way its rim turns.
 */
import { type TriMesh, type Vec3, triAdjacency, triangleNormalsAndAreas } from './mesh';

export interface PegEnd {
  /** The end of a peg, or the floor of a hole. */
  kind: 'peg' | 'hole';
  center: Vec3;
  /** Out of the material. */
  normal: Vec3;
  area: number;
}

/** Leaning up to this far from the patch still counts as flat (cosine). */
const LEAN = 0.95;
/** Roughness allowed across a patch, mm. */
const ROUGH = 0.35;

export function findPegs(mesh: TriMesh, least = 10, most = 3000): PegEnd[] {
  const { normals, areas } = triangleNormalsAndAreas(mesh), near = triAdjacency(mesh), n = areas.length, P = mesh.positions, I = mesh.indices;
  const taken = new Uint8Array(n), mark = new Int32Array(n).fill(-1), out: PegEnd[] = [];
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => areas[b] - areas[a]);
  const mid = (t: number, k: number) => (P[I[t * 3] * 3 + k] + P[I[t * 3 + 1] * 3 + k] + P[I[t * 3 + 2] * 3 + k]) / 3;
  let id = 0;
  const grow = (seed: number, normal: Vec3, d: number) => {
    const list = [seed], me = ++id;
    mark[seed] = me;
    for (let q = 0; q < list.length; q++) for (let e = 0; e < 3; e++) {
      const t = near[list[q] * 3 + e];
      if (t < 0 || mark[t] === me || taken[t]) continue;
      if (normals[t * 3] * normal[0] + normals[t * 3 + 1] * normal[1] + normals[t * 3 + 2] * normal[2] < LEAN) continue;
      if (Math.abs(mid(t, 0) * normal[0] + mid(t, 1) * normal[1] + mid(t, 2) * normal[2] - d) > ROUGH) continue;
      mark[t] = me;
      list.push(t);
    }
    return list;
  };
  const fit = (list: number[]) => {
    const s = [0, 0, 0], c = [0, 0, 0];
    let area = 0;
    for (const t of list) { area += areas[t]; for (let k = 0; k < 3; k++) { s[k] += normals[t * 3 + k] * areas[t]; c[k] += mid(t, k) * areas[t]; } }
    const l = Math.hypot(...s) || 1, normal = s.map((v) => v / l) as Vec3, center = c.map((v) => v / Math.max(area, 1e-9)) as Vec3;
    return { normal, center, area, d: normal[0] * center[0] + normal[1] * center[1] + normal[2] * center[2] };
  };
  for (const seed of order) {
    if (taken[seed] || !(areas[seed] > 0)) continue;
    let list = [seed], f = fit(list);
    // Start small, then let the patch settle on its own plane.
    for (let round = 0; round < 4; round++) { list = grow(seed, f.normal, f.d); const g = fit(list), done = Math.abs(g.area - f.area) < 0.01 * g.area; f = g; if (done) break; }
    for (const t of list) taken[t] = 1;
    if (f.area < least || f.area > most) continue;
    // Which way does the surface go on beyond the rim?
    const me = mark[seed];
    let rim = 0, up = 0, down = 0;
    for (const t of list) for (let e = 0; e < 3; e++) {
      const o = near[t * 3 + e];
      if (o >= 0 && mark[o] === me) continue;
      const a = I[t * 3 + e] * 3, b = I[t * 3 + ((e + 1) % 3)] * 3, long = Math.hypot(P[a] - P[b], P[a + 1] - P[b + 1], P[a + 2] - P[b + 2]);
      rim += long;
      // Step over the rounded edge to the wall proper.
      const h = wall(o, f.normal, f.d);
      if (h > 0.5) up += long; else if (h < -0.5) down += long;
    }
    if (rim * rim > 60 * f.area) continue;
    if (up > rim * 0.55 && down < rim * 0.15) out.push({ kind: 'hole', center: f.center, normal: f.normal, area: f.area });
    else if (down > rim * 0.55 && up < rim * 0.15) out.push({ kind: 'peg', center: f.center, normal: f.normal, area: f.area });
  }
  return out.sort((a, b) => b.area - a.area);

  /** Whether a steep wall starts here: 1 rising out of the material, -1 falling away, 0 when the surface just curves on. */
  function wall(from: number, normal: Vec3, d: number): number {
    if (from < 0) return 0;
    const seen = [from];
    for (let q = 0; q < seen.length && seen.length < 30; q++) {
      const s = seen[q], h = mid(s, 0) * normal[0] + mid(s, 1) * normal[1] + mid(s, 2) * normal[2] - d;
      const lean = normals[s * 3] * normal[0] + normals[s * 3 + 1] * normal[1] + normals[s * 3 + 2] * normal[2];
      if (Math.abs(lean) < 0.35 && Math.abs(h) > 0.05) return Math.sign(h);
      if (Math.abs(h) > 1.2) continue;
      for (let e = 0; e < 3; e++) { const t = near[s * 3 + e]; if (t >= 0 && mark[t] !== id && !seen.includes(t)) seen.push(t); }
    }
    return 0;
  }
}
