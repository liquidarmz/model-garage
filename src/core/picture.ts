/**
 * Compare an arrangement of pieces with a picture of the finished model, without AI:
 * find the subject in the picture, look at the model from every side, and measure how well
 * the outline and the areas of color agree. Everything works at thumbnail size.
 */
import { type RGB, type RGBImage, hexToRgb, rgbToLab } from './imagePaint';
import type { TriMesh } from './mesh';
import type { Mat4 } from './mat';
import { spread } from './puzzle';

/** Part of a picture, as shares of its width and height. */
export interface Crop { x: number; y: number; w: number; h: number }

/** The subject of a picture, scaled so its longer side fills the grid. */
export interface Look {
  size: number;
  /** 1 where the subject is, 0 elsewhere. */
  mask: Uint8Array;
  lab: Float32Array;
  /** Where the subject sits in the picture. */
  box: Crop;
  /** How well the subject stands out from its surroundings, 0 to 1. */
  clear: number;
}

export interface Camera {
  right: Vec; down: Vec; toward: Vec;
  /** Size and place in the picture, when the subject's outline alone gets them wrong. */
  zoom?: number; dx?: number; dy?: number;
  /** How strongly near parts look bigger: 0 for a view from far away. */
  close?: number;
}
type Vec = [number, number, number];
export interface PictureMatch { score: number; outline: number; colors: number; camera: Camera }

const GRID = 64, WORK = 128;

/** Average the picture down to a small grid. */
function shrink(img: RGBImage, box: Crop, w: number, h: number): Float32Array {
  const out = new Float32Array(w * h * 4);
  const x0 = box.x * img.width, y0 = box.y * img.height, sx = (box.w * img.width) / w, sy = (box.h * img.height) / h;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let j = 0; j < 3; j++) {
        for (let i = 0; i < 3; i++) {
          const u = Math.floor(x0 + (x + (i + 0.5) / 3) * sx), v = Math.floor(y0 + (y + (j + 0.5) / 3) * sy);
          if (u < 0 || v < 0 || u >= img.width || v >= img.height) continue;
          const o = (v * img.width + u) * 4;
          r += img.data[o]; g += img.data[o + 1]; b += img.data[o + 2]; a += img.data[o + 3]; n++;
        }
      }
      const lab = rgbToLab([r / Math.max(1, n), g / Math.max(1, n), b / Math.max(1, n)]);
      out.set([...lab, a / 9 / 255], (y * w + x) * 4);
    }
  }
  return out;
}

const gap = (l: number, a: number, b: number, c: RGB) => ((l - c[0]) * 0.6) ** 2 + (a - c[1]) ** 2 + (b - c[2]) ** 2;

/** Main colors of the pixels a test picks, in Lab, with the share each holds. */
function shades(px: Float32Array, wanted: (i: number) => boolean, k: number): { c: RGB; share: number }[] {
  const at: number[] = [];
  for (let i = 0; i < px.length / 4; i++) if (wanted(i)) at.push(i);
  if (!at.length) return [];
  const mid: RGB[] = [];
  let far = at[at.length >> 1];
  while (mid.length < k) {
    mid.push([px[far * 4], px[far * 4 + 1], px[far * 4 + 2]]);
    let most = 0;
    for (const i of at) {
      const d = Math.min(...mid.map((c) => gap(px[i * 4], px[i * 4 + 1], px[i * 4 + 2], c)));
      if (d > most) { most = d; far = i; }
    }
    if (most < 25) break;
  }
  let count: number[] = [];
  for (let pass = 0; pass < 8; pass++) {
    const sum = mid.map(() => [0, 0, 0, 0]);
    for (const i of at) {
      let best = 0, bd = Infinity;
      for (let c = 0; c < mid.length; c++) { const d = gap(px[i * 4], px[i * 4 + 1], px[i * 4 + 2], mid[c]); if (d < bd) { bd = d; best = c; } }
      for (let j = 0; j < 3; j++) sum[best][j] += px[i * 4 + j];
      sum[best][3]++;
    }
    count = sum.map((s) => s[3]);
    sum.forEach((s, c) => { if (s[3]) mid[c] = [s[0] / s[3], s[1] / s[3], s[2] / s[3]]; });
  }
  return mid.map((c, i) => ({ c, share: count[i] / at.length })).filter((s) => s.share > 0);
}

