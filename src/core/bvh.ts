import type { TriMesh, Vec3 } from './mesh';

export interface Hit {
  dist: number;
  point: Vec3;
  tri: number;
}

const LEAF = 6;

/** Bounding-volume tree over a mesh's triangles: closest point and inside tests. */
export class TriTree {
  readonly mesh: TriMesh;
  private order: Uint32Array;
  /** 6 floats per node: min xyz, max xyz. */
  private box: Float32Array;
  /** Per node: first child (inner) or start index (leaf), and triangle count (0 = inner). */
  private first: Uint32Array;
  private count: Uint32Array;
  private nodes = 1;
  /** Reused walk stack; the tree is never deeper than this for real meshes. */
  private walk = new Uint32Array(4096);
  private far = new Float64Array(4096);

  constructor(mesh: TriMesh) {
    this.mesh = mesh;
    const n = mesh.indices.length / 3;
    this.order = new Uint32Array(n);
    const cen = new Float32Array(n * 3);
    const p = mesh.positions, idx = mesh.indices;
    for (let t = 0; t < n; t++) {
      this.order[t] = t;
      for (let k = 0; k < 3; k++) cen[t * 3 + k] = (p[idx[t * 3] * 3 + k] + p[idx[t * 3 + 1] * 3 + k] + p[idx[t * 3 + 2] * 3 + k]) / 3;
    }
    const cap = Math.max(2, n * 2);
    this.box = new Float32Array(cap * 6);
    this.first = new Uint32Array(cap);
    this.count = new Uint32Array(cap);
    const stack: [number, number, number][] = [[0, 0, n]];
    while (stack.length) {
      const [node, start, end] = stack.pop()!;
      const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      const cl = [Infinity, Infinity, Infinity], ch = [-Infinity, -Infinity, -Infinity];
      for (let i = start; i < end; i++) {
        const t = this.order[i];
        for (let k = 0; k < 3; k++) {
          for (let v = 0; v < 3; v++) {
            const x = p[idx[t * 3 + v] * 3 + k];
            if (x < lo[k]) lo[k] = x;
            if (x > hi[k]) hi[k] = x;
          }
          const c = cen[t * 3 + k];
          if (c < cl[k]) cl[k] = c;
          if (c > ch[k]) ch[k] = c;
        }
      }
      this.box.set([...lo, ...hi], node * 6);
      if (end - start <= LEAF) { this.first[node] = start; this.count[node] = end - start; continue; }
      let axis = 0;
      for (let k = 1; k < 3; k++) if (ch[k] - cl[k] > ch[axis] - cl[axis]) axis = k;
      const mid = (cl[axis] + ch[axis]) / 2;
      let i = start, j = end - 1;
      while (i <= j) {
        if (cen[this.order[i] * 3 + axis] < mid) i++;
        else { const s = this.order[i]; this.order[i] = this.order[j]; this.order[j] = s; j--; }
      }
      if (i === start || i === end) i = (start + end) >> 1; // all centers in one spot
      const child = this.nodes;
      this.nodes += 2;
      this.first[node] = child;
      stack.push([child, start, i], [child + 1, i, end]);
    }
  }

  private boxDist2(node: number, x: number, y: number, z: number): number {
    const b = this.box, o = node * 6;
    const dx = x < b[o] ? b[o] - x : x > b[o + 3] ? x - b[o + 3] : 0;
    const dy = y < b[o + 1] ? b[o + 1] - y : y > b[o + 4] ? y - b[o + 4] : 0;
    const dz = z < b[o + 2] ? b[o + 2] - z : z > b[o + 5] ? z - b[o + 5] : 0;
    return dx * dx + dy * dy + dz * dz;
  }

  /** Closest surface point within `maxDist`, or null. */
  closest(x: number, y: number, z: number, maxDist = Infinity): Hit | null {
    let best = maxDist * maxDist;
    let hit: Hit | null = null;
    const { walk, count, first, order } = this;
    const { far } = this;
    let top = 1;
    walk[0] = 0;
    far[0] = this.boxDist2(0, x, y, z);
    const q: Vec3 = [0, 0, 0];
    while (top) {
      const node = walk[--top];
      if (far[top] > best) continue;
      const c = count[node], f = first[node];
      if (c) {
        for (let i = f; i < f + c; i++) {
          const d = closestOnTriangle(this.mesh, order[i], x, y, z, q);
          if (d <= best) { best = d; hit = { dist: Math.sqrt(d), point: [q[0], q[1], q[2]], tri: order[i] }; }
        }
      } else {
        const one = this.boxDist2(f, x, y, z), two = this.boxDist2(f + 1, x, y, z), swap = one < two;
        const later = swap ? two : one, sooner = swap ? one : two;
        if (later <= best) { far[top] = later; walk[top++] = swap ? f + 1 : f; }
        if (sooner <= best) { far[top] = sooner; walk[top++] = swap ? f : f + 1; }
      }
    }
    return hit;
  }

