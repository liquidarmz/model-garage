import type { TriMesh, Vec3 } from './mesh';

/** Fills 2D outlines (outer rings counter-clockwise, holes clockwise); returns corners into the flattened points. */
export type Triangulate = (rings: [number, number][][]) => ArrayLike<number>[];

/**
 * Fix the two defects that stop a mesh becoming a solid:
 * - edges shared by more than two faces (the faces on them are removed), and
 * - holes. Flat openings (such as a cut face that was never closed) are capped
 *   flat, including ring shapes; others get a fan around their center.
 * New faces take the color of the surface around the hole.
 * Returns null when nothing needed fixing.
 */
export function patchMesh(m: TriMesh, triangulate?: Triangulate): { mesh: TriMesh; removed: number; filled: number; widest: number } | null {
  const nv = m.positions.length / 3;
  const nt = m.indices.length / 3;
  const ekey = (a: number, b: number) => (a < b ? a * nv + b : b * nv + a);
  const count = new Map<number, number>();
  const idx = m.indices;
  for (let t = 0; t < nt; t++) {
    for (let k = 0; k < 3; k++) {
      const key = ekey(idx[t * 3 + k], idx[t * 3 + ((k + 1) % 3)]);
      count.set(key, (count.get(key) ?? 0) + 1);
    }
  }
  let bad = 0, open = 0;
  for (const c of count.values()) { if (c > 2) bad++; else if (c === 1) open++; }
  if (!bad && !open) return null;

  // Drop faces on over-shared edges.
  const keep: number[] = [];
  const colors: number[] = [];
  let removed = 0;
  for (let t = 0; t < nt; t++) {
    let ok = true;
    for (let k = 0; k < 3 && ok; k++) if ((count.get(ekey(idx[t * 3 + k], idx[t * 3 + ((k + 1) % 3)])) ?? 0) > 2) ok = false;
    if (ok) { keep.push(idx[t * 3], idx[t * 3 + 1], idx[t * 3 + 2]); colors.push(m.colors?.[t] ?? 0); }
    else removed++;
  }

  // Boundary half-edges: directed edges with no opposite twin.
  const half = new Set<number>();
  const dkey = (a: number, b: number) => a * nv + b;
  for (let i = 0; i < keep.length; i += 3) for (let k = 0; k < 3; k++) half.add(dkey(keep[i + k], keep[i + ((k + 1) % 3)]));
  const next = new Map<number, number[]>(); // a -> [b] for boundary edges a->b
  const rimColor = new Map<number, number>();
  for (let i = 0; i < keep.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const a = keep[i + k], b = keep[i + ((k + 1) % 3)];
      if (!half.has(dkey(b, a))) {
        const list = next.get(a);
        if (list) list.push(b); else next.set(a, [b]);
        rimColor.set(a, colors[i / 3]);
      }
    }
  }
  const pos = Array.from(m.positions);
  const loops: number[][] = [];
  for (const start of [...next.keys()]) {
    while ((next.get(start)?.length ?? 0) > 0) {
      const loop = [start];
      let cur = next.get(start)!.pop()!;
      let guard = 0;
      while (cur !== start && guard++ < 1_000_000) {
        loop.push(cur);
        const nb = next.get(cur);
        if (!nb || !nb.length) break;
        cur = nb.pop()!;
      }
      if (cur === start && loop.length >= 3) loops.push(loop.reverse()); // caps run opposite to the boundary
    }
  }
  const add = (a: number, b: number, c: number) => { keep.push(a, b, c); colors.push(rimColor.get(a) ?? rimColor.get(b) ?? 0); };
  const fan = (loop: number[]) => {
    let cx = 0, cy = 0, cz = 0;
    for (const v of loop) { cx += pos[v * 3]; cy += pos[v * 3 + 1]; cz += pos[v * 3 + 2]; }
    const c = pos.length / 3;
    pos.push(cx / loop.length, cy / loop.length, cz / loop.length);
    for (let i = 0; i < loop.length; i++) add(loop[i], loop[(i + 1) % loop.length], c);
  };
  // Openings on the same flat plane are capped together, so a ring stays a ring.
  let widest = 0;
  const groups: { plane: LoopPlane; loops: number[][] }[] = [];
  for (const loop of loops) {
    if (loop.length === 3) { add(loop[0], loop[1], loop[2]); continue; }
    const plane = loopPlane(pos, loop);
    if (plane) widest = Math.max(widest, plane.size * 2);
    if (!triangulate || !plane || plane.offPlane > Math.max(0.02, plane.size * 0.15)) { fan(loop); continue; }
    const flat = plane.offPlane < 0.02 + plane.size * 1e-4;
    const group = flat && groups.find((g) => g.plane.offPlane < 0.05 && Math.abs(dot(g.plane.normal, plane.normal)) > 0.999
      && Math.abs(dot(g.plane.normal, plane.center) - dot(g.plane.normal, g.plane.center)) < 0.05);
    if (group) {
      group.loops.push(loop);
      if (plane.area > group.plane.area) group.plane = plane;
    } else groups.push({ plane, loops: [loop] });
  }
  for (const g of groups) if (!capFlat(pos, g.plane.normal, g.loops, triangulate!, add)) g.loops.forEach(fan);
  return {
    mesh: { positions: new Float32Array(pos), indices: new Uint32Array(keep), ...(m.colors && { colors: Uint8Array.from(colors) }) },
    removed, filled: loops.length, widest,
  };
}

