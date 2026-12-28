import type { TriMesh, Vec3 } from './mesh';

/**
 * Slicer brushes can split one triangle into many colors. The split is stored
 * as a small tree per triangle ("paint code"). This turns those trees into
 * real triangles, so the painted edges survive cutting, joining and scaling.
 */
interface Node {
  /** Filament state: 0 = unpainted, 1 = first filament. Set on leaves. */
  state: number;
  /** How many sides are split (0 = leaf), and which corner the split starts from. */
  splits: number;
  special: number;
  kids: Node[];
}

export function parsePaintTree(code: string): Node {
  let at = code.length - 1; // stored last to first
  const read = (): number => (at < 0 ? 0 : parseInt(code[at--], 16) || 0);
  const walk = (depth: number): Node => {
    const n = read();
    const splits = n & 3;
    if (!splits || depth > 12) {
      let state = n >> 2;
      if (state === 3) {
        let more = 15;
        while (at >= 0 && more === 15) { more = read(); state += more; }
      }
      return { state, splits: 0, special: 0, kids: [] };
    }
    const kids: Node[] = new Array(splits + 1);
    for (let i = splits; i >= 0; i--) kids[i] = walk(depth + 1);
    return { state: 0, splits, special: n >> 2, kids };
  };
  return walk(0);
}

/** The state covering most of the triangle under a node. */
export function mainState(node: Node): number {
  const area = new Map<number, number>();
  const walk = (n: Node, share: number) => {
    if (!n.splits) { area.set(n.state, (area.get(n.state) ?? 0) + share); return; }
    const parts = n.splits === 1 ? [0.5, 0.5] : n.splits === 2 ? [0.25, 0.25, 0.5] : [0.25, 0.25, 0.25, 0.25];
    n.kids.forEach((k, i) => walk(k, share * parts[i]));
  };
  walk(node, 1);
  let best = 0, most = -1;
  for (const [s, a] of area) if (a > most) { most = a; best = s; }
  return best;
}

function uniform(n: Node): number | null {
  if (!n.splits) return n.state;
  const first = uniform(n.kids[0]);
  if (first === null) return null;
  return n.kids.every((k) => uniform(k) === first) ? first : null;
}

/**
 * Replace painted triangles by the pieces they were split into. `codes` holds
 * the paint code of each triangle (undefined = plain). Triangles next to a
 * split one are divided to match, so a closed mesh stays closed. Splits finer
 * than `minEdge` mm are ignored: no nozzle can print them.
 */
