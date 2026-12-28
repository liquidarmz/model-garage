import { patchMesh } from './repair';
import Module from 'manifold-3d';
import type { ManifoldToplevel, Manifold, CrossSection } from 'manifold-3d';
import { type TriMesh, type Vec3, weld, flipWinding, analyzeMesh, computeBounds, splitShells, translateMesh } from './mesh';
import { TriTree } from './bvh';

let wasmPromise: Promise<ManifoldToplevel> | null = null;
let locateFileOverride: (() => string) | undefined;

/** Browser builds set this to the bundled .wasm URL before first use. */
export function setWasmLocator(fn: () => string) {
  locateFileOverride = fn;
}

export function getKernel(): Promise<ManifoldToplevel> {
  if (!wasmPromise) {
    wasmPromise = (async () => {
      const wasm = await Module(locateFileOverride ? { locateFile: locateFileOverride } : undefined);
      wasm.setup();
      firstColorId = wasm.Manifold.reserveIDs(MAX_SLOTS);
      return wasm;
    })();
  }
  return wasmPromise;
}

export type { Manifold, CrossSection };

/** Filament slots a solid can carry (Bambu allows 16 per project; more is headroom). */
export const MAX_SLOTS = 64;
let firstColorId = 0;

/**
 * Build a solid whose surfaces remember their filament slot. The kernel keeps
 * an "original mesh" ID on every triangle through cuts, joins and moves, so
 * each slot gets its own ID. Throws or returns an invalid solid on bad input.
 */
export function solidFromMesh(wasm: ManifoldToplevel, m: TriMesh): Manifold {
  if (!m.colors) {
    const plain = new wasm.Mesh({ numProp: 3, vertProperties: m.positions, triVerts: m.indices });
    plain.merge();
    return new wasm.Manifold(plain);
  }
  const n = m.colors.length;
  const counts = new Uint32Array(MAX_SLOTS + 1);
  for (let t = 0; t < n; t++) counts[Math.min(m.colors[t], MAX_SLOTS - 1) + 1]++;
  for (let i = 0; i < MAX_SLOTS; i++) counts[i + 1] += counts[i];
  const at = counts.slice();
  const tris = new Uint32Array(n * 3);
  for (let t = 0; t < n; t++) {
    const o = at[Math.min(m.colors[t], MAX_SLOTS - 1)]++;
    tris[o * 3] = m.indices[t * 3]; tris[o * 3 + 1] = m.indices[t * 3 + 1]; tris[o * 3 + 2] = m.indices[t * 3 + 2];
  }
  const runIndex: number[] = [], runOriginalID: number[] = [];
  for (let i = 0; i < MAX_SLOTS; i++) {
    if (counts[i + 1] > counts[i]) { runIndex.push(counts[i] * 3); runOriginalID.push(firstColorId + i); }
  }
  runIndex.push(n * 3);
  const mesh = new wasm.Mesh({ numProp: 3, vertProperties: m.positions, triVerts: tris, runIndex: Uint32Array.from(runIndex), runOriginalID: Uint32Array.from(runOriginalID) });
  mesh.merge();
  return new wasm.Manifold(mesh);
}

/** A cutting plane: points x with dot(normal, x) = offset. Normal is unit length. */
export interface Plane {
  normal: Vec3;
  offset: number;
}