  /** Where the line through `pt` along `axis` crosses the surface, sorted. */
  crossings(pt: Vec3, axis: number): number[] {
    const u = (axis + 1) % 3, v = (axis + 2) % 3;
    const { positions: p, indices: idx } = this.mesh;
    const b = this.box;
    const hits: number[] = [];
    const stack = [0];
    while (stack.length) {
      const node = stack.pop()!, o = node * 6;
      if (b[o + u] > pt[u] || b[o + 3 + u] < pt[u] || b[o + v] > pt[v] || b[o + 3 + v] < pt[v]) continue;
      const c = this.count[node], f = this.first[node];
      if (!c) { stack.push(f, f + 1); continue; }
      for (let i = f; i < f + c; i++) {
        const t = this.order[i] * 3;
        const A = idx[t] * 3, B = idx[t + 1] * 3, C = idx[t + 2] * 3;
        const e = (P: number, Q: number) => (p[Q + u] - p[P + u]) * (pt[v] - p[P + v]) - (p[Q + v] - p[P + v]) * (pt[u] - p[P + u]);
        const wc = e(A, B), wa = e(B, C), wb = e(C, A);
        if (!((wa >= 0 && wb >= 0 && wc >= 0) || (wa <= 0 && wb <= 0 && wc <= 0))) continue;
        const s = wa + wb + wc;
        if (s) hits.push((wa * p[A + axis] + wb * p[B + axis] + wc * p[C + axis]) / s);
      }
    }
    return hits.sort((x, y) => x - y);
  }

  /** Inside test by majority vote over three axes, so a few holes don't flip the answer. */
  inside(pt: Vec3): boolean {
    const odd = (k: number) => { let n = 0; for (const h of this.crossings(pt, k)) if (h > pt[k]) n++; return n & 1; };
    const x = odd(0), y = odd(1);
    return (x === y ? x : odd(2)) === 1;
  }
}

/** Closest point on triangle `t` (Ericson); writes it to `out` and returns the squared distance. */
function closestOnTriangle(m: TriMesh, t: number, x: number, y: number, z: number, out: Vec3): number {
  const p = m.positions, a = m.indices[t * 3] * 3, b = m.indices[t * 3 + 1] * 3, c = m.indices[t * 3 + 2] * 3;
  const ax = p[a], ay = p[a + 1], az = p[a + 2];
  const abx = p[b] - ax, aby = p[b + 1] - ay, abz = p[b + 2] - az;
  const acx = p[c] - ax, acy = p[c + 1] - ay, acz = p[c + 2] - az;
  const apx = x - ax, apy = y - ay, apz = z - az;
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) return span(ax, ay, az, abx, aby, abz, acx, acy, acz, x, y, z, out, 0, 0);
  const bpx = x - p[b], bpy = y - p[b + 1], bpz = z - p[b + 2];
  const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return span(ax, ay, az, abx, aby, abz, acx, acy, acz, x, y, z, out, 1, 0);
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return span(ax, ay, az, abx, aby, abz, acx, acy, acz, x, y, z, out, d1 / (d1 - d3), 0);
  const cpx = x - p[c], cpy = y - p[c + 1], cpz = z - p[c + 2];
  const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) return span(ax, ay, az, abx, aby, abz, acx, acy, acz, x, y, z, out, 0, 1);
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return span(ax, ay, az, abx, aby, abz, acx, acy, acz, x, y, z, out, 0, d2 / (d2 - d6));
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { const w = (d4 - d3) / (d4 - d3 + d5 - d6); return span(ax, ay, az, abx, aby, abz, acx, acy, acz, x, y, z, out, 1 - w, w); }
  const den = va + vb + vc;
  return den ? span(ax, ay, az, abx, aby, abz, acx, acy, acz, x, y, z, out, vb / den, vc / den) : span(ax, ay, az, abx, aby, abz, acx, acy, acz, x, y, z, out, 0, 0);
}

function span(ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number, x: number, y: number, z: number, out: Vec3, v: number, w: number): number {
  out[0] = ax + v * bx + w * cx; out[1] = ay + v * by + w * cy; out[2] = az + v * bz + w * cz;
  const dx = out[0] - x, dy = out[1] - y, dz = out[2] - z;
  return dx * dx + dy * dy + dz * dz;
}
