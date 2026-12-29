import type { Manifold, ManifoldToplevel } from 'manifold-3d';
import { fromSolid, solidFromMesh } from './geometry';
import { FILLER } from './seam';
import { type TriMesh, type Vec3, computeBounds } from './mesh';

/** Slits up to this wide count as closed when looking for hidden pockets, mm. Narrow first: a shallow pocket vanishes at the wide setting. */
const SLITS = [1.6, 3.6];

/**
 * Solids that fill hollow pockets left where a plug sits in a roomy socket. Such a pocket is open to
 * the outside only through a thin slit, so nothing sees it, but it would print as a weak hollow joint.
 * Only pockets inside one of the `zones` (around the joints) are filled.
 */
export function fillPockets(wasm: ManifoldToplevel, mesh: TriMesh, zones: { min: Vec3; max: Vec3 }[]): Manifold[] {
  const all = computeBounds(mesh.positions), out: Manifold[] = [];
  for (const zone of merged(zones)) {
    const min = zone.min.map((v, k) => Math.max(v, all.min[k]) - 4) as Vec3, max = zone.max.map((v, k) => Math.min(v, all.max[k]) + 4) as Vec3;
    const size = max.map((v, k) => v - min[k]);
    if (size.some((v) => v <= 0)) continue;
    const cell = Math.max(0.5, Math.cbrt((size[0] * size[1] * size[2]) / 5e6));
    if (cell > SLITS[SLITS.length - 1] / 2) continue;
    const n = size.map((v) => Math.ceil(v / cell) + 1) as Vec3, [nx, ny, nz] = n, total = nx * ny * nz;
    // Which cells are inside the solid: count surface crossings along each vertical line.
    const wall = crossings(mesh, min, cell, n);
    const filled = new Uint8Array(total);
    let count = 0;
    for (const slit of SLITS) {
      const near = Math.round(slit / 2 / cell);
      if (near) count += enclosed(wall, n, near, filled);
    }
    if (count * cell ** 3 < 2) continue;
    const at = (x: number, y: number, z: number) => (x < 0 || y < 0 || z < 0 || x >= nx || y >= ny || z >= nz ? 0 : filled[(z * ny + y) * nx + x]);
    const value = (p: readonly [number, number, number]) => {
      const [x, y, z] = p.map((v, k) => (v - min[k]) / cell), i = Math.floor(x), j = Math.floor(y), k = Math.floor(z), u = x - i, v = y - j, w = z - k;
      const row = (b: number, c: number) => at(i, b, c) * (1 - u) + at(i + 1, b, c) * u;
      return (row(j, k) * (1 - v) + row(j + 1, k) * v) * (1 - w) + (row(j, k + 1) * (1 - v) + row(j + 1, k + 1) * v) * w - 0.5;
    };
    const plug = wasm.Manifold.levelSet(value as never, { min, max } as never, cell * 1.6);
    if (plug.isEmpty()) { plug.delete(); continue; }
    const shape = fromSolid(plug);
    out.push(solidFromMesh(wasm, { ...shape, colors: new Uint8Array(shape.indices.length / 3).fill(FILLER) }));
    plug.delete();
  }
  return out;
}

/** Mark the space that cannot be reached from the edge of the grid once slits are shut. Returns how many cells were found. */
function enclosed(wall: Uint8Array, n: Vec3, near: number, into: Uint8Array): number {
  const [nx, ny, nz] = n, total = wall.length, grown = grow(wall, n, near), open = new Uint8Array(total), stack: number[] = [];
  const seed = (i: number) => { if (!grown[i] && !open[i]) { open[i] = 1; stack.push(i); } };
  for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) if (!x || !y || !z || x === nx - 1 || y === ny - 1 || z === nz - 1) seed((z * ny + y) * nx + x);
  while (stack.length) {
    const i = stack.pop()!, x = i % nx, y = Math.floor(i / nx) % ny, z = Math.floor(i / (nx * ny));
    if (x) seed(i - 1);
    if (x < nx - 1) seed(i + 1);
    if (y) seed(i - nx);
    if (y < ny - 1) seed(i + nx);
    if (z) seed(i - nx * ny);
    if (z < nz - 1) seed(i + nx * ny);
  }
  const hidden = new Uint8Array(total);
  let count = 0;
  for (let i = 0; i < total; i++) if (!grown[i] && !open[i]) { hidden[i] = 1; count++; }
  if (!count) return 0;
  // Grow back to the walls and a little into them, so the filling fuses, but never out into the open.
  const full = grow(hidden, n, near + 1), outside = grow(open, n, near);
  for (let i = 0; i < total; i++) if (full[i] && !outside[i]) into[i] = 1;
  return count;
}