/**
 * How big a jump in color separates each pixel from the edge of the picture, however you walk there.
 * A soft gradient behind the subject costs nothing; crossing the subject's outline does.
 */
function barrier(px: Float32Array, w: number, h: number): Float32Array {
  const n = w * h, out = new Float32Array(n);
  for (let k = 0; k < 3; k++) {
    const v = new Float32Array(n), f = k ? 1 : 0.6;
    for (let i = 0; i < n; i++) v[i] = px[i * 4 + k] * f;
    const lo = v.slice(), hi = v.slice(), d = new Float32Array(n).fill(Infinity);
    for (let i = 0; i < n; i++) { const x = i % w, y = (i / w) | 0; if (!x || !y || x === w - 1 || y === h - 1) d[i] = 0; }
    const from = (i: number, j: number) => {
      const l = Math.min(lo[j], v[i]), u = Math.max(hi[j], v[i]);
      if (d[j] < Infinity && u - l < d[i]) { d[i] = u - l; lo[i] = l; hi[i] = u; }
    };
    for (let pass = 0; pass < 3; pass++) {
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * w + x; if (x) from(i, i - 1); if (y) from(i, i - w); }
      for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) { const i = y * w + x; if (x < w - 1) from(i, i + 1); if (y < h - 1) from(i, i + w); }
    }
    for (let i = 0; i < n; i++) out[i] = Math.max(out[i], d[i]);
  }
  return out;
}

/** The value that best splits a list into low and high. */
function split(values: Float32Array): number {
  const top = values.reduce((a, b) => Math.max(a, b), 1e-6), bins = new Float32Array(64);
  for (const v of values) bins[Math.min(63, Math.floor((v / top) * 64))]++;
  let all = 0, n = values.length, below = 0, sum = 0, best = 0, at = 0;
  bins.forEach((c, i) => { all += c * i; });
  for (let i = 0; i < 63; i++) {
    below += bins[i]; sum += bins[i] * i;
    if (!below || below === n) continue;
    const apart = (below * (n - below)) * (sum / below - (all - sum) / (n - below)) ** 2;
    if (apart > best) { best = apart; at = i + 1; }
  }
  return (at / 64) * top;
}

/** The biggest connected area of a mask, and others not much smaller; captions and shadows are. */
function largest(mask: Uint8Array, w: number, h: number): Uint8Array {
  const label = new Int32Array(w * h), size = [0];
  for (let s = 0; s < mask.length; s++) {
    if (!mask[s] || label[s]) continue;
    const id = size.length, todo = [s];
    label[s] = id;
    let n = 0;
    while (todo.length) {
      const i = todo.pop()!, x = i % w;
      n++;
      for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
        if (j >= 0 && j < mask.length && mask[j] && !label[j]) { label[j] = id; todo.push(j); }
      }
    }
    size.push(n);
  }
  const most = Math.max(...size.slice(1), 0);
  return mask.map((v, i) => (v && size[label[i]] >= most * 0.22 ? 1 : 0));
}

