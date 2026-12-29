/**
 * Joints with no peg and no flat face: a torn or sculpted edge that only fits its own imprint.
 * Every spot gets a short description of the relief around it. A spot and its imprint read the same
 * with the heights turned over, so pairs of such spots say how one piece would sit in the other.
 */
import { type Mat4, invRigid, mulMat } from './mat';
import type { Vec3 } from './mesh';

export interface Relief { p: Float32Array; n: Float32Array; sign: Float32Array; plain: Uint8Array; count: number }

const HARMONICS = 4;
/** Likely partners remembered for every spot. */
const KEEP = 16;
/** Share of the spots around a joint that has to agree before the whole pieces are compared. */
export const NEARBY = 0.75;
export const SIGN = 5 + HARMONICS * 2;

export function relief(P: Float32Array, N: Float32Array, count: number, reach: number, spots = 900): Relief {
  const cells = new Map<string, number[]>(), key = (x: number, y: number, z: number) => `${Math.floor(x / reach)},${Math.floor(y / reach)},${Math.floor(z / reach)}`;
  for (let i = 0; i < count; i++) { const k = key(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]), c = cells.get(k); if (c) c.push(i); else cells.set(k, [i]); }
  const step = Math.max(1, count / spots), m = Math.floor(count / step);
  const out: Relief = { p: new Float32Array(m * 3), n: new Float32Array(m * 3), sign: new Float32Array(m * SIGN), plain: new Uint8Array(m), count: 0 };
  for (let s = 0; s < m; s++) {
    const i = Math.floor(s * step), o = [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]], n = [0, 0, 0], near: number[] = [];
    for (let a = -1; a < 2; a++) for (let b = -1; b < 2; b++) for (let c = -1; c < 2; c++) {
      for (const j of cells.get(key(o[0] + a * reach, o[1] + b * reach, o[2] + c * reach)) ?? []) {
        const d = (P[j * 3] - o[0]) ** 2 + (P[j * 3 + 1] - o[1]) ** 2 + (P[j * 3 + 2] - o[2]) ** 2;
        if (d > reach * reach || N[j * 3] * N[i * 3] + N[j * 3 + 1] * N[i * 3 + 1] + N[j * 3 + 2] * N[i * 3 + 2] < -0.2) continue;
        near.push(j);
        if (d < reach * reach * 0.2) for (let k = 0; k < 3; k++) n[k] += N[j * 3 + k];
      }
    }
    const l = Math.hypot(n[0], n[1], n[2]);
    if (near.length < 25 || l < 1e-6) continue;
    for (let k = 0; k < 3; k++) n[k] /= l;
    const u = Math.abs(n[0]) > 0.7 ? [-n[2], 0, n[0]] : [0, n[2], -n[1]], ul = Math.hypot(...u); for (let k = 0; k < 3; k++) u[k] /= ul;
    const v = [n[1] * u[2] - n[2] * u[1], n[2] * u[0] - n[0] * u[2], n[0] * u[1] - n[1] * u[0]];
    const ring = [0, 0, 0], many = [0, 0, 0], re = new Float64Array(HARMONICS * 2), im = new Float64Array(HARMONICS * 2), halves = [0, 0];
    let zero = 0, zeros = 0, square = 0;
    const seen = near.map((j) => {
      const d = [P[j * 3] - o[0], P[j * 3 + 1] - o[1], P[j * 3 + 2] - o[2]], h = d[0] * n[0] + d[1] * n[1] + d[2] * n[2];
      const x = d[0] * u[0] + d[1] * u[1] + d[2] * u[2], y = d[0] * v[0] + d[1] * v[1] + d[2] * v[2], r = Math.hypot(x, y) / reach;
      if (r < 0.3) { zero += h; zeros++; }
      return [r, Math.atan2(y, x), h];
    });
    zero /= zeros || 1;
    for (const [r, t, high] of seen) {
      const h = (high - zero) / reach, q = r < 0.45 ? 0 : r < 0.75 ? 1 : 2, half = r < 0.65 ? 0 : 1;
      ring[q] += h; many[q]++; square += h * h; halves[half]++;
      for (let k = 0; k < HARMONICS; k++) { re[half * HARMONICS + k] += h * Math.cos((k + 1) * t); im[half * HARMONICS + k] += h * Math.sin((k + 1) * t); }
    }
    const at = out.count++, S = at * SIGN, rough = Math.sqrt(square / near.length);
    for (let k = 0; k < 3; k++) { out.p[at * 3 + k] = o[k] + n[k] * zero; out.n[at * 3 + k] = n[k]; out.sign[S + k] = ring[k] / Math.max(1, many[k]); }
    out.sign[S + 3] = rough;
    out.sign[S + 4] = near.length / (count * 1); // how full the ball is; only a tie-break
    for (let k = 0; k < HARMONICS * 2; k++) out.sign[S + 5 + k] = (Math.hypot(re[k], im[k]) / Math.max(1, halves[k < HARMONICS ? 0 : 1])) * 1.4;
    out.plain[at] = rough < 0.05 ? 1 : 0;
  }
  return out;
}

