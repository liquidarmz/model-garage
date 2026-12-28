import type { TriMesh, Vec3 } from './mesh';

/** 3x3 rotation, row by row. */
export type Rot = [number, number, number, number, number, number, number, number, number];
export const UPRIGHT: Rot = [1, 0, 0, 0, 1, 0, 0, 0, 1];

export function mulRot(a: Rot, b: Rot): Rot {
  const o = new Array(9).fill(0) as Rot;
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) for (let k = 0; k < 3; k++) o[r * 3 + c] += a[r * 3 + k] * b[k * 3 + c];
  return o;
}

export function spin(degrees: number): Rot {
  const a = (degrees * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  return [c, -s, 0, s, c, 0, 0, 0, 1];
}

/** Rotation that turns direction `down` to point at the plate. */
export function rotDown(down: Vec3): Rot {
  const l = Math.hypot(...down) || 1;
  const [x, y, z] = [down[0] / l, down[1] / l, down[2] / l];
  // Rotate `down` onto (0,0,-1).
  const c = -z;
  if (c > 1 - 1e-9) return UPRIGHT;
  if (c < -1 + 1e-9) return [1, 0, 0, 0, -1, 0, 0, 0, -1];
  const ax = -y, ay = x; // axis = down x (0,0,-1)
  const k = 1 / (1 + c);
  return [c + ax * ax * k, ax * ay * k, ay, ax * ay * k, c + ay * ay * k, -ax, -ay, ax, c];
}

export function turnPositions(p: ArrayLike<number>, r: Rot): { p: Float32Array; min: Vec3; max: Vec3 } {
  const out = new Float32Array(p.length);
  const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 3) {
    const x = p[i], y = p[i + 1], z = p[i + 2];
    for (let k = 0; k < 3; k++) {
      const v = r[k * 3] * x + r[k * 3 + 1] * y + r[k * 3 + 2] * z;
      out[i + k] = v;
      if (v < min[k]) min[k] = v;
      if (v > max[k]) max[k] = v;
    }
  }
  return { p: out, min, max };
}

/** What a slicer would see in each layer of one object. */
export interface LayerStats {
  h: number;
  count: number;
  /** Outline length per layer, mm. */
  wall: Float32Array;
  /** Cross-section per layer, mm². */
  area: Float32Array;
  /** Faces looking up and down that start in each layer, mm² (before counting the layers a shell is thick). */
  top: Float32Array;
  bottom: Float32Array;
  /** Filaments used in each layer, one bit per slot. */
  colors: Uint32Array;
  /** Outline length per filament, mm² of wall surface. */
  colorArea: Float32Array;
}

/** Shell thickness a painted top or bottom face colors, mm. */
const SKIN_DEPTH = 0.8;