/** Find the subject of a picture. A crop drawn by hand says where to look. */
export function readPicture(img: RGBImage, crop: Crop = { x: 0, y: 0, w: 1, h: 1 }): Look {
  const W = crop.w * img.width, H = crop.h * img.height, w = Math.max(8, Math.round((WORK * W) / Math.max(W, H))), h = Math.max(8, Math.round((WORK * H) / Math.max(W, H)));
  const px = shrink(img, crop, w, h), n = w * h;
  let mask: Uint8Array = new Uint8Array(n), clear = 1;
  let see = 0;
  for (let i = 0; i < n; i++) if (px[i * 4 + 3] < 0.3) see++;
  if (see > n * 0.05) {
    for (let i = 0; i < n; i++) mask[i] = px[i * 4 + 3] > 0.5 ? 1 : 0;
  } else {
    // Whatever reaches the edge of the picture is background; what sits in the middle and looks different is the subject.
    const rim = Math.max(2, Math.round(Math.min(w, h) * 0.05));
    const edge = (i: number) => { const x = i % w, y = (i / w) | 0; return Math.min(x, y, w - 1 - x, h - 1 - y); };
    const middle = (i: number) => Math.hypot((i % w) / w - 0.5, ((i / w) | 0) / h - 0.5);
    let back = shades(px, (i) => edge(i) < rim, 8);
    const cost = (i: number, set: { c: RGB; share: number }[]) => {
      let least = 400;
      for (const s of set) least = Math.min(least, gap(px[i * 4], px[i * 4 + 1], px[i * 4 + 2], s.c) / 60 - Math.log(s.share + 0.01));
      return least;
    };
    const wall = barrier(px, w, h);
    // On a calm background even a faint step counts, like a white face plate on a gray wall.
    const near = wall.filter((_, i) => edge(i) < Math.min(w, h) * 0.12).sort(), cut = Math.min(split(wall), Math.max(7, near[Math.floor(near.length * 0.9)] * 1.3));
    let away = wall;
    for (let i = 0; i < n; i++) mask[i] = wall[i] > cut && middle(i) < 0.6 ? 1 : 0;
    for (let round = 0; round < 5; round++) {
      const front = shades(px, (i) => !!mask[i], 7);
      if (!front.length) break;
      back = shades(px, (i) => !mask[i], 9);
      // Neighbors that look alike belong together: average the evidence over similar pixels nearby.
      const say = Float32Array.from({ length: n }, (_, i) => Math.max(-8, Math.min(8, cost(i, back) - cost(i, front))) + Math.max(-4, Math.min(4, ((wall[i] - cut) / cut) * 6)) - (edge(i) < rim ? 3 : 0) + (0.3 - middle(i)) * 4);
      away = say;
      for (let pass = 0; pass < 6; pass++) {
        const next = new Float32Array(n);
        for (let i = 0; i < n; i++) {
          const x = i % w, y = (i / w) | 0;
          let sum = say[i], all = 1;
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            const u = x + dx, v = y + dy;
            if ((!dx && !dy) || u < 0 || v < 0 || u >= w || v >= h) continue;
            const j = v * w + u, like = Math.exp(-gap(px[i * 4], px[i * 4 + 1], px[i * 4 + 2], [px[j * 4], px[j * 4 + 1], px[j * 4 + 2]]) / 120) + 0.05;
            sum += like * away[j]; all += like;
          }
          next[i] = sum / all;
        }
        away = next;
      }
      mask = largest(Uint8Array.from(away, (v) => (v > 0 ? 1 : 0)), w, h);
    }
    let sure = 0;
    for (let i = 0; i < n; i++) sure += Math.min(1, Math.abs(away[i]) / 3);
    clear = sure / n;
  }
  mask = largest(mask, w, h);
  let x0 = w, x1 = -1, y0 = h, y1 = -1, count = 0, rimmed = 0;
  // A lone row of stray pixels must not stretch the box.
  const cols = new Float32Array(w), rows = new Float32Array(h);
  for (let i = 0; i < n; i++) if (mask[i]) { cols[i % w]++; rows[(i / w) | 0]++; count++; }
  cols.forEach((c, x) => { if (c > 1) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); } });
  rows.forEach((c, y) => { if (c > 1) { y0 = Math.min(y0, y); y1 = Math.max(y1, y); } });
  if (x1 < x0 || y1 < y0) { x0 = 0; y0 = 0; x1 = w - 1; y1 = h - 1; mask.fill(1); clear = 0; }
  for (let i = 0; i < n; i++) if (mask[i] && (i % w === 0 || i % w === w - 1 || i < w || i >= n - w)) rimmed++;
  const share = count / n;
  if (share < 0.02 || share > 0.92) clear *= 0.3;
  clear *= Math.max(0.2, 1 - (rimmed / (w + h)) * 1.5);
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1, side = Math.max(bw, bh), size = GRID;
  const small = new Uint8Array(size * size), lab = new Float32Array(size * size * 3);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = Math.floor(x0 + bw / 2 + ((x + 0.5) / size - 0.5) * side), v = Math.floor(y0 + bh / 2 + ((y + 0.5) / size - 0.5) * side);
      if (u < x0 || v < y0 || u > x1 || v > y1) continue;
      const i = v * w + u, o = y * size + x;
      small[o] = mask[i];
      for (let k = 0; k < 3; k++) lab[o * 3 + k] = px[i * 4 + k];
    }
  }
  return {
    size, mask: small, lab, clear,
    box: { x: crop.x + (x0 / w) * crop.w, y: crop.y + (y0 / h) * crop.h, w: (bw / w) * crop.w, h: (bh / h) * crop.h },
  };
}

/** Points on a piece's surface with the color each one has. */
export interface Dots { p: Float32Array; n: Float32Array; c: Uint8Array; count: number }