/** Places for B on A where B's relief is the imprint of A's, most promising first. */
export function imprints(A: Relief, B: Relief, reach: number, check: (m: Mat4) => number, tries = 6000): { matrix: Mat4; value: number }[] {
  const pairs: { a: number; b: number; d: number }[] = [], rough = (R: Relief) => Array.from({ length: R.count }, (_, i) => i).filter((i) => !R.plain[i]).sort((i, j) => R.sign[i * SIGN + 3] - R.sign[j * SIGN + 3]);
  // Sorted by roughness, so only spots about as rough need comparing.
  const as = rough(A), bs = rough(B), W = SIGN - 4, table = new Float32Array(as.length * W), r = Float32Array.from(as, (i) => A.sign[i * SIGN + 3]), want = new Float32Array(W);
  as.forEach((i, k) => { for (let c = 0; c < W; c++) table[k * W + c] = A.sign[i * SIGN + (c < 3 ? c : c + 2)] * (c < 3 ? -1 : 1); });
  const bestD = new Float64Array(KEEP), bestA = new Int32Array(KEEP);
  let low = 0;
  for (const b of bs) {
    const mine = B.sign[b * SIGN + 3], span = mine * 0.25;
    for (let c = 0; c < W; c++) want[c] = B.sign[b * SIGN + (c < 3 ? c : c + 2)];
    while (low < as.length && r[low] < mine - span) low++;
    bestD.fill(Infinity);
    for (let k = low; k < as.length && r[k] < mine + span; k++) {
      let d = 0;
      for (let c = 0; c < W && d < bestD[KEEP - 1]; c++) { const e = table[k * W + c] - want[c]; d += e * e; }
      if (d >= bestD[KEEP - 1]) continue;
      let q = KEEP - 1;
      for (; q && bestD[q - 1] > d; q--) { bestD[q] = bestD[q - 1]; bestA[q] = bestA[q - 1]; }
      bestD[q] = d; bestA[q] = as[k];
    }
    for (let q = 0; q < KEEP; q++) if (bestD[q] < Infinity) pairs.push({ a: bestA[q], b, d: Math.sqrt(bestD[q]) / (0.05 + mine) });
  }
  pairs.sort((x, y) => x.d - y.d);
  const top = pairs.slice(0, 4000), dot = (x: Float32Array, i: number, y: Float32Array, j: number) => x[i * 3] * y[j * 3] + x[i * 3 + 1] * y[j * 3 + 1] + x[i * 3 + 2] * y[j * 3 + 2];
  const found: { matrix: Mat4; value: number }[] = [];
  const line = (R: Relief, i: number, j: number) => [0, 1, 2].map((k) => R.p[j * 3 + k] - R.p[i * 3 + k]) as Vec3;
  const lean = (v: Vec3, R: Relief, i: number, l: number) => (v[0] * R.n[i * 3] + v[1] * R.n[i * 3 + 1] + v[2] * R.n[i * 3 + 2]) / l;
  const agree = local(A, B, reach);
  const likely: { matrix: Mat4; value: number }[] = [];
  let done = 0;
  for (let sum = 1; sum < top.length * 2 && done < tries; sum++) for (let j = Math.max(1, sum - top.length + 1); j < Math.min(sum, top.length) && done < tries; j++) {
    const i = sum - j;
    if (i >= j || i < 0) continue;
    const x = top[i], y = top[j];
    // Most pairs fail on distance alone, so that comes first and without making anything.
    const p = x.a * 3, q = y.a * 3, u = x.b * 3, w = y.b * 3;
    const da = Math.sqrt((A.p[q] - A.p[p]) ** 2 + (A.p[q + 1] - A.p[p + 1]) ** 2 + (A.p[q + 2] - A.p[p + 2]) ** 2);
    if (da < reach * 0.6 || da > reach * 5) continue;
    if (Math.abs(da - Math.sqrt((B.p[w] - B.p[u]) ** 2 + (B.p[w + 1] - B.p[u + 1]) ** 2 + (B.p[w + 2] - B.p[u + 2]) ** 2)) > reach * 0.2) continue;
    const va = line(A, x.a, y.a), vb = line(B, x.b, y.b), la = Math.hypot(...va), lb = Math.hypot(...vb);
    if (Math.abs(dot(A.n, x.a, A.n, y.a) - dot(B.n, x.b, B.n, y.b)) > 0.2) continue;
    if (Math.abs(lean(va, A, x.a, la) + lean(vb, B, x.b, lb)) > 0.18 || Math.abs(lean(va, A, y.a, la) + lean(vb, B, y.b, lb)) > 0.18) continue;
    const fa = frame(A, x.a, y.a, va, 1), fb = frame(B, x.b, y.b, vb, -1);
    if (!fa || !fb) continue;
    const matrix = mulMat(fa, invRigid(fb));
    if (agree.near(matrix, x.b, y.b) < NEARBY) continue;
    done++;
    likely.push({ matrix, value: agree.all(matrix) });
  }
  // Only the ones where most of the surface lies together are worth measuring properly.
  for (const { matrix } of likely.sort((p, q) => q.value - p.value).slice(0, 200)) {
    const value = check(matrix);
    if (value > 0) found.push({ matrix, value });
  }
  return found.sort((p, q) => q.value - p.value);
}