export function normalize(v: Vec3): Vec3 {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

export function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

/** Orthonormal basis (u, v, n) for a plane normal; u and v span the cut face. */
export function planeBasis(n: Vec3): { u: Vec3; v: Vec3; n: Vec3 } {
  const nn = normalize(n);
  const helper: Vec3 = Math.abs(nn[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const u = normalize(cross(helper, nn));
  const v = cross(nn, u);
  return { u, v, n: nn };
}

/** Column-major matrix taking world coords into plane-local coords (u, v, n). */
export function worldToPlane(n: Vec3): number[] {
  const { u, v, n: w } = planeBasis(n);
  return [u[0], v[0], w[0], 0, u[1], v[1], w[1], 0, u[2], v[2], w[2], 0, 0, 0, 0, 1];
}

/** Column-major matrix taking plane-local coords (x along u, y along v, z along n) to world, origin at plane. */
export function planeToWorld(p: Plane): number[] {
  const { u, v, n } = planeBasis(p.normal);
  const o: Vec3 = [n[0] * p.offset, n[1] * p.offset, n[2] * p.offset];
  return [u[0], u[1], u[2], 0, v[0], v[1], v[2], 0, n[0], n[1], n[2], 0, o[0], o[1], o[2], 1];
}

export interface SolidResult {
  solid: Manifold;
  repaired: string[];
}

/**
 * Turn a triangle mesh (or a model's separate objects) into one watertight
 * solid. Each object is fixed on its own (so touching objects are never
 * welded into bad edges), trying progressively stronger repairs: flip if
 * inside out, merge nearby points, cut out over-shared edges and close holes.
 * The objects are then unioned, which also merges overlapping shells.
 */
export async function toSolid(input: TriMesh | TriMesh[], negatives: TriMesh[] = []): Promise<SolidResult> {
  const wasm = await getKernel();
  const meshes = Array.isArray(input) ? input : [input];
  const notes = new Set<string>();
  const attempt = (m: TriMesh): Manifold | null => {
    if (!m.indices.length) return null;
    try {
      const solid = solidFromMesh(wasm, m);
      if (solid.status() !== 'NoError' || solid.isEmpty()) { solid.delete(); return null; }
      return solid;
    } catch {
      return null;
    }
  };
  const fixOne = (input: TriMesh, whole = true): Manifold | null => {
    let m = input;
    if (analyzeMesh(m).volume < 0) {
      m = flipWinding(m);
      notes.add('Turned inside-out faces the right way');
    }
    const first = attempt(m);
    if (first) return first;
    for (const tol of [1e-4, 1e-3, 1e-2, 5e-2]) {
      const welded = weld(m.positions, m.indices, tol, m.colors);
      const s = attempt(welded);
      if (s) { notes.add('Closed tiny gaps between points'); return s; }
      // Cut out faces on edges shared by 3+ faces, close holes, and retry (twice: patching can expose more).
      let cur = welded;
      for (let pass = 0; pass < 3; pass++) {
        const patched = patchMesh(cur, (rings) => wasm.triangulate(rings));
        if (!patched) break;
        cur = weld(patched.mesh.positions, patched.mesh.indices, tol, patched.mesh.colors);
        if (analyzeMesh(cur).volume < 0) cur = flipWinding(cur);
        const ps = attempt(cur);
        // Patching scattered triangles one by one "succeeds" with an empty shell; don't accept that.
        if (ps && ps.volume() < roughVolume(input) * 0.3) { ps.delete(); break; }
        if (ps) {
          if (patched.filled) notes.add('Filled holes in the surface');
          if (patched.widest > 10) notes.add(`Closed an opening ${Math.round(patched.widest)} mm wide with a flat face; check that it looks right`);
          if (patched.removed) notes.add('Rebuilt tangled faces');
          return ps;
        }
      }
    }
    // One bad shell can sink the whole object: fix each shell on its own.
    if (whole) {
      const welded = weld(input.positions, input.indices, 1e-4, input.colors);
      const shells = splitShells(welded);
      if (shells.length > 1 && shells.length < 500) {
        const biggest = Math.max(...shells.map((x) => x.indices.length));
        const fixed = shells.filter((x) => x.indices.length >= 12).map((x) => fixOne(x, false) ?? (x.indices.length > biggest * 0.02 ? rebuild(x) : null)).filter((x): x is Manifold => !!x);
        if (fixed.length) {
          const joined = wasm.Manifold.union(fixed);
          for (const x of fixed) x.delete();
          return joined;
        }
      }
      return rebuild(welded);
    }
    return null;
  };
  /** Last resort: remake the surface from scratch at a coarser detail. */
  const rebuild = (m: TriMesh): Manifold | null => {
    const s = remakeSurface(wasm, m);
    if (s) notes.add('Rebuilt a badly damaged piece from scratch (fine detail is softer)');
    return s;
  };
  const solids: Manifold[] = [];
  let failed = 0;
  for (const m of meshes) {
    const s = fixOne(m);
    if (s) solids.push(s); else failed++;
  }
  if (!solids.length) throw new Error('This model has holes or overlapping surfaces that could not be fixed automatically.');
  if (failed) notes.add(`Left out ${failed} piece${failed > 1 ? 's' : ''} that could not be repaired`);
  let solid = solids.length === 1 ? solids[0] : wasm.Manifold.union(solids);
  if (solids.length > 1) {
    for (const x of solids) x.delete();
    notes.add(`Joined ${solids.length} objects into one model`);
  }
  // Cut away the slicer's negative parts (holes the designer modeled as subtractions).
  const cutters = negatives.map((m) => fixOne(m)).filter((x): x is Manifold => !!x);
  if (cutters.length) {
    const tool = wasm.Manifold.union(cutters);
    const old = solid;
    solid = old.subtract(tool);
    old.delete(); tool.delete();
    for (const c of cutters) c.delete();
    notes.add(`Applied ${cutters.length} cut-out part${cutters.length > 1 ? 's' : ''} from the project`);
  }
  // Scans and exports often carry loose dust. Left in, every speck would count as a part.
  const parts = solid.decompose();
  if (parts.length > 1) {
    const span = (m: Manifold) => { const b = m.boundingBox(); return Math.max(...b.max.map((v, k) => v - b.min[k])); };
    const total = solid.volume(), limit = Math.max(1, span(solid) * 0.015);
    const dust = parts.filter((p) => p.volume() < 0.05 || (span(p) < limit && p.volume() < total * 1e-4));
    if (dust.length && dust.length < parts.length) {
      notes.add(`Removed ${dust.length} loose speck${dust.length > 1 ? 's' : ''} (largest ${Math.max(...dust.map(span)).toFixed(1)} mm)`);
      const old = solid;
      solid = wasm.Manifold.compose(parts.filter((p) => !dust.includes(p)));
      old.delete();
    }
  }
  for (const p of parts) p.delete();
  return { solid, repaired: [...notes] };
}

/**
 * Remake a surface that can't be stitched: sample inside/outside on a grid and
 * build a new skin at the original surface. Always closed, but loses detail
 * finer than about 1/90 of the model.
 */
function remakeSurface(wasm: ManifoldToplevel, m: TriMesh): Manifold | null {
  if (m.indices.length < 12) return null;
  const b = computeBounds(m.positions);
  const size = Math.max(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]);
  if (!(size > 0)) return null;
  const step = size / 90;
  const tree = new TriTree(m);
  const pad = step * 2;
  const lo: Vec3 = [b.min[0] - pad, b.min[1] - pad, b.min[2] - pad];
  const n = [0, 1, 2].map((k) => Math.ceil((b.max[k] + pad - lo[k]) / step) + 1);
  const at = (i: number, j: number, k: number) => i + n[0] * (j + n[1] * k);
  // Inside or outside by majority vote of straight lines along x, y and z, so a few holes don't flip the answer.
  const votes = new Uint8Array(n[0] * n[1] * n[2]);
  for (let axis = 0; axis < 3; axis++) {
    const u = (axis + 1) % 3, v = (axis + 2) % 3;
    const g = [0, 0, 0];
    for (g[u] = 0; g[u] < n[u]; g[u]++) {
      for (g[v] = 0; g[v] < n[v]; g[v]++) {
        // A hair off the grid keeps lines from running exactly along edges.
        const pt = lo.map((x, k) => x + (g[k] + 0.0137) * step) as Vec3;
        const hits = tree.crossings(pt, axis);
        for (let h = 0, i = 0; i < n[axis]; i++) {
          while (h < hits.length && hits[h] < lo[axis] + i * step) h++;
          g[axis] = i;
          if (h & 1 && h < hits.length) votes[at(g[0], g[1], g[2])]++;
        }
      }
    }
  }
  // Smooth out lone wrong votes near torn surfaces, then drop islands of a few cells.
  const solidCell = new Uint8Array(votes.length);
  const around = [1, -1, n[0], -n[0], n[0] * n[1], -n[0] * n[1]];
  for (let i = 0; i < votes.length; i++) {
    let sum = votes[i] >= 2 ? 1.5 : 0;
    for (const d of around) sum += (votes[i + d] ?? 0) >= 2 ? 1 : 0;
    solidCell[i] = sum > 3.75 ? 1 : 0;
  }
  const seen = new Uint8Array(votes.length);
  for (let i = 0; i < votes.length; i++) {
    if (!solidCell[i] || seen[i]) continue;
    const island = [i];
    seen[i] = 1;
    for (let k = 0; k < island.length; k++) for (const d of around) { const o = island[k] + d; if (solidCell[o] && !seen[o]) { seen[o] = 1; island.push(o); } }
    if (island.length < 30) for (const o of island) solidCell[o] = 0;
  }
  const field = new Float32Array(votes.length);
  for (let k = 0; k < n[2]; k++) for (let j = 0; j < n[1]; j++) for (let i = 0; i < n[0]; i++) {
    const inside = solidCell[at(i, j, k)];
    // Exact distance only matters next to the skin.
    let edge = false;
    for (let z = Math.max(0, k - 1); z <= Math.min(n[2] - 1, k + 1) && !edge; z++) for (let y = Math.max(0, j - 1); y <= Math.min(n[1] - 1, j + 1) && !edge; y++) for (let x = Math.max(0, i - 1); x <= Math.min(n[0] - 1, i + 1) && !edge; x++) edge = solidCell[at(x, y, z)] !== inside;
    const d = edge ? tree.closest(lo[0] + i * step, lo[1] + j * step, lo[2] + k * step, step * 2)?.dist ?? step * 2 : step * 2;
    field[at(i, j, k)] = inside ? d : -d;
  }
  const sample = (p: readonly number[]) => {
    const f = [0, 1, 2].map((k) => Math.min(n[k] - 1.001, Math.max(0, (p[k] - lo[k]) / step)));
    const [i, j, k] = f.map(Math.floor), [x, y, z] = [f[0] - i, f[1] - j, f[2] - k];
    const line = (jj: number, kk: number) => field[at(i, jj, kk)] * (1 - x) + field[at(i + 1, jj, kk)] * x;
    return (line(j, k) * (1 - y) + line(j + 1, k) * y) * (1 - z) + (line(j, k + 1) * (1 - y) + line(j + 1, k + 1) * y) * z;
  };
  try {
    const s = wasm.Manifold.levelSet(sample, { min: lo, max: [b.max[0] + pad, b.max[1] + pad, b.max[2] + pad] }, step);
    if (s.isEmpty() || s.volume() < step ** 3) { s.delete(); return null; }
    if (!m.colors) return s;
    const mesh = fromSolid(s);
    s.delete();
    mesh.colors = nearestColors(mesh, tree);
    return solidFromMesh(wasm, mesh);
  } catch {
    return null;
  }
}

/** Enclosed volume of a possibly leaky mesh, measured from its own center so leaks matter least. */
function roughVolume(m: TriMesh): number {
  const b = computeBounds(m.positions);
  return Math.abs(analyzeMesh(translateMesh(m, [-(b.min[0] + b.max[0]) / 2, -(b.min[1] + b.max[1]) / 2, -(b.min[2] + b.max[2]) / 2])).volume);
}

/** Color each triangle like the closest triangle of a painted mesh. */
function nearestColors(mesh: TriMesh, tree: TriTree): Uint8Array {
  const p = mesh.positions, idx = mesh.indices;
  return Uint8Array.from({ length: idx.length / 3 }, (_, t) => {
    const c = [0, 1, 2].map((k) => (p[idx[t * 3] * 3 + k] + p[idx[t * 3 + 1] * 3 + k] + p[idx[t * 3 + 2] * 3 + k]) / 3);
    return tree.mesh.colors![tree.closest(c[0], c[1], c[2])?.tri ?? 0];
  });
}

function triangleArea(p: Float32Array, idx: Uint32Array, t: number): number {
  const a = idx[t * 3] * 3, b = idx[t * 3 + 1] * 3, c = idx[t * 3 + 2] * 3;
  const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
  const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
  return Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
}

export function fromSolid(solid: Manifold): TriMesh {
  const m = solid.getMesh();
  const np = m.numProp;
  let positions: Float32Array;
  if (np === 3) positions = new Float32Array(m.vertProperties);
  else {
    const n = m.vertProperties.length / np;
    positions = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      positions[i * 3] = m.vertProperties[i * np];
      positions[i * 3 + 1] = m.vertProperties[i * np + 1];
      positions[i * 3 + 2] = m.vertProperties[i * np + 2];
    }
  }
  const indices = new Uint32Array(m.triVerts);
  // Surfaces made by tools (cut faces, connectors) have no color of their own: they take the part's main one.
  let colors: Uint8Array | undefined;
  const plain: [number, number][] = [];
  const share = new Float64Array(MAX_SLOTS);
  for (let r = 0; r < m.runOriginalID.length; r++) {
    const slot = m.runOriginalID[r] - firstColorId;
    const from = m.runIndex[r] / 3, to = m.runIndex[r + 1] / 3;
    if (slot < 0 || slot >= MAX_SLOTS) { plain.push([from, to]); continue; }
    colors ??= new Uint8Array(indices.length / 3);
    colors.fill(slot, from, to);
    for (let t = from; t < to; t++) share[slot] += triangleArea(positions, indices, t);
  }
  if (colors && plain.length) {
    const main = share.indexOf(Math.max(...share));
    for (const [from, to] of plain) colors.fill(main, from, to);
  }
  return { positions, indices, ...(colors && { colors }) };
}

/** A lighter copy without colors. Color edges are kept as they are otherwise, which leaves a painted model almost as heavy. */
export function simplified(solid: Manifold, tolerance: number): Manifold {
  const plain = solid.asOriginal();
  const light = plain.simplify(tolerance);
  plain.delete();
  return light;
}

/** Cross-section of a solid on a plane, in plane-local 2D coords (u, v). */
export function sectionAt(solid: Manifold, plane: Plane): CrossSection {
  const local = solid.transform(worldToPlane(plane.normal) as never);
  const cs = local.slice(plane.offset);
  local.delete();
  return cs;
}

/** Split into [front, back]: front is on the side the normal points to. */
export function splitSolid(solid: Manifold, plane: Plane): [Manifold, Manifold] {
  const [a, b] = solid.splitByPlane(plane.normal, plane.offset);
  return [a, b];
}

export function polygonPerimeter(cs: CrossSection): number {
  let total = 0;
  for (const poly of cs.toPolygons()) {
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length];
      total += Math.hypot(b[0] - a[0], b[1] - a[1]);
    }
  }
  return total;
}

export function solidBounds(s: Manifold): { min: Vec3; max: Vec3 } {
  const b = s.boundingBox();
  return { min: [b.min[0], b.min[1], b.min[2]], max: [b.max[0], b.max[1], b.max[2]] };
}