/** Spread points over the pieces, as densely on one as on another. */
export function dotted(meshes: TriMesh[], total = 40000): Dots[] {
  const area = meshes.map((m) => {
    let sum = 0;
    const p = m.positions, t = m.indices;
    for (let i = 0; i < t.length; i += 3) {
      const [a, b, c] = [t[i] * 3, t[i + 1] * 3, t[i + 2] * 3];
      const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2], vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
      sum += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
    }
    return sum;
  });
  const all = area.reduce((a, b) => a + b, 0) || 1;
  return meshes.map((m, i) => {
    const s = spread(m, Math.max(60, Math.round((area[i] / all) * total)));
    // Scatter the order, so that any first few points still cover the whole piece.
    const step = [7919, 7907, 7901].find((k) => s.count % k) ?? 1, p = new Float32Array(s.count * 3), n = new Float32Array(s.count * 3), c = new Uint8Array(s.count);
    for (let k = 0; k < s.count; k++) {
      const o = ((k * step) % s.count) * 3;
      for (let j = 0; j < 3; j++) { p[k * 3 + j] = s.p[o + j]; n[k * 3 + j] = s.n[o + j]; }
      c[k] = m.colors ? m.colors[s.t[o / 3]] : 0;
    }
    return { p, n, c, count: s.count };
  });
}

/** Directions spread evenly over a ball. */
function around(count: number): Vec[] {
  return Array.from({ length: count }, (_, i) => {
    const z = 1 - (2 * i + 1) / count, r = Math.sqrt(1 - z * z), a = i * 2.399963;
    return [r * Math.cos(a), r * Math.sin(a), z];
  });
}

const cross = (a: Vec, b: Vec): Vec => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: Vec): Vec => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

/** A camera looking against `toward`, turned by `roll` from upright. */
export function cameraAt(toward: Vec, roll = 0): Camera {
  const up: Vec = Math.abs(toward[2]) > 0.98 ? [0, 1, 0] : [0, 0, 1];
  const r = unit(cross(up, toward)), d = cross(r, toward), c = Math.cos(roll), s = Math.sin(roll);
  return {
    right: [r[0] * c + d[0] * s, r[1] * c + d[1] * s, r[2] * c + d[2] * s],
    down: [d[0] * c - r[0] * s, d[1] * c - r[1] * s, d[2] * c - r[2] * s],
    toward,
  };
}

function turned(c: Camera, axis: 'right' | 'down' | 'toward', by: number): Camera {
  const [p, q] = axis === 'right' ? (['down', 'toward'] as const) : axis === 'down' ? (['toward', 'right'] as const) : (['right', 'down'] as const);
  const co = Math.cos(by), si = Math.sin(by), out = { ...c };
  out[p] = [0, 1, 2].map((k) => c[p][k] * co + c[q][k] * si) as Vec;
  out[q] = [0, 1, 2].map((k) => c[q][k] * co - c[p][k] * si) as Vec;
  return out;
}

export class PictureJudge {
  readonly look: Look;
  /** Size of the subject, in spots. */
  readonly area: number;
  private dots: Dots[];
  private paint: RGB[];
  /** Which of the subject's own main colors each spot has. */
  private shade = new Uint8Array(GRID * GRID);
  private shades = 0;
  private depth = new Float32Array(GRID * GRID);
  private color = new Int16Array(GRID * GRID);
  /** Points that fell outside the picture. */
  private outside = 0;
  private solid = new Uint8Array(GRID * GRID);

  constructor(look: Look, dots: Dots[], palette: string[]) {
    this.look = look;
    this.area = Math.max(1, look.mask.reduce((a, b) => a + b, 0));
    this.dots = dots;
    this.paint = palette.map((h) => rgbToLab(hexToRgb(h)));
    const px = new Float32Array(GRID * GRID * 4);
    for (let i = 0; i < GRID * GRID; i++) for (let k = 0; k < 3; k++) px[i * 4 + k] = look.lab[i * 3 + k];
    const main = shades(px, (i) => !!look.mask[i], 6);
    this.shades = main.length;
    for (let i = 0; i < GRID * GRID; i++) {
      let bd = Infinity;
      main.forEach((m, k) => { const d = gap(px[i * 4], px[i * 4 + 1], px[i * 4 + 2], m.c); if (d < bd) { bd = d; this.shade[i] = k; } });
    }
  }