/** Slice a mesh (already turned, base at z = `z0`) without building outlines: only lengths, areas and colors per layer. */
export function layerStats(p: Float32Array, m: TriMesh, z0: number, z1: number, h: number, plainSlot = 0): LayerStats {
  const count = Math.max(1, Math.ceil((z1 - z0) / h - 0.01));
  const s: LayerStats = { h, count, wall: new Float32Array(count), area: new Float32Array(count), top: new Float32Array(count), bottom: new Float32Array(count), colors: new Uint32Array(count), colorArea: new Float32Array(32) };
  const idx = m.indices, col = m.colors;
  // Outline length per layer and color, so specks a slicer would drop don't count as a color change.
  const slots = col ? [...new Set(col)].filter((c) => c < 32) : [plainSlot];
  const row = new Int8Array(256).fill(0);
  slots.forEach((c, i) => { row[c] = i; });
  const per = new Float32Array(count * slots.length);
  const flat = new Float32Array(count * slots.length);
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
    const ax = p[a], ay = p[a + 1], az = p[a + 2] - z0, bx = p[b], by = p[b + 1], bz = p[b + 2] - z0, cx = p[c], cy = p[c + 1], cz = p[c + 2] - z0;
    const ux = bx - ax, uy = by - ay, uz = bz - az, vx = cx - ax, vy = cy - ay, vz = cz - az;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const nl = Math.hypot(nx, ny, nz);
    if (nl < 1e-12) continue;
    const lo = Math.min(az, bz, cz), hi = Math.max(az, bz, cz);
    const slot = col ? col[t / 3] : plainSlot, r = row[slot];
    if (slot < 32) s.colorArea[slot] += nl / 2;
    // Slopes flatter than about 30 degrees show as top or bottom skin.
    if (Math.abs(nz) > nl * 0.85) {
      const k = Math.min(count - 1, Math.max(0, Math.floor(((lo + hi) / 2) / h - (nz > 0 ? 0.5 : -0.5) + 1e-6)));
      (nz > 0 ? s.top : s.bottom)[k] += Math.abs(nz) / 2;
      const from = nz > 0 ? (lo + hi) / 2 - SKIN_DEPTH : (lo + hi) / 2, to = nz > 0 ? (lo + hi) / 2 : (lo + hi) / 2 + SKIN_DEPTH * 0.75;
      for (let j = Math.max(0, Math.floor(from / h + 0.5)); j < count && (j + 0.5) * h < to; j++) flat[j * slots.length + r] += Math.abs(nz) / 2;
    }
    let k = Math.max(0, Math.ceil(lo / h - 0.5));
    for (; k < count; k++) {
      const z = (k + 0.5) * h;
      if (z >= hi) break;
      if (z <= lo) continue;
      // The two points where this triangle crosses the layer.
      let n = 0, x0 = 0, y0 = 0, x1 = 0, y1 = 0;
      if (az < z !== bz < z) { const f = (z - az) / uz; x0 = ax + ux * f; y0 = ay + uy * f; n = 1; }
      if (bz < z !== cz < z) { const f = (z - bz) / (cz - bz), x = bx + (cx - bx) * f, y = by + (cy - by) * f; if (n) { x1 = x; y1 = y; n = 2; } else { x0 = x; y0 = y; n = 1; } }
      if (n < 2 && cz < z !== az < z) { const f = (z - az) / vz; x1 = ax + vx * f; y1 = ay + vy * f; n++; }
      if (n < 2) continue;
      const dx = x1 - x0, dy = y1 - y0;
      const l = Math.sqrt(dx * dx + dy * dy);
      s.wall[k] += l;
      per[k * slots.length + r] += l;
      const cr = (x0 * y1 - x1 * y0) / 2;
      s.area[k] += nx * dy - ny * dx > 0 ? cr : -cr;
    }
  }
  for (let k = 0; k < count; k++) {
    if (s.area[k] < 0) s.area[k] = 0;
    for (let i = 0; i < slots.length; i++) if (per[k * slots.length + i] > 1.2 || flat[k * slots.length + i] > 1.5) s.colors[k] |= 1 << slots[i];
  }
  return s;
}

export interface SupportStats {
  /** Area that hangs in the air and needs support, mm². */
  overhang: number;
  /** Space under it down to the plate or the model, mm³. */
  volume: number;
  /** Height the support has to climb, averaged over the overhang, mm. */
  height: number;
  /** Side surface of the space supports fill, mm². */
  sides: number;
  /** How much of the print's height has supports beside it, mm. */
  tall: number;
  /** Area touching the plate, mm². */
  contact: number;
  /** Footprint seen from above, as cells (for packing). */
  cell: number;
  nx: number;
  ny: number;
  shadow: Uint8Array;
}

/**
 * Coarse solid grid of a turned mesh, used to find what hangs in the air.
 * One layer of cells may lean out by one cell, which is a 30 degree slope,
 * the slicer's default support angle.
 */