/** Share of the spots around a joint that lie on the other piece; far quicker than a look at the whole of both. */
function local(A: Relief, B: Relief, reach: number) {
  // For every small cube near A, the spot closest to its middle: one look-up answers what is there.
  const cell = reach * 0.4, SIZE = 1 << Math.ceil(Math.log2(Math.max(1024, A.count * 40))), keys = new Float64Array(SIZE).fill(-1), spot = new Int32Array(SIZE), gap = new Float32Array(SIZE);
  const key = (x: number, y: number, z: number) => (x + 4000) * 67108864 + (y + 4000) * 8192 + z + 4000;
  const find = (k: number) => { let h = (Math.imul(k % 4294967291, 2654435761) >>> 0) % SIZE; while (keys[h] !== -1 && keys[h] !== k) h = (h + 1) % SIZE; return h; };
  for (let i = 0; i < A.count; i++) {
    const x = A.p[i * 3] / cell, y = A.p[i * 3 + 1] / cell, z = A.p[i * 3 + 2] / cell, cx = Math.floor(x), cy = Math.floor(y), cz = Math.floor(z);
    for (let u = cx - 1; u < cx + 2; u++) for (let v = cy - 1; v < cy + 2; v++) for (let w = cz - 1; w < cz + 2; w++) {
      const d = (u + 0.5 - x) ** 2 + (v + 0.5 - y) ** 2 + (w + 0.5 - z) ** 2, h = find(key(u, v, w));
      if (keys[h] === -1 || d < gap[h]) { keys[h] = key(u, v, w); gap[h] = d; spot[h] = i; }
    }
  }
  const around: number[][] = [];
  const near = (i: number) => (around[i] ??= (() => {
    const out: number[] = [];
    for (let j = 0; j < B.count; j++) if ((B.p[j * 3] - B.p[i * 3]) ** 2 + (B.p[j * 3 + 1] - B.p[i * 3 + 1]) ** 2 + (B.p[j * 3 + 2] - B.p[i * 3 + 2]) ** 2 < reach * reach) out.push(j);
    const step = Math.max(1, out.length / 14);
    return Array.from({ length: Math.min(14, out.length) }, (_, k) => out[Math.floor(k * step)]);
  })());
  const on = (m: Mat4, j: number) => {
    const x = B.p[j * 3], y = B.p[j * 3 + 1], z = B.p[j * 3 + 2], a = B.n[j * 3], b = B.n[j * 3 + 1], c = B.n[j * 3 + 2];
    const px = m[0] * x + m[4] * y + m[8] * z + m[12], py = m[1] * x + m[5] * y + m[9] * z + m[13], pz = m[2] * x + m[6] * y + m[10] * z + m[14];
    const nx = m[0] * a + m[4] * b + m[8] * c, ny = m[1] * a + m[5] * b + m[9] * c, nz = m[2] * a + m[6] * b + m[10] * c;
    const h = find(key(Math.floor(px / cell), Math.floor(py / cell), Math.floor(pz / cell)));
    if (keys[h] === -1) return 0;
    const i = spot[h] * 3, ax = A.n[i], ay = A.n[i + 1], az = A.n[i + 2];
    if (nx * ax + ny * ay + nz * az < -0.75 && Math.abs((px - A.p[i]) * ax + (py - A.p[i + 1]) * ay + (pz - A.p[i + 2]) * az) < reach * 0.16) return 1;
    return 0;
  };
  const pick = Array.from({ length: Math.min(400, B.count) }, (_, k) => Math.floor((k * B.count) / Math.min(400, B.count)));
  const all = (m: Mat4) => { let hits = 0; for (const j of pick) hits += on(m, j); return hits; };
  return { all, near: (m: Mat4, i: number, j: number) => {
    const one = near(i), two = near(j);
    let hits = 0;
    for (const k of one) hits += on(m, k);
    // Hopeless already.
    if (hits < one.length * NEARBY * 0.6) return 0;
    for (const k of two) hits += on(m, k);
    return hits / (one.length + two.length);
  } };
}

/** Axes that both pieces share at a joint: the line between two spots and the normals there. */
function frame(R: Relief, i: number, j: number, line: Vec3, sign: number): Mat4 | null {
  const l = Math.hypot(...line), x = line.map((v) => v / l) as Vec3;
  let z = [0, 1, 2].map((k) => (R.n[i * 3 + k] + R.n[j * 3 + k]) * sign) as Vec3;
  const d = x[0] * z[0] + x[1] * z[1] + x[2] * z[2];
  z = z.map((v, k) => v - d * x[k]) as Vec3;
  const h = Math.hypot(...z);
  if (h < 0.5) return null;
  z = z.map((v) => v / h) as Vec3;
  const y: Vec3 = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
  const o = [0, 1, 2].map((k) => (R.p[i * 3 + k] + R.p[j * 3 + k]) / 2);
  return [...x, 0, ...y, 0, ...z, 0, ...o, 1];
}