  /** Draw the arrangement as the camera sees it: which color shows at each spot, -1 for nothing. */
  draw(places: (Mat4 | null)[], cam: Camera, share = 1, pieces = false): Int16Array {
    const { depth, color, solid } = this, S = GRID;
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    const { right: r, down: d, toward: t } = cam;
    const views = this.dots.map((q, i) => {
      const m = places[i];
      if (!m) return null;
      const row = (v: Vec) => [v[0] * m[0] + v[1] * m[1] + v[2] * m[2], v[0] * m[4] + v[1] * m[5] + v[2] * m[6], v[0] * m[8] + v[1] * m[9] + v[2] * m[10], v[0] * m[12] + v[1] * m[13] + v[2] * m[14]];
      const X = row(r), Y = row(d), Z = row(t), n = Math.max(40, Math.round(q.count * share)), count = Math.min(n, q.count);
      const out = new Float32Array(count * 3);
      for (let k = 0; k < count; k++) {
        const o = k * 3, a = q.p[o], b = q.p[o + 1], c = q.p[o + 2];
        const u = X[0] * a + X[1] * b + X[2] * c + X[3], v = Y[0] * a + Y[1] * b + Y[2] * c + Y[3];
        out[o] = u; out[o + 1] = v;
        const w = Z[0] * a + Z[1] * b + Z[2] * c + Z[3];
        out[o + 2] = Z[0] * q.n[o] + Z[1] * q.n[o + 1] + Z[2] * q.n[o + 2] > 0 ? w : -Infinity;
        if (w < z0) z0 = w; if (w > z1) z1 = w;
        if (u < x0) x0 = u; if (u > x1) x1 = u; if (v < y0) y0 = v; if (v > y1) y1 = v;
      }
      return out;
    });
    if (cam.close) {
      const mx = (x0 + x1) / 2, my = (y0 + y1) / 2, mz = (z0 + z1) / 2, k = cam.close / Math.max(x1 - x0, y1 - y0, 1e-6);
      x0 = y0 = Infinity; x1 = y1 = -Infinity;
      for (const q of views) if (q) for (let o = 0; o < q.length; o += 3) {
        if (q[o + 2] === -Infinity) continue;
        const f = 1 / Math.max(0.3, 1 - (q[o + 2] - mz) * k), u = (q[o] - mx) * f, v = (q[o + 1] - my) * f;
        q[o] = u; q[o + 1] = v;
        if (u < x0) x0 = u; if (u > x1) x1 = u; if (v < y0) y0 = v; if (v > y1) y1 = v;
      }
    }
    const scale = (S / Math.max(x1 - x0, y1 - y0, 1e-6)) * (cam.zoom ?? 1), ox = S / 2 + (cam.dx ?? 0) * S - ((x0 + x1) / 2) * scale, oy = S / 2 + (cam.dy ?? 0) * S - ((y0 + y1) / 2) * scale;
    depth.fill(-Infinity);
    this.outside = 0;
    color.fill(-1);
    views.forEach((q, i) => {
      if (!q) return;
      const c = this.dots[i].c;
      for (let o = 0; o < q.length; o += 3) {
        if (q[o + 2] === -Infinity) continue;
        const x = Math.floor(q[o] * scale + ox), y = Math.floor(q[o + 1] * scale + oy), at = y * S + x;
        if (x < 0 || y < 0 || x >= S || y >= S) { if (x < -1 || y < -1 || x > S || y > S) this.outside++; continue; }
        if (q[o + 2] > depth[at]) { depth[at] = q[o + 2]; color[at] = pieces ? i : c[o / 3]; }
      }
    });
    // Close the pinholes between points.
    for (let i = 0; i < color.length; i++) solid[i] = color[i] >= 0 ? 1 : 0;
    const out = color.slice();
    for (let y = 1; y < S - 1; y++) for (let x = 1; x < S - 1; x++) {
      const i = y * S + x;
      if (solid[i]) continue;
      let n = 0, near = -1;
      for (const j of [i - 1, i + 1, i - S, i + S, i - S - 1, i - S + 1, i + S - 1, i + S + 1]) if (solid[j]) { n++; if (near < 0) near = color[j]; }
      if (n >= 4) out[i] = near;
    }
    return out;
  }