export function expandPaint(m: TriMesh, codes: Map<number, string>, slotOf: Int16Array | Uint8Array, minEdge: number): { positions: Float32Array; indices: Uint32Array; slots: Int16Array } {
  const nv = m.positions.length / 3;
  const pos: number[] = [];
  const mids = new Map<number, number>();
  // Room for new points: enough for any budget we accept, and still an exact integer key.
  const KEY = 2 ** 26;
  const P = (v: number, k: number) => (v < nv ? m.positions[v * 3 + k] : pos[(v - nv) * 3 + k]);
  const key = (a: number, b: number) => (a < b ? a * KEY + b : b * KEY + a);
  const mid = (a: number, b: number): number => {
    const k = key(a, b);
    let v = mids.get(k);
    if (v === undefined) {
      v = nv + pos.length / 3;
      pos.push((P(a, 0) + P(b, 0)) / 2, (P(a, 1) + P(b, 1)) / 2, (P(a, 2) + P(b, 2)) / 2);
      mids.set(k, v);
    }
    return v;
  };
  const len = (a: number, b: number) => Math.hypot(P(a, 0) - P(b, 0), P(a, 1) - P(b, 1), P(a, 2) - P(b, 2));
  const leaves: number[] = [], leafState: number[] = [], source: number[] = [];
  const cache = new Map<string, Node>();
  const place = (n: Node, a: number, b: number, c: number, t: number) => {
    const one = uniform(n);
    if (one !== null) { leaves.push(a, b, c); leafState.push(one); source.push(t); return; }
    if (Math.max(len(a, b), len(b, c), len(c, a)) < minEdge) { leaves.push(a, b, c); leafState.push(mainState(n)); source.push(t); return; }
    const v = [a, b, c];
    const [p, q, r] = [v[n.special % 3], v[(n.special + 1) % 3], v[(n.special + 2) % 3]];
    if (n.splits === 1) {
      const o = mid(q, r);
      place(n.kids[0], p, q, o, t); place(n.kids[1], o, r, p, t);
    } else if (n.splits === 2) {
      const o = mid(p, q), s = mid(r, p);
      place(n.kids[0], p, o, s, t); place(n.kids[1], o, q, s, t); place(n.kids[2], q, r, s, t);
    } else {
      const o = mid(p, q), s = mid(q, r), u = mid(r, p);
      place(n.kids[0], p, o, u, t); place(n.kids[1], o, q, s, t); place(n.kids[2], s, r, u, t); place(n.kids[3], o, s, u, t);
    }
  };
  const nt = m.indices.length / 3;
  const painted = new Uint8Array(nt);
  for (const [t, code] of codes) {
    let tree = cache.get(code);
    if (!tree) cache.set(code, (tree = parsePaintTree(code)));
    painted[t] = 1;
    place(tree, m.indices[t * 3], m.indices[t * 3 + 1], m.indices[t * 3 + 2], t);
  }
  // Split whatever borders a new point, repeating until nothing is left over.
  const out: number[] = [], slots: number[] = [];
  const settle = (a: number, b: number, c: number, slot: number) => {
    const o = mids.get(key(a, b)), s = mids.get(key(b, c)), u = mids.get(key(c, a));
    const n = +(o !== undefined) + +(s !== undefined) + +(u !== undefined);
    if (!n) { out.push(a, b, c); slots.push(slot); return; }
    if (n === 3) { settle(a, o!, u!, slot); settle(o!, b, s!, slot); settle(s!, c, u!, slot); settle(o!, s!, u!, slot); return; }
    if (n === 1) {
      if (o !== undefined) { settle(a, o, c, slot); settle(o, b, c, slot); }
      else if (s !== undefined) { settle(a, b, s, slot); settle(a, s, c, slot); }
      else { settle(a, b, u!, slot); settle(u!, b, c, slot); }
      return;
    }
    if (o === undefined) { settle(c, u!, s!, slot); settle(u!, a, s!, slot); settle(a, b, s!, slot); }
    else if (s === undefined) { settle(a, o, u!, slot); settle(o, b, u!, slot); settle(b, c, u!, slot); }
    else { settle(b, s, o, slot); settle(s, c, o, slot); settle(c, a, o, slot); }
  };
  for (let t = 0; t < nt; t++) if (!painted[t]) settle(m.indices[t * 3], m.indices[t * 3 + 1], m.indices[t * 3 + 2], slotOf[t]);
  for (let i = 0; i < leafState.length; i++) settle(leaves[i * 3], leaves[i * 3 + 1], leaves[i * 3 + 2], leafState[i] ? leafState[i] - 1 : -1);
  const positions = new Float32Array(m.positions.length + pos.length);
  positions.set(m.positions);
  positions.set(pos, m.positions.length);
  return { positions, indices: Uint32Array.from(out), slots: Int16Array.from(slots) };
}

/** Share of edges between differently painted triangles (lower = smoother paint). Used to check decoding. */
export function borderShare(positions: Float32Array, indices: Uint32Array, slots: ArrayLike<number>): number {
  const nv = positions.length / 3, seen = new Map<number, number>();
  let border = 0, total = 0;
  for (let t = 0; t < indices.length / 3; t++) for (let k = 0; k < 3; k++) {
    const a = indices[t * 3 + k], b = indices[t * 3 + ((k + 1) % 3)];
    const e = a < b ? a * nv + b : b * nv + a;
    const o = seen.get(e);
    if (o === undefined) { seen.set(e, t); continue; }
    const at = (v: number): Vec3 => [positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]];
    const l = Math.hypot(...at(a).map((x, i) => x - at(b)[i]));
    total += l;
    if (slots[o] !== slots[t]) border += l;
  }
  return total ? border / total : 0;
}