/** Overlapping zones become one, so a pocket is never cut in half by a zone's edge. */
function merged(zones: { min: Vec3; max: Vec3 }[]): { min: Vec3; max: Vec3 }[] {
  const list = zones.map((z) => ({ min: [...z.min] as Vec3, max: [...z.max] as Vec3 }));
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    if (![0, 1, 2].every((k) => list[i].min[k] <= list[j].max[k] && list[j].min[k] <= list[i].max[k])) continue;
    for (let k = 0; k < 3; k++) { list[i].min[k] = Math.min(list[i].min[k], list[j].min[k]); list[i].max[k] = Math.max(list[i].max[k], list[j].max[k]); }
    list.splice(j, 1);
    j = i;
  }
  return list;
}

/** 1 for every grid point inside the mesh. */
function crossings(m: TriMesh, min: Vec3, cell: number, [nx, ny, nz]: Vec3): Uint8Array {
  const hits = new Map<number, number[]>(), p = m.positions, q = m.indices;
  // Lines sit a hair off the grid so they never run along an edge.
  const ox = min[0] + cell * 0.0137, oy = min[1] + cell * 0.0091;
  for (let t = 0; t < q.length; t += 3) {
    const a = q[t] * 3, b = q[t + 1] * 3, c = q[t + 2] * 3;
    const x0 = Math.max(0, Math.ceil((Math.min(p[a], p[b], p[c]) - ox) / cell)), x1 = Math.min(nx - 1, Math.floor((Math.max(p[a], p[b], p[c]) - ox) / cell));
    if (x0 > x1) continue;
    const y0 = Math.max(0, Math.ceil((Math.min(p[a + 1], p[b + 1], p[c + 1]) - oy) / cell)), y1 = Math.min(ny - 1, Math.floor((Math.max(p[a + 1], p[b + 1], p[c + 1]) - oy) / cell));
    const area = (p[b] - p[a]) * (p[c + 1] - p[a + 1]) - (p[b + 1] - p[a + 1]) * (p[c] - p[a]);
    if (!area) continue;
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const X = ox + x * cell, Y = oy + y * cell;
      const u = ((p[b] - X) * (p[c + 1] - Y) - (p[b + 1] - Y) * (p[c] - X)) / area, v = ((p[c] - X) * (p[a + 1] - Y) - (p[c + 1] - Y) * (p[a] - X)) / area, w = 1 - u - v;
      if (u < 0 || v < 0 || w < 0) continue;
      const k = y * nx + x, l = hits.get(k), z = u * p[a + 2] + v * p[b + 2] + w * p[c + 2];
      if (l) l.push(z); else hits.set(k, [z]);
    }
  }
  const inside = new Uint8Array(nx * ny * nz);
  for (const [k, l] of hits) {
    l.sort((x, y) => x - y);
    for (let i = 0; i + 1 < l.length; i += 2) {
      const from = Math.max(0, Math.ceil((l[i] - min[2]) / cell)), to = Math.min(nz - 1, Math.floor((l[i + 1] - min[2]) / cell));
      for (let z = from; z <= to; z++) inside[z * nx * ny + k] = 1;
    }
  }
  return inside;
}

/** Grow a set of cells by `steps` in a roughly round shape. */
function grow(from: Uint8Array, [nx, ny, nz]: Vec3, steps: number): Uint8Array {
  let now = from;
  for (let s = 0; s < steps; s++) {
    const next = now.slice(), wide = s % 2 === 1;
    for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
      const i = (z * ny + y) * nx + x;
      if (!now[i]) continue;
      for (let c = Math.max(0, z - 1); c <= Math.min(nz - 1, z + 1); c++) for (let b = Math.max(0, y - 1); b <= Math.min(ny - 1, y + 1); b++) {
        const off = Math.abs(c - z) + Math.abs(b - y);
        if (off > 1 && !wide) continue;
        const o = (c * ny + b) * nx;
        next[o + x] = 1;
        if (off && !wide) continue;
        if (x) next[o + x - 1] = 1;
        if (x < nx - 1) next[o + x + 1] = 1;
      }
    }
    now = next;
  }
  return now;
}