  judge(places: (Mat4 | null)[], cam: Camera, share = 1): PictureMatch {
    const seen = this.draw(places, cam, share), { mask, lab } = this.look, S = this.look.size;
    let shared = 0, any = 0;
    // Per filament: how much of it shows, and which color the picture has there.
    const sums = this.paint.map(() => [0, 0, 0, 0]);
    for (let i = 0; i < mask.length; i++) {
      const s = seen[i] >= 0;
      if (s && mask[i]) {
        shared++;
        const t = sums[seen[i]];
        if (t) { t[0]++; for (let k = 0; k < 3; k++) t[k + 1] += lab[i * 3 + k]; }
      }
      if (s || mask[i]) any++;
    }
    any += this.outside / (4 * Math.max(0.2, share) * 40000 / (S * S * 4));
    const outline = any ? shared / any : 0;
    // Models mostly stand upright in pictures.
    const lean = 0.03 * (1 + Math.min(0, -cam.down[2] - 0.9));
    if (this.paint.length < 2) return { score: outline + lean - 0.03, outline, colors: 0, camera: cam };
    // A print or its photo may be in other shades than the file, so meet the picture halfway.
    const tone = sums.map((t, k) => (t[0] ? this.paint[k].map((v, j) => v * 0.6 + (t[j + 1] / t[0]) * 0.4) : this.paint[k]) as RGB);
    const good = this.paint.map(() => 0), part = Array.from({ length: this.shades }, () => [0, 0]);
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i] || seen[i] < 0 || !tone[seen[i]]) continue;
      const c = tone[seen[i]], d = ((lab[i * 3] - c[0]) * 0.45) ** 2 + (lab[i * 3 + 1] - c[1]) ** 2 + (lab[i * 3 + 2] - c[2]) ** 2;
      const like = Math.exp(-d / 1100), p = part[this.shade[i]];
      good[seen[i]] += like;
      p[0] += like; p[1]++;
    }
    // Small areas such as eyes and beaks say more about direction than their size suggests.
    let sum = 0, weight = 0;
    sums.forEach((t, k) => { if (t[0]) { const w = Math.sqrt(t[0]); sum += (w * good[k]) / t[0]; weight += w; } });
    // And the other way around: a badge in the picture that the model does not show counts against it.
    let sum2 = 0, weight2 = 0;
    for (const [g, n] of part) if (n) { const w = Math.sqrt(n); sum2 += (w * g) / n; weight2 += w; }
    const colors = weight ? (sum / weight + sum2 / weight2) / 2 : 0;
    return { score: 0.55 * outline + 0.45 * colors + lean - 0.03, outline, colors, camera: cam };
  }

  /** Which of two arrangements the picture speaks for, looking only at the spots where they differ: above 0 for the second. */
  versus(one: (Mat4 | null)[], two: (Mat4 | null)[], cam: Camera): { gain: number; spots: number } {
    const a = this.draw(one, cam), b = this.draw(two, cam), { mask, lab } = this.look;
    const sums = this.paint.map(() => [0, 0, 0, 0]);
    for (const seen of [a, b]) for (let i = 0; i < mask.length; i++) {
      const t = seen[i] >= 0 && mask[i] ? sums[seen[i]] : null;
      if (t) { t[0]++; for (let k = 0; k < 3; k++) t[k + 1] += lab[i * 3 + k]; }
    }
    const tone = this.paint.map((c, k) => c.map((v, j) => (sums[k][0] ? v * 0.6 + (sums[k][j + 1] / sums[k][0]) * 0.4 : v)) as RGB);
    const right = (seen: number, i: number) => {
      if (seen < 0 || !mask[i]) return seen < 0 === !mask[i] ? 1 : 0;
      const c = tone[seen];
      return c ? 0.3 + 0.7 * Math.exp(-(((lab[i * 3] - c[0]) * 0.45) ** 2 + (lab[i * 3 + 1] - c[1]) ** 2 + (lab[i * 3 + 2] - c[2]) ** 2) / 1100) : 1;
    };
    let gain = 0, spots = 0;
    for (let i = 0; i < mask.length; i++) if (a[i] !== b[i]) { spots++; gain += right(b[i], i) - right(a[i], i); }
    return { gain: spots ? gain / spots : 0, spots };
  }

  /** Turn the camera a little at a time for as long as the picture agrees better. */
  refine(places: (Mat4 | null)[], from: PictureMatch, share = 1, steps = [0.16, 0.07, 0.03], times = 3): PictureMatch {
    let best = this.judge(places, from.camera, share);
    for (const step of steps) {
      for (let again = 0; again < times; again++) {
        const was = best.score;
        for (const axis of ['right', 'down', 'toward'] as const) for (const by of [step, -step]) {
          const m = this.judge(places, turned(best.camera, axis, by), share);
          if (m.score > best.score) best = m;
        }
        const move = step / 4;
        for (const [zoom, dx, dy] of [[1 + move, 0, 0], [1 - move, 0, 0], [1, move, 0], [1, -move, 0], [1, 0, move], [1, 0, -move]]) {
          const c = best.camera, m = this.judge(places, { ...c, zoom: (c.zoom ?? 1) * zoom, dx: (c.dx ?? 0) + dx, dy: (c.dy ?? 0) + dy }, share);
          if (m.score > best.score) best = m;
        }
        for (const by of [step * 1.5, -step * 1.5]) {
          const c = best.camera, m = this.judge(places, { ...c, close: Math.max(0, Math.min(0.7, (c.close ?? 0) + by)) }, share);
          if (m.score > best.score) best = m;
        }
        if (best.score - was < 1e-3) break;
      }
    }
    return best;
  }

  /** A quick look from the usual sides, to tell which arrangements deserve a closer one. */
  glance(places: (Mat4 | null)[]): number {
    const total = this.dots.reduce((s, d, i) => s + (places[i] ? d.count : 0), 0), share = Math.min(1, 7000 / Math.max(1, total));
    const all = around(220).filter((v) => Math.abs(v[2]) < 0.6).map((v) => this.judge(places, cameraAt(v), share)).sort((a, b) => b.score - a.score);
    return Math.max(...all.slice(0, 3).map((m) => this.refine(places, m, share, [0.12], 2).score));
  }

  /** Look from everywhere and keep the best few different views. */
  search(places: (Mat4 | null)[], keep = 5, seeds = 16): PictureMatch[] {
    const total = this.dots.reduce((s, d, i) => s + (places[i] ? d.count : 0), 0), share = Math.min(1, 7000 / Math.max(1, total));
    const picked: PictureMatch[] = [];
    const pick = (list: PictureMatch[], most: number) => {
      let left = most;
      for (const m of list.sort((a, b) => b.score - a.score)) {
        if (!left) return;
        if (picked.every((p) => alike(p.camera, m.camera) < 0.86)) { picked.push(m); left--; }
      }
    };
    const look = (v: Vec, roll: number) => this.judge(places, cameraAt(v, roll), share);
    // Closely where pictures are usually taken from, more loosely everywhere else.
    pick(around(300).filter((v) => Math.abs(v[2]) < 0.85).flatMap((v) => [-0.25, 0, 0.25].map((roll) => look(v, roll))), Math.ceil(seeds * 0.7));
    pick(around(110).flatMap((v) => Array.from({ length: 9 }, (_, k) => look(v, ((k + 1) / 10) * 2 * Math.PI))), Math.floor(seeds * 0.3));
    const close = picked.map((m) => this.refine(places, m, share, [0.16, 0.08], 2)).sort((a, b) => b.score - a.score).slice(0, keep);
    return close.map((m) => this.refine(places, this.judge(places, m.camera), 1, [0.08, 0.04, 0.02])).sort((a, b) => b.score - a.score);
  }

  /** Forget parts of the subject far away from where the model turned out to be: they belong to something else. */
  tidy(places: (Mat4 | null)[], views: PictureMatch[]): PictureMatch[] {
    if (views[0].score < 0.5) return views;
    const seen = this.draw(places, views[0].camera), { mask } = this.look, S = this.look.size, far = Math.round(S * 0.11);
    const near = new Uint8Array(S * S);
    for (let i = 0; i < seen.length; i++) if (seen[i] >= 0) {
      const x = i % S, y = (i / S) | 0;
      for (let v = Math.max(0, y - far); v <= Math.min(S - 1, y + far); v++) near.fill(1, v * S + Math.max(0, x - far), v * S + Math.min(S - 1, x + far) + 1);
    }
    for (let i = 0; i < mask.length; i++) if (!near[i]) mask[i] = 0;
    return views.map((v) => this.refine(places, v)).sort((a, b) => b.score - a.score);
  }
}

/** 1 when two cameras see the same, less the further they are turned apart. */
const alike = (a: Camera, b: Camera) => Math.min(...(['right', 'down', 'toward'] as const).map((k) => a[k][0] * b[k][0] + a[k][1] * b[k][1] + a[k][2] * b[k][2]));