interface LoopPlane { normal: Vec3; center: Vec3; area: number; size: number; offPlane: number }

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Best-fit plane of a closed loop, and how far the loop strays from it. */
function loopPlane(pos: number[], loop: number[]): LoopPlane | null {
  const c: Vec3 = [0, 0, 0], n: Vec3 = [0, 0, 0];
  for (const v of loop) for (let k = 0; k < 3; k++) c[k] += pos[v * 3 + k] / loop.length;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i] * 3, b = loop[(i + 1) % loop.length] * 3;
    const ax = pos[a] - c[0], ay = pos[a + 1] - c[1], az = pos[a + 2] - c[2];
    const bx = pos[b] - c[0], by = pos[b + 1] - c[1], bz = pos[b + 2] - c[2];
    n[0] += ay * bz - az * by; n[1] += az * bx - ax * bz; n[2] += ax * by - ay * bx;
  }
  const len = Math.hypot(...n);
  if (len < 1e-9) return null;
  const normal: Vec3 = [n[0] / len, n[1] / len, n[2] / len];
  let size = 0, offPlane = 0;
  for (const v of loop) {
    const d: Vec3 = [pos[v * 3] - c[0], pos[v * 3 + 1] - c[1], pos[v * 3 + 2] - c[2]];
    size = Math.max(size, Math.hypot(...d));
    offPlane = Math.max(offPlane, Math.abs(dot(d, normal)));
  }
  return { normal, center: c, area: len / 2, size, offPlane };
}

function capFlat(pos: number[], n: Vec3, loops: number[][], triangulate: Triangulate, add: (a: number, b: number, c: number) => void): boolean {
  const h: Vec3 = Math.abs(n[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  let u: Vec3 = [h[1] * n[2] - h[2] * n[1], h[2] * n[0] - h[0] * n[2], h[0] * n[1] - h[1] * n[0]];
  const l = Math.hypot(...u);
  u = [u[0] / l, u[1] / l, u[2] / l];
  const v: Vec3 = [n[1] * u[2] - n[2] * u[1], n[2] * u[0] - n[0] * u[2], n[0] * u[1] - n[1] * u[0]];
  const flat = loops.flat();
  const rings = loops.map((loop) => loop.map((i): [number, number] => {
    const p: Vec3 = [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]];
    return [dot(p, u), dot(p, v)];
  }));
  let tris: ArrayLike<number>[];
  try { tris = triangulate(rings); } catch { return false; }
  // Every rim edge must be used exactly once, or the cap would leave a leak.
  const used = new Set<string>();
  for (const t of tris) for (let k = 0; k < 3; k++) used.add(`${t[k]},${t[(k + 1) % 3]}`);
  let base = 0;
  for (const loop of loops) {
    for (let i = 0; i < loop.length; i++) if (!used.has(`${base + i},${base + ((i + 1) % loop.length)}`)) return false;
    base += loop.length;
  }
  for (const t of tris) add(flat[t[0]], flat[t[1]], flat[t[2]]);
  return true;
}