export function supportStats(p: Float32Array, idx: Uint32Array, min: Vec3, max: Vec3, cells = 96, wantCell?: number, blocked: { min: Vec3; max: Vec3 }[] = []): SupportStats {
  const span = Math.max(max[0] - min[0], max[1] - min[1], 1);
  const cell = wantCell ?? Math.max(0.6, span / cells);
  const up = cell / 1.732;
  const nx = Math.ceil((max[0] - min[0]) / cell) + 2, ny = Math.ceil((max[1] - min[1]) / cell) + 2, nz = Math.ceil((max[2] - min[2]) / up) + 1;
  const ox = min[0] - cell, oy = min[1] - cell, oz = min[2];
  const flat = nx * ny;
  const change = new Int8Array(flat * (nz + 1));
  /** Cells whose underside is flatter than about 30 degrees. */
  const low = new Uint8Array(flat * (nz + 1));
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
    const ax = (p[a] - ox) / cell, ay = (p[a + 1] - oy) / cell, bx = (p[b] - ox) / cell, by = (p[b + 1] - oy) / cell, cx = (p[c] - ox) / cell, cy = (p[c + 1] - oy) / cell;
    const det = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
    if (Math.abs(det) < 1e-12) continue;
    const i0 = Math.max(0, Math.ceil(Math.min(ax, bx, cx) - 0.5)), i1 = Math.min(nx - 1, Math.floor(Math.max(ax, bx, cx) - 0.5));
    if (i0 > i1) continue;
    const sx = (p[b + 1] - p[a + 1]) * (p[c + 2] - p[a + 2]) - (p[b + 2] - p[a + 2]) * (p[c + 1] - p[a + 1]);
    const sy = (p[b + 2] - p[a + 2]) * (p[c] - p[a]) - (p[b] - p[a]) * (p[c + 2] - p[a + 2]);
    const under = det < 0 && det * cell * cell < -0.86 * Math.hypot(sx, sy, det * cell * cell);
    const j0 = Math.max(0, Math.ceil(Math.min(ay, by, cy) - 0.5)), j1 = Math.min(ny - 1, Math.floor(Math.max(ay, by, cy) - 0.5));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      // A tiny nudge keeps cell centers off shared edges.
      const x = i + 0.5 + 1.7e-5, y = j + 0.5 + 0.9e-5;
      const u = ((x - ax) * (cy - ay) - (cx - ax) * (y - ay)) / det, v = ((bx - ax) * (y - ay) - (x - ax) * (by - ay)) / det;
      if (u < 0 || v < 0 || u + v > 1) continue;
      const z = p[a + 2] + (p[b + 2] - p[a + 2]) * u + (p[c + 2] - p[a + 2]) * v;
      const k = Math.min(nz, Math.max(0, Math.round((z - oz) / up)));
      change[k * flat + j * nx + i] += det < 0 ? 1 : -1; // facing down = entering the solid
      if (under) low[k * flat + j * nx + i] = 1;
    }
  }
  const solid = new Uint8Array(flat * nz), fill = new Int16Array(flat), shadow = new Uint8Array(flat);
  let contact = 0;
  for (let k = 0; k < nz; k++) for (let i = 0; i < flat; i++) {
    fill[i] += change[k * flat + i];
    if (fill[i] > 0) { solid[k * flat + i] = 1; shadow[i] = 1; if (!k) contact++; }
  }
  let overhang = 0, volume = 0, climb = 0;
  const held = new Uint8Array(flat * nz);
  for (let k = 1; k < nz; k++) {
    const o = k * flat, u = o - flat;
    for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) {
      const c = j * nx + i;
      if (!solid[o + c] || solid[u + c]) continue;
      const beside = solid[u + c - 1] || solid[u + c + 1] || solid[u + c - nx] || solid[u + c + nx]
        || (k & 1 && (solid[u + c - nx - 1] || solid[u + c - nx + 1] || solid[u + c + nx - 1] || solid[u + c + nx + 1]));
      if (beside) {
        // Next to a wall: a ledge one cell wide holds itself, the middle of a wide flat underside does not.
        if (!low[o + c]) continue;
        let n = 0;
        for (const d of [1, -1, nx, -nx]) if (low[o + c + d] || low[u + c + d] || low[o + flat + c + d]) n++;
        if (n < 3) continue;
      }
      if (blocked.length) {
        const x = ox + (i + 0.5) * cell, y = oy + (j + 0.5) * cell, z = oz + k * up;
        if (blocked.some((b) => x > b.min[0] && x < b.max[0] && y > b.min[1] && y < b.max[1] && z > b.min[2] - up && z < b.max[2] + up)) continue;
      }
      overhang++;
      let d = k - 1;
      for (; d >= 0 && !solid[d * flat + c]; d--) if (!held[d * flat + c]) { held[d * flat + c] = 1; volume++; }
      climb += k - 1 - d;
    }
  }
  let rim = 0, tall = 0;
  for (let k = 0; k < nz; k++) {
    let any = false;
    for (let c = nx, o = k * flat; c < flat - nx; c++) {
      if (!held[o + c]) continue;
      any = true;
      for (const d of [1, -1, nx, -nx]) if (!held[o + c + d]) rim++;
    }
    if (any) tall += up;
  }
  const sq = cell * cell;
  return { sides: rim * cell * up, tall, overhang: overhang * sq, volume: volume * sq * up, height: overhang ? (climb / overhang) * up : 0, contact: contact * sq, cell, nx, ny, shadow };
}
