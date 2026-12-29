import type { ManifoldToplevel } from 'manifold-3d';
import { type Ball, findBalls } from './balls';
import { type PegEnd, findPegs } from './pegs';
import { type Relief, imprints, relief } from './relief';
import { TriTree } from './bvh';
import { type FlatFace, fitFaces, solve } from './flatFaces';
import { cross, dot, normalize } from './geometry';
import { type Mat4, IDENTITY, invRigid, mapDir, mapPoint, moveBy, mulMat, turnAbout } from './mat';
import { Zones } from './zones';
import { type TriMesh, type Vec3, computeBounds, triangleNormalsAndAreas } from './mesh';

/** What the file says about where a piece belongs. Both turn the piece as loaded into a shared space. */
export interface PlaceHints {
  /** Bambu Studio's assembly view: directions are right, distances are often pulled apart. */
  assembly?: Mat4;
  /** Coordinates the piece was designed in, before it was laid on a plate. Height is often lost. */
  design?: Mat4;
}

export interface PuzzlePiece {
  mesh: TriMesh;
  faces: FlatFace[];
  hints?: PlaceHints;
  /** Pieces with the same number already sit right relative to each other. */
  group?: number;
  /** Pieces from the same file part, which may already touch where they belong. */
  item?: number;
}

/** One way two pieces mate: `matrix` moves B into A's coordinates. */
export interface Mate {
  a: number;
  b: number;
  matrix: Mat4;
  /** Surface of B lying against A, mm². */
  contact: number;
  /** How far the file's own clue agrees, 0 to 1. */
  hint: number;
  /** Fits exactly where the pieces were designed: as good as certain. */
  exact?: boolean;
  /** A ball in a socket. */
  ball?: boolean;
  /** A peg in a hole of just its size: how telling that is, 0 to 1. */
  keyed?: number;
  /** How far the smaller piece sits enclosed by the other, 0 to 1. */
  held?: number;
  /** How completely the two surfaces lie together where they meet, 0 to 1. */
  snug?: number;
  /** Holds in every direction, lies where the file says, or has matching outlines. Anything less is a guess. */
  firm?: boolean;
}

/** Runs pairs elsewhere, several at a time, and reports each one's mates. */
/** Two pieces to try; with the 1, a slow look for a sculpted end in its imprint. */
export type PuzzlePair = [number, number, 1?];
export type PuzzleCrew = (pieces: PuzzlePiece[], pairs: PuzzlePair[], found: (pair: number, mates: Mate[]) => void) => Promise<void>;

export interface PuzzleResult {
  /** Where each piece goes, or null when it belongs nowhere. */
  places: (Mat4 | null)[];
  mates: (Mate & { sure: boolean })[];
}

/** Surfaces this close and facing each other count as mated, mm. Printed pegs have 0.1 to 0.4 mm of play. */
const TOUCH = 0.55;
/** Less mated surface than this is a coincidence, mm². */
const LEAST = 40;
/** Parts are often drawn a little into each other so no gap shows; sunk deeper than this is a clash, mm. */
const SUNK = 1.2;
/** Share of a piece that may end up inside another. */
const CLASH = 0.035;

interface Samples { p: Float32Array; n: Float32Array; count: number; each: number; min: Vec3; max: Vec3; tree: TriTree; zones: Zones; tn: Float32Array }

/** Evenly spread points on a surface; the same ones every time. With no count, picks enough to show details a few millimeters wide. */
export function spread(mesh: TriMesh, count: number) {
  const { normals, areas } = triangleNormalsAndAreas(mesh);
  const total = areas.reduce((a, b) => a + b, 0);
  if (!count) count = Math.round(Math.max(16000, Math.min(70000, total / 1.6)));
  const each = total / count;
  const p = new Float32Array(count * 3), n = new Float32Array(count * 3), from = new Uint32Array(count);
  let t = 0, run = areas[0];
  for (let i = 0; i < count; i++) {
    const want = (i + 0.5) * each;
    while (run < want && t < areas.length - 1) run += areas[++t];
    // Two steady low-discrepancy sequences stand in for random numbers.
    let u = (i * 0.754877666) % 1, v = (i * 0.569840291) % 1;
    if (u + v > 1) { u = 1 - u; v = 1 - v; }
    from[i] = t;
    const [a, b, c] = [0, 1, 2].map((k) => mesh.indices[t * 3 + k] * 3), q = mesh.positions;
    for (let k = 0; k < 3; k++) {
      p[i * 3 + k] = q[a + k] + u * (q[b + k] - q[a + k]) + v * (q[c + k] - q[a + k]);
      n[i * 3 + k] = normals[t * 3 + k];
    }
  }
  return { p, n, count, each, tn: normals, t: from };
}

interface Points { p: Float32Array; n: Float32Array; count: number; each: number; tn: Float32Array }

function sample(mesh: TriMesh, count: number): Samples {
  const { min, max } = computeBounds(mesh.positions);
  return { ...spread(mesh, count), min, max, tree: new TriTree(mesh), zones: new Zones(mesh) };
}

/** Works out where pieces go by trying placements and measuring how much surface mates without a clash. */
export class PuzzleSolver {
  private wasm: ManifoldToplevel;
  private pieces: PuzzlePiece[];
  private pts: Samples[];
  private balls: Ball[][];
  private pegs: PegEnd[][] = [];
  private corners = false;
  private reliefs: Record<string, Relief> = {};
  private fine: Points[] = [];
  /** Left and right versions of the same part: they match each other by nature, not because they belong together. */
  private twins(a: number, b: number): boolean {
    const A = this.pts[a], B = this.pts[b], size = (s: Samples) => [0, 1, 2].map((k) => s.max[k] - s.min[k]).sort((x, y) => x - y);
    const [p, q] = [size(A), size(B)];
    return Math.abs(A.each / B.each - 1) < 0.03 && p.every((v, k) => Math.abs(v / q[k] - 1) < 0.05);
  }
  private known = new Map<string, { contact: number; clash: number; lock: number }>();
  private mates: Mate[] | null = null;
  progress: (label: string) => void = () => {};

  constructor(wasm: ManifoldToplevel, pieces: PuzzlePiece[]) {
    this.wasm = wasm;
    this.pieces = pieces;
    this.pts = [];
    this.balls = [];
  }

  /** Sample a piece the first time it is needed. */
  private ready(i: number, balls = false) {
    this.pts[i] ??= sample(this.pieces[i].mesh, 7000);
    if (balls && !this.balls[i]) { const s = spread(this.pieces[i].mesh, 0); this.balls[i] = findBalls(s.p, s.n, s.count, s.each); }
  }

  /** Pairs worth trying, the ones with the most surface first. */
  private pairs(): PuzzlePair[] {
    this.pieces.forEach((_, i) => this.ready(i));
    const size = (i: number) => this.pts[i].each * this.pts[i].count, biggest = Math.max(...this.pieces.map((_, i) => size(i))), list: PuzzlePair[] = [];
    for (let a = 0; a < this.pieces.length; a++) for (let b = a + 1; b < this.pieces.length; b++) {
      // Loose pins and magnets come in sets; they join the big pieces, never each other.
      if (Math.max(size(a), size(b)) < biggest * 0.1 && this.twins(a, b)) continue;
      list.push([a, b]);
    }
    return list.sort((x, y) => size(y[0]) * size(y[1]) - size(x[0]) * size(x[1]));
  }

  /** Second round: pieces whose place nothing has proven yet, against every bigger one. */
  private doubtful(mates: Mate[]): PuzzlePair[] {
    const size = (i: number) => this.pts[i].each * this.pts[i].count, list: PuzzlePair[] = [];
    for (let i = 0; i < this.pieces.length; i++) {
      const proven = (m: Mate) => (m.a === i || m.b === i) && size(m.a === i ? m.b : m.a) >= size(i) && (m.exact || ((m.ball || m.hint > 0.97) && m.contact > size(i) * 0.15) || (m.keyed ?? 0) > 0.85 || (m.held ?? 0) > 0.9);
      if (mates.some(proven)) continue;
      for (let j = 0; j < this.pieces.length; j++) if (j !== i && (size(j) > size(i) || (size(j) === size(i) && j > i)) && !this.twins(i, j)) list.push([Math.min(i, j), Math.max(i, j), 1]);
    }
    return list;
  }

  /** Try all pairs ahead of time, shared out over helpers when there are any. */
  async prepare(crew: PuzzleCrew | null): Promise<void> {
    if (this.mates || !crew) return;
    const round = async (list: PuzzlePair[], say: string) => {
      const found: Mate[][] = [];
      let done = 0;
      if (list.length) await crew(this.pieces, list, (k, mates) => {
        found[k] = mates;
        this.progress(`${say} (${Math.round((++done / list.length) * 100)}%)`);
      });
      return found.flat();
    };
    try {
      const first = await round(this.pairs(), 'Trying the pieces against each other');
      this.mates = [...first, ...(await round(this.doubtful(first), 'Looking closer at the hard ones'))];
    } catch {
      // Helpers could not start here: solve() does the work itself.
    }
  }

  /** Best arrangement, leaving out joints the person turned down and keeping the ones they made. */
  solve(not: Mate[] = [], fixed: Mate[] = []): PuzzleResult {
    if (!this.mates) {
      const round = (list: PuzzlePair[], say: string) => list.flatMap((pair, k) => {
        this.progress(`${say} (${Math.round((k / list.length) * 100)}%)`);
        return this.pair(...pair);
      });
      const first = round(this.pairs(), 'Trying the pieces against each other');
      this.mates = [...first, ...round(this.doubtful(first), 'Looking closer at the hard ones')];
    }
    this.progress('Finding the arrangement that fits best');
    if (!this.corners) { this.corners = true; this.mates.push(...this.around(this.mates)); }
    const gone = (m: Mate) => not.some((o) => o.a === m.a && o.b === m.b && near(o.matrix, m.matrix, this.pts[m.b]));
    const settled = (m: Mate) => fixed.some((o) => o.a === m.a && o.b === m.b);
    return this.assemble([...fixed.map((m) => ({ ...m, exact: true })), ...this.mates.filter((m) => !gone(m) && !settled(m))]);
  }

  /**
   * Two telling joints that share a piece also say where the outer two sit. A chain in the groove of a neck shows
   * how the head is turned on the shirt, which a round neck alone never could.
   */
  private around(mates: Mate[]): Mate[] {
    const telling = mates.filter((m) => m.exact || bonus(m) > 250), found: Mate[] = [];
    const from = (m: Mate, i: number) => (m.a === i ? m.matrix : invRigid(m.matrix)), other = (m: Mate, i: number) => (m.a === i ? m.b : m.a);
    for (let i = 0; i < this.pieces.length; i++) {
      const here = telling.filter((m) => m.a === i || m.b === i).sort((x, y) => worth(y) - worth(x)).slice(0, 14);
      here.forEach((m, k) => here.slice(k + 1).forEach((o) => {
        let [one, two] = [m, o];
        if (other(one, i) > other(two, i)) [one, two] = [two, one];
        const a = other(one, i), b = other(two, i);
        if (a === b || this.twins(a, b)) return;
        const start = mulMat(invRigid(from(one, i)), from(two, i)), look = this.measure(a, b, start, 900, 1.2, 400);
        if (look.clash > 0.25 || look.contact < LEAST) return;
        const matrix = this.settle(a, b, this.settle(a, b, start, 1.6)), r = this.measure(a, b, matrix), contact = fit(r) * Math.min(1, 0.5 + r.lock / 0.2);
        const best = Math.max(0, ...mates.filter((x) => x.a === a && x.b === b).map((x) => worth(x)));
        if (r.clash > CLASH || contact < LEAST * 2 || contact < best * 0.5 || found.some((f) => f.a === a && f.b === b && near(f.matrix, matrix, this.pts[b]))) return;
        const mate: Mate = { a, b, matrix, contact, hint: 0, firm: r.lock > 0.07 };
        this.judge(mate);
        found.push(mate);
      }));
    }
    return found;
  }

  /** Other ways the same two pieces go together, best first. */
  options(a: number, b: number): Mate[] {
    return (this.mates ?? []).filter((m) => m.a === a && m.b === b);
  }

  /** Every way any two pieces go together, for choosing between them by other means. */
  everyMate(): Mate[] {
    return this.mates ?? [];
  }

  /** Share of a piece that ends up inside the other. */
  clash(a: number, b: number, m: Mat4): number {
    this.ready(a);
    this.ready(b);
    return this.measure(a, b, m, 1200, TOUCH, 900).clash;
  }

  /** How convincing a mate is by shape and by what the file says. */
  worth(m: Mate): number { return worth(m); }

  /** Ways to mate two pieces, best first. */
  pair(a: number, b: number, imprint?: 1): Mate[] {
    const list = imprint ? this.reliefMates(a, b) : this.shapeMates(a, b);
    for (const m of list) if (!m.exact) this.judge(m);
    return list;
  }

  /** What sets a true joint apart from two shapes that happen to touch. */
  judge(m: Mate): void {
    const { a, b } = m, small = Math.min(...[a, b].map((i) => this.pts[i].each * this.pts[i].count)), { lock } = this.measure(a, b, m.matrix);
    // Surfaces made for each other lie together all over; chance ones mostly pass each other by a millimeter or so.
    const snug = (this.snug(a, b, m.matrix) + this.snug(b, a, invRigid(m.matrix))) / 2;
    m.snug = Math.max(0, Math.min(1, (snug - 0.4) / 0.25));
    m.keyed = Math.max((m.keyed ?? 0) * m.snug, m.snug ** 2 * Math.min(1, m.contact / 250) * Math.min(1, lock / 0.08));
    // An eye in its socket has half its surface in there: that is telling too, however small it is.
    m.held = Math.min(1, Math.max(0, (m.contact / small - 0.2) / 0.3)) * Math.min(1, lock / 0.12) * (0.5 + 0.5 * m.snug);
  }

  /** Of the surface that faces the other piece up close, the share that really touches it. */
  private snug(a: number, b: number, m: Mat4): number {
    const A = this.pts[a], B = this.pts[b];
    let on = 0, all = 0;
    for (let i = 0; i < B.count; i += 2) {
      const o = i * 3, q = mapPoint(m, [B.p[o], B.p[o + 1], B.p[o + 2]]);
      if ([0, 1, 2].some((k) => q[k] < A.min[k] - 2 || q[k] > A.max[k] + 2)) continue;
      const h = A.zones.at(q[0], q[1], q[2]) === 2 ? null : A.tree.closest(q[0], q[1], q[2], 2);
      if (!h) continue;
      const n = mapDir(m, [B.n[o], B.n[o + 1], B.n[o + 2]]), t = h.tri * 3;
      if (n[0] * A.tn[t] + n[1] * A.tn[t + 1] + n[2] * A.tn[t + 2] > -0.5) continue;
      all++;
      if (h.dist < 0.35) on++;
    }
    return on / Math.max(20, all);
  }

  private shapeMates(a: number, b: number): Mate[] {
    this.ready(a, true);
    this.ready(b, true);
    const A = this.pieces[a], B = this.pieces[b], tries: Mat4[] = [];
    const together = A.group !== undefined && A.group === B.group;
    if (together || (A.item !== undefined && A.item === B.item)) {
      const m = this.measure(a, b, IDENTITY);
      if (together || (m.contact > LEAST && m.clash < allowed(1))) return [{ a, b, matrix: IDENTITY, contact: Math.max(m.contact, LEAST), hint: 1, exact: true }];
    }
    if (A.hints?.design && B.hints?.design) {
      const exact = this.slide(a, b);
      // A brush of contact at some height proves nothing; a seam covers a fair share of the surface.
      if (exact && exact.contact > 0.008 * Math.min(this.pts[a].each, this.pts[b].each) * 7000) return [exact];
    }
    // Turns the file suggests: how the maker assembled the pieces, or how they were designed.
    const turns = [A.hints?.assembly && B.hints?.assembly && mulMat(invRigid(A.hints.assembly), B.hints.assembly), A.hints?.design && B.hints?.design ? mulMat(invRigid(A.hints.design), B.hints.design) : IDENTITY].filter((m) => !!m) as Mat4[];
    const told = !!(A.hints?.design && B.hints?.design) || !!(A.hints?.assembly && B.hints?.assembly);
    const free = [...this.ballMates(a, b, turns), ...this.pegMates(a, b, turns)];
    const pairs: { fa: FlatFace; fb: FlatFace; ratio: number; size: number }[] = [];
    for (const fa of A.faces.slice(0, 24)) for (const fb of B.faces.slice(0, 24)) {
      const size = Math.min(fa.area, fb.area), ratio = size / Math.max(fa.area, fb.area);
      // A chamfered peg ends smaller than the floor of its socket.
      if (size >= 15 && ratio >= 0.35) pairs.push({ fa, fb, ratio, size });
    }
    pairs.sort((x, y) => y.size * y.ratio - x.size * x.ratio);
    pairs.forEach(({ fa, fb, ratio }, rank) => {
      for (const turn of turns) {
        const turned = mapDir(turn, fb.normal);
        if (dot(turned, fa.normal) > -0.8) continue;
        // Make the faces exactly parallel, then lay one center on the other.
        const m = mulMat(aim(turned, fa.normal.map((x) => -x) as Vec3), turn), at = mapPoint(m, fb.center);
        tries.push(mulMat(moveBy([0, 1, 2].map((k) => fa.center[k] - at[k]) as Vec3), m));
      }
      if (rank < 60) for (const f of fitFaces(this.wasm, fa, fb, true).slice(0, 8)) if (f.overlap > Math.min(0.65, ratio * 0.9)) tries.push(f.matrix);
    });
    const good: Mate[] = free;
    const rough: { t: Mat4; value: number; locked: number }[] = [];
    for (const t of tries) {
      // A quick look rules out most of them.
      if (this.measure(a, b, t, 220, 1.2, 220).clash > 0.2) continue;
      const r = this.measure(a, b, t, 900, 1.2, 700);
      if (r.contact >= LEAST * 0.5 && r.clash < 0.12) rough.push({ t, value: fit(r, true) * trust(this.hint(t, turns)), locked: fit({ ...r, clash: r.clash / 4 }) });
    }
    // Half of the closer looks go to the widest contact, half to joints that lock.
    const tried: Mat4[] = [];
    for (const by of ['value', 'locked'] as const) {
      let left = 8;
      rough.sort((x, y) => y[by] - x[by]);
      for (const r of rough) {
        if (!left || r[by] < rough[0][by] * 0.2) break;
        if (tried.some((o) => near(o, r.t, this.pts[b]))) continue;
        tried.push(r.t);
        left--;
      }
    }
    for (const t of tried) {
      // Snug parts can settle too deep; then a gentler nudge, or none, is the better place.
      let matrix = t, m: Fitting = { contact: 0, clash: 1, lock: 0 };
      for (const next of [() => this.settle(a, b, t), () => this.settle(a, b, t, 0.5), () => t]) {
        matrix = next();
        m = this.measure(a, b, matrix);
        // A peg a hair off its socket gets the benefit of the doubt until the finer look below.
        if (m.contact >= LEAST && m.clash <= Math.max(allowed(this.hint(matrix, turns)), m.lock > 0.07 ? 0.08 : 0)) break;
        m = { contact: 0, clash: 1, lock: 0 };
      }
      if (!m.contact) continue;
      // Turns nobody chose are only a slight reason to believe a fit.
      const hint = this.hint(matrix, turns) * (told ? 1 : 0.9);
      const flat = this.flush(a, b, matrix);
      if (hint <= 0.97 && flat !== null && flat < 0.6) continue;
      // The file's own placement, or two cut faces with the same outline, need no peg to prove they belong.
      const proof = hint > 0.97 || (flat ?? 0) > 0.85, value = fit(m, proof), firm = proof || m.lock > 0.07;
      const same = good.find((g) => near(g.matrix, matrix, this.pts[b]));
      if (same) { if (value > same.contact) Object.assign(same, { matrix, contact: value, hint, firm }); } else good.push({ a, b, matrix, contact: value, hint, firm });
    }
    // Close calls between turns need a finer look than the first samples give.
    const close = good.sort((x, y) => worth(y) - worth(x)).slice(0, 10);
    for (const g of close) if (!this.refine(g)) good.splice(good.indexOf(g), 1);
    // A peg that almost fits is often in the right hole at the wrong turn.
    const pegs = close.filter((g) => !g.ball && !g.keyed && this.measure(a, b, g.matrix).lock > 0.07).sort((x, y) => worth(y) - worth(x)), spots: Vec3[] = [];
    if (pegs.length && Math.min(...pegs.map((g) => this.measure(a, b, g.matrix).clash)) > 0.01) for (const peg of pegs) {
      const p = this.grip(a, b, peg.matrix);
      if (spots.length > 1 || spots.some((o) => Math.hypot(...o.map((v, k) => v - p[k])) < 10)) continue;
      spots.push(p);
      const axes = A.faces.slice(0, 24).filter((f) => Math.abs(dot(f.normal, f.center) - dot(f.normal, p)) < 12 && Math.hypot(...f.center.map((v, k) => v - p[k])) < 25).slice(0, 1);
      const turned: Mate[] = [];
      for (const f of axes) for (let k = 1; k < 24; k++) {
        const matrix = this.settle(a, b, mulMat(turnAbout(f.normal, (k * Math.PI) / 12, p), peg.matrix)), m = this.measure(a, b, matrix);
        if (m.contact >= LEAST && m.clash < 0.08 && m.lock > 0.05) turned.push({ a, b, matrix, firm: true, contact: fit(m), hint: this.hint(matrix, turns) * (told ? 1 : 0.9) });
      }
      for (const g of turned.sort((x, y) => worth(y) - worth(x)).slice(0, 5)) if (this.refine(g) && !good.some((o) => near(o.matrix, g.matrix, this.pts[b]))) good.push(g);
    }
    // Keep a few turns for each spot, so one round socket cannot crowd out the others.
    const kept: Mate[] = [], mid = this.pts[b].min.map((v, k) => (v + this.pts[b].max[k]) / 2) as Vec3;
    for (const m of good.filter((g) => this.measure(a, b, g.matrix).clash <= Math.max(0.05, allowed(g.hint))).sort((x, y) => worth(y) - worth(x))) {
      const c = mapPoint(m.matrix, mid);
      if (kept.length < 10 && kept.filter((o) => Math.hypot(...mapPoint(o.matrix, mid).map((v, k) => v - c[k])) < 3).length < (m.keyed ? 6 : 4)) kept.push(m);
    }
    return kept;
  }

  /** For pieces that only touch along one flat face: the share of the bigger face that is covered. Null for any other touch. */
  private flush(a: number, b: number, m: Mat4): number | null {
    const A = this.pts[a], B = this.pts[b], step = 3, sum = [0, 0, 0], mid = [0, 0, 0], seen: Vec3[] = [];
    for (let s = 0; s < B.count; s += step) {
      const o = s * 3, q = mapPoint(m, [B.p[o], B.p[o + 1], B.p[o + 2]]);
      const h = A.zones.at(q[0], q[1], q[2]) ? null : A.tree.closest(q[0], q[1], q[2], TOUCH);
      if (!h) continue;
      const n = mapDir(m, [B.n[o], B.n[o + 1], B.n[o + 2]]), t = h.tri * 3;
      if (n[0] * A.tn[t] + n[1] * A.tn[t + 1] + n[2] * A.tn[t + 2] > -0.8) continue;
      seen.push(n);
      for (let k = 0; k < 3; k++) { sum[k] += n[k]; mid[k] += q[k]; }
    }
    const long = Math.hypot(...sum);
    if (!seen.length || long < seen.length * 0.8) return null;
    const n = sum.map((v) => v / long) as Vec3;
    if (seen.filter((x) => dot(x, n) > 0.97).length < seen.length * 0.93) return null;
    const c = mid.map((v) => v / seen.length) as Vec3, back = invRigid(m), contact = seen.length * step * B.each;
    const face = (i: number, at: Vec3, dir: Vec3) => Math.max(0, ...this.pieces[i].faces.filter((f) => dot(f.normal, dir) > 0.97 && Math.abs(dot(f.normal, at) - dot(f.normal, f.center)) < 1).map((f) => f.area));
    return contact / Math.max(1, contact, face(a, c, n.map((x) => -x) as Vec3), face(b, mapPoint(back, c), mapDir(back, n)));
  }

  /** Settle a mate with many more points and score it again. False when it turns out to clash. */
  private refine(g: Mate): boolean {
    const { a, b } = g, old = this.measure(a, b, g.matrix), value = (m: Fitting) => m.contact * Math.max(0.1, 1 - 8 * m.clash);
    // Flat and gently curved touches gain nothing from it.
    if (!old.contact || old.lock < 0.04) return old.clash <= allowed(g.hint);
    let now = this.closer(a, b, g.matrix);
    for (const reach of [1.2, 0.8, 0.4]) {
      const next = this.settle(a, b, g.matrix, reach, this.dense(b)), m = this.closer(a, b, next);
      if (value(m) > value(now)) { g.matrix = next; now = m; }
    }
    g.contact *= value(now) / value(old);
    return now.clash <= allowed(g.hint);
  }

  /** Middle of the surface where two pieces touch. */
  private grip(a: number, b: number, m: Mat4): Vec3 {
    const A = this.pts[a], B = this.pts[b], sum: Vec3 = [0, 0, 0];
    let n = 0;
    for (let i = 0; i < B.count; i += 2) {
      const q = mapPoint(m, [B.p[i * 3], B.p[i * 3 + 1], B.p[i * 3 + 2]]);
      if (A.zones.at(q[0], q[1], q[2]) || !A.tree.closest(q[0], q[1], q[2], TOUCH)) continue;
      n++;
      for (let k = 0; k < 3; k++) sum[k] += q[k];
    }
    return sum.map((v) => v / Math.max(1, n)) as Vec3;
  }

  private hint(m: Mat4, turns: Mat4[]): number {
    return Math.max(0, ...turns.map((t) => 1 - angle(m, t) / 0.9));
  }

  /** A knob in its round hollow can turn, so the file's own turns are tried first and others only when those clash. */
  private ballMates(a: number, b: number, turns: Mat4[]): Mate[] {
    const good: Mate[] = [];
    for (const x of this.balls[a]) for (const y of this.balls[b]) {
      if (x.hollow === y.hollow) continue;
      const [knob, cup] = x.hollow ? [y, x] : [x, y];
      if (cup.r < knob.r - 0.4 || cup.r > knob.r * 1.12 + 0.6 || knob.share < (cup.r - knob.r < 0.5 ? 0.15 : 0.4)) continue;
      const add = (turn: Mat4) => {
        const q = mapPoint(turn, y.center);
        const at = mulMat(moveBy(x.center.map((v, k) => v - q[k]) as Vec3), turn);
        // A quick look rules out most of them.
        if (this.measure(a, b, at, 220, 1.2, 220).clash > 0.2 || this.measure(a, b, at, 900, 1.2, 700).clash > 0.15) return false;
        for (const next of [() => at, () => this.settle(a, b, at)]) {
          const matrix = next(), m = this.measure(a, b, matrix), hint = this.hint(matrix, turns);
          if (m.contact < LEAST || m.clash > allowed(hint)) continue;
          good.push({ a, b, matrix, contact: fit(m, true), hint, ball: true, firm: true });
          return true;
        }
        return false;
      };
      if (turns.map(add).some((ok) => ok)) continue;
      const up = turns[turns.length - 1];
      for (let k = 1; k < 24; k++) add(mulMat(turnAbout([0, 0, 1], (k * Math.PI) / 12, [0, 0, 0]), up));
    }
    return good;
  }

  /** A peg whose end is as big as the floor of a hole belongs in it. The turn is up to the shapes around it. */
  private pegMates(a: number, b: number, turns: Mat4[]): Mate[] {
    // The bigger ones only: small bumps and dents find a partner everywhere. A tiny piece, say a pupil, only has small ones.
    const least = Math.max(5, Math.min(25, Math.min(...[a, b].map((i) => this.pts[i].each * this.pts[i].count)) / 20));
    const ends = (i: number) => ['peg', 'hole'].flatMap((kind) => (this.pegs[i] ??= findPegs(this.pieces[i].mesh, 5)).filter((p) => p.kind === kind && p.area >= least).slice(0, least < 25 ? 16 : 8));
    const good: Mate[] = [];
    for (const x of ends(a)) for (const y of ends(b)) {
      if (x.kind === y.kind) continue;
      const off = Math.abs(Math.log(x.area / y.area)), [peg, hole] = x.kind === 'peg' ? [x, y] : [y, x];
      // The floor of a sculpted socket may be broken up; then only the piece's main peg gets to try it, and the shapes decide.
      const rough = off > 0.12 && peg.area > 60 && hole.area < peg.area && hole.area > peg.area * 0.5 && peg === ends(x === peg ? a : b)[0];
      if (off > 0.12 && !rough) continue;
      const keyed = rough ? 0 : Math.min(1, x.area / 100) * (1 - off / 0.2), base = aim(y.normal, x.normal.map((v) => -v) as Vec3);
      const found: { matrix: Mat4; value: number }[] = [];
      for (let k = 0; k < 36; k++) {
        const turn = mulMat(turnAbout(x.normal, (k * Math.PI) / 18, [0, 0, 0]), base), q = mapPoint(turn, y.center);
        const at = mulMat(moveBy(x.center.map((v, i) => v - q[i]) as Vec3), turn);
        if (this.measure(a, b, at, 220, 1.2, 220).clash > 0.2) continue;
        const r = this.measure(a, b, at, 1800, 1.2, 900);
        if (r.clash < 0.12) found.push({ matrix: at, value: (r.contact + 30) * Math.max(0.1, 1 - 8 * r.clash) * trust(this.hint(at, turns)) });
      }
      const local: Mate[] = [];
      for (const f of found.sort((p, q) => q.value - p.value).slice(0, 10)) {
        if (local.length >= 5) break;
        for (const next of [() => this.settle(a, b, f.matrix), () => this.settle(a, b, f.matrix, 0.4), () => f.matrix]) {
          const matrix = next(), m = this.measure(a, b, matrix), hint = this.hint(matrix, turns), end = mapPoint(matrix, y.center);
          if (m.clash > Math.max(0.05, allowed(hint)) || Math.hypot(...end.map((v, i) => v - x.center[i])) > 2.5) continue;
          if (!local.some((o) => angle(o.matrix, matrix) < 0.12)) local.push({ a, b, matrix, contact: fit(m, true), hint, keyed, firm: true });
          break;
        }
      }
      good.push(...local);
    }
    // Tiny ends match in many places; only the best of those are worth carrying along.
    return least < 25 ? good.sort((x, y) => y.contact - x.contact).slice(0, 10) : good;
  }

  /** Joints without pegs or flat faces: a sculpted end that only fits its own imprint. Slow, so only for pieces nothing else placed. */
  private reliefMates(a: number, b: number): Mate[] {
    this.ready(a);
    this.ready(b);
    const small = Math.min(...[a, b].map((i) => this.pts[i].each * this.pts[i].count)), sizes = [5, 3.4, 2.3, 1.6];
    const from = Math.max(0, sizes.findIndex((r) => Math.sqrt(small) / 10 > r * 0.85));
    const first = Math.sqrt(small) / 10 > 1.36 ? from : 3;
    // Broad relief first, then finer detail such as the imprint of fingers.
    const good: Mate[] = [];
    for (const reach of [...new Set([sizes[first], 1.6])]) for (const m of this.reliefAt(a, b, reach)) if (!good.some((g) => near(g.matrix, m.matrix, this.pts[b]))) good.push(m);
    good.sort((p, q) => q.contact - p.contact);
    if (!good.length) return good;
    // The best few get a finer look, so a true fit is not marked down for sitting a hair off.
    for (const g of good.slice(0, 3)) if (!this.refine(g)) good.splice(good.indexOf(g), 1);
    good.sort((p, q) => q.contact - p.contact);
    if (!good.length) return good;
    // The right imprint stands out from the next best spot; a round pin counts once, whatever its turn.
    const mid = this.pts[b].min.map((v, k) => (v + this.pts[b].max[k]) / 2) as Vec3, spot = mapPoint(good[0].matrix, mid), wide = Math.max(1.6, Math.min(5, Math.sqrt(small) / 10));
    const same = (m: Mate) => Math.hypot(...mapPoint(m.matrix, mid).map((v, k) => v - spot[k])) < wide;
    const top = good[0].contact, next = Math.max(top * 0.4, good.find((g) => !same(g))?.contact ?? 0);
    for (const g of good) if (same(g) && g.contact > top * 0.7) g.keyed = Math.max(0, Math.min(1, (g.contact / next - 1.15) / 0.6)) * Math.min(1, top / 200);
    // A few turns for each spot, so the likely ones cannot crowd out the rest.
    const spots: Vec3[] = [], many: number[] = [];
    return good.filter((m) => {
      const at = mapPoint(m.matrix, mid);
      let k = spots.findIndex((o) => Math.hypot(...o.map((v, x) => v - at[x])) < wide);
      if (k < 0) k = spots.push(at) - 1;
      many[k] = (many[k] ?? 0) + 1;
      return many[k] <= 3;
    }).slice(0, 8);
  }

  private reliefAt(a: number, b: number, reach: number): Mate[] {
    const size = (i: number) => this.pts[i].each * this.pts[i].count, flip = size(a) < size(b);
    const read = (i: number, spots: number) => (this.reliefs[`${i}:${reach}:${spots}`] ??= (() => { const s = spread(this.pieces[i].mesh, Math.round(Math.max(600, Math.min(200000, (size(i) / (Math.PI * reach * reach)) * 130)))); return relief(s.p, s.n, s.count, reach, Math.min(spots, Math.ceil(size(i) / (reach * 0.35) ** 2))); })());
    const [x, y] = flip ? [b, a] : [a, b];
    const quick = (m: Mat4) => {
      const first = this.measure(x, y, m, 220, 1.2, 160);
      if (first.clash > 0.15 || !first.contact) return 0;
      const r = this.measure(x, y, m, 900, 1.2, 400);
      return r.clash > 0.12 ? 0 : r.contact * Math.max(0.1, 1 - 6 * r.clash) * (0.2 + Math.min(0.2, r.lock));
    };
    const good: Mate[] = [], from = imprints(read(x, 20000), read(y, 4000), reach, quick);
    const tried: Mat4[] = [], mid = this.pts[y].min.map((v, k) => (v + this.pts[y].max[k]) / 2) as Vec3, value = (at: Mat4) => { const m = this.measure(x, y, at, 1400, TOUCH, 700); return m.contact * Math.max(0.1, 1 - 8 * m.clash); };
    let best = 0;
    for (const f of from) {
      if (tried.length >= 16 || f.value < from[0].value * 0.3) break;
      // Starts this close together settle into the same place.
      if (tried.some((o) => near(o, f.matrix, this.pts[y], reach * 0.4))) continue;
      const at = mapPoint(f.matrix, mid);
      if (tried.filter((o) => Math.hypot(...mapPoint(o, mid).map((v, k) => v - at[k])) < reach * 2).length > 3) continue;
      tried.push(f.matrix);
      const rough = this.settle(x, y, f.matrix, 1.6, this.pts[y], true);
      if (value(rough) < best * 0.4) continue;
      const matrix = this.settle(x, y, rough), m = this.measure(x, y, matrix);
      best = Math.max(best, value(matrix));
      if (m.clash > 0.05 || m.contact < LEAST || good.some((g) => near(flip ? invRigid(g.matrix) : g.matrix, matrix, this.pts[y]))) continue;
      const contact = fit(m) * Math.min(1, 0.5 + m.lock / 0.2);
      // Two flat sides laid together are no imprint.
      if (contact > LEAST * 0.5) good.push({ a, b, matrix: flip ? invRigid(matrix) : matrix, contact, hint: 0, firm: m.lock > 0.07 });
    }
    return good;
  }

  /** Pieces that kept their design position except the height they were dropped by. */
  private slide(a: number, b: number): Mate | null {
    const ha = this.pieces[a].hints!.design!, hb = this.pieces[b].hints!.design!;
    const base = mulMat(invRigid(ha), hb), up = mapDir(invRigid(ha), [0, 0, 1]);
    const span = (i: number, h: Mat4) => {
      const { p, count } = this.pts[i];
      let lo = Infinity, hi = -Infinity;
      for (let k = 0; k < count; k += 7) { const z = h[2] * p[k * 3] + h[6] * p[k * 3 + 1] + h[10] * p[k * 3 + 2] + h[14]; lo = Math.min(lo, z); hi = Math.max(hi, z); }
      return [lo, hi];
    };
    const [la, ta] = span(a, ha), [lb, tb] = span(b, hb), found: { d: number; v: number }[] = [];
    const at = (d: number) => mulMat(moveBy(up.map((x) => x * d) as Vec3), base);
    for (let d = la - tb; d <= ta - lb; d += 1.5) {
      const m = this.measure(a, b, at(d), 1400, 1.6, 500);
      found.push({ d, v: m.clash > 0.03 ? 0 : m.contact });
    }
    if (!found.length) return null;
    found.sort((x, y) => y.v - x.v);
    const usual = found[found.length >> 1].v;
    let best: Mate | null = null;
    for (const { d, v } of found.slice(0, 6)) {
      if (v < Math.max(LEAST * 6, usual * 6)) break;
      const matrix = this.settle(a, b, at(d)), m = this.measure(a, b, matrix);
      // Real neighbors need no sideways nudge at all; anything else is luck.
      const moved = [12, 13, 14].map((i) => matrix[i] - base[i]) as Vec3, rise = dot(moved, up);
      const aside = Math.hypot(...moved.map((x, k) => x - up[k] * rise));
      if (aside < 0.35 && angle(matrix, base) < 0.01 && m.clash < 0.012 && m.contact > Math.max(LEAST * 6, best?.contact ?? 0)) best = { a, b, matrix, contact: m.contact, hint: 1, exact: true };
    }
    return best;
  }

  /** Mated surface of B on A, and the share of B's surface buried inside A (or A's in B, if worse). */
  private measure(a: number, b: number, m: Mat4, count = 7000, touch = TOUCH, look = 1800): Fitting {
    const key = `${a}:${b}:${count}:${m.map((x, i) => x.toFixed(i > 11 ? 2 : 4)).join()}`;
    const known = this.known.get(key);
    if (known) return known;
    const one = this.oneWay(a, b, m, count, touch), back = this.oneWay(b, a, invRigid(m), Math.min(count, look), touch);
    const r = { contact: one.contact, clash: Math.max(one.clash, back.clash), lock: one.lock };
    this.known.set(key, r);
    return r;
  }

  /** Many more points on a piece, made when a close call needs them. */
  private dense(i: number): Points {
    return (this.fine[i] ??= spread(this.pieces[i].mesh, 50000));
  }

  private closer(a: number, b: number, m: Mat4): Fitting {
    const one = this.oneWay(a, b, m, 50000, TOUCH, this.dense(b)), back = this.oneWay(b, a, invRigid(m), 12000, TOUCH, this.dense(a));
    return { contact: one.contact, clash: Math.max(one.clash, back.clash), lock: one.lock };
  }

  private oneWay(a: number, b: number, m: Mat4, count: number, touch: number, B: Points = this.pts[b]) {
    const A = this.pts[a], step = Math.max(1, Math.floor(B.count / count));
    let mated = 0, deep = 0, looked = 0, i = 0, xx = 0, yy = 0, zz = 0, xy = 0, xz = 0, yz = 0;
    for (let s = 0; s < B.count; s += step, i++) {
      const o = s * 3, x = B.p[o], y = B.p[o + 1], z = B.p[o + 2];
      const q: Vec3 = [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]];
      const checks = i % 4 === 0;
      if (checks) looked++;
      if (q[0] < A.min[0] - touch || q[1] < A.min[1] - touch || q[2] < A.min[2] - touch || q[0] > A.max[0] + touch || q[1] > A.max[1] + touch || q[2] > A.max[2] + touch) continue;
      const zone = A.zones.at(q[0], q[1], q[2]);
      if (zone) { if (zone === 2 && checks) deep++; continue; }
      const h = A.tree.closest(q[0], q[1], q[2], touch);
      if (!h && checks && A.tree.inside(q)) {
        deep += A.tree.closest(q[0], q[1], q[2], SUNK) ? 0.12 : 1;
      }
      if (h) {
        const n = B.n, t = h.tri * 3;
        const nx = m[0] * n[o] + m[4] * n[o + 1] + m[8] * n[o + 2], ny = m[1] * n[o] + m[5] * n[o + 1] + m[9] * n[o + 2], nz = m[2] * n[o] + m[6] * n[o + 1] + m[10] * n[o + 2];
        const facing = nx * A.tn[t] + ny * A.tn[t + 1] + nz * A.tn[t + 2];
        if (facing < -0.8) { mated++; xx += nx * nx; yy += ny * ny; zz += nz * nz; xy += nx * ny; xz += nx * nz; yz += ny * nz; }
        // Two surfaces running together the same way: the pieces are on top of each other.
        else if (checks && facing > 0.9 && A.tree.inside([q[0] - nx, q[1] - ny, q[2] - nz])) deep++;
      }
    }
    return { contact: mated * step * B.each, clash: looked ? deep / looked : 0, lock: mated ? held([xx, yy, zz, xy, xz, yz].map((v) => v / mated)) : 0 };
  }

  /** Nudge B so its surface rests against A's: pegs center in their sockets, faces meet. */
  private settle(a: number, b: number, start: Mat4, near = 0.8, B: Points = this.pts[b], rough = false): Mat4 {
    const A = this.pts[a], { min, max } = this.pts[b], size = Math.max(...max.map((v, k) => v - min[k])) / 2;
    let m = start;
    // Only the spots near the other piece matter, and those hardly change from one step to the next.
    let close: number[] = [];
    for (let pass = 0; pass < (rough ? 5 : 10); pass++) {
      const reach = pass < 4 ? near * 2 : near;
      const M = Array.from({ length: 6 }, () => new Array(7).fill(0)), c = mapPoint(m, min.map((v, k) => (v + max[k]) / 2) as Vec3);
      let used = 0;
      const step = B.count > 9000 ? (pass < 4 ? 11 : 5) : pass < 4 ? (rough ? 14 : 5) : rough ? 14 : 2, all = pass % 4 === 0, list = close;
      if (all) close = [];
      for (let k = 0; k < (all ? B.count : list.length); k += all ? step : 1) {
        const s = all ? k : list[k], o = s * 3, q = mapPoint(m, [B.p[o], B.p[o + 1], B.p[o + 2]]);
        if ([0, 1, 2].some((k) => q[k] < A.min[k] - reach || q[k] > A.max[k] + reach)) continue;
        const inside = A.zones.at(q[0], q[1], q[2]), h = inside ? null : A.tree.closest(q[0], q[1], q[2], all ? reach * 1.6 : reach);
        if (!h) continue;
        if (all) { close.push(s); if (Math.hypot(h.point[0] - q[0], h.point[1] - q[1], h.point[2] - q[2]) > reach) continue; }
        const n: Vec3 = [A.tn[h.tri * 3], A.tn[h.tri * 3 + 1], A.tn[h.tri * 3 + 2]];
        if (dot(mapDir(m, [B.n[o], B.n[o + 1], B.n[o + 2]]), n) > -0.9) continue;
        const arm = cross([(q[0] - c[0]) / size, (q[1] - c[1]) / size, (q[2] - c[2]) / size], n), row = [...n, ...arm];
        const d = (h.point[0] - q[0]) * n[0] + (h.point[1] - q[1]) * n[1] + (h.point[2] - q[2]) * n[2];
        for (let i = 0; i < 6; i++) { for (let k = 0; k < 6; k++) M[i][k] += row[i] * row[k]; M[i][6] += row[i] * d; }
        used++;
      }
      if (used < 8) break;
      // Directions nothing pushes in stay put; turns need more evidence than moves.
      for (let i = 0; i < 6; i++) M[i][i] += used * (i < 3 ? 0.01 : 0.02);
      const x = solve(M), turn = [x[3], x[4], x[5]].map((v) => v / size) as Vec3, by = Math.hypot(...turn);
      if (by > 1e-6) m = mulMat(turnAbout(turn.map((v) => v / by) as Vec3, Math.min(by, 0.05), c), m);
      m = mulMat(moveBy([x[0], x[1], x[2]]), m);
      if (Math.hypot(x[0], x[1], x[2]) < 0.005 && by * size < 0.005) break;
    }
    return m;
  }

  /** Two joints that put the pieces in all but the same place. */
  same(m: Mate, o: Mate): boolean {
    return m.a === o.a && m.b === o.b && near(m.matrix, o.matrix, this.pts[m.b], 2);
  }

  /** A small piece may have taken a spot early on that another one needs: let them trade places when the whole gains by it. */
  private improve(places: (Mat4 | null)[], used: Mate[], mates: Mate[], twins: boolean[][]): { places: (Mat4 | null)[]; used: Mate[] } {
    const n = places.length, area = (i: number) => this.pts[i].each * this.pts[i].count, whole = this.pieces.reduce((v, _, i) => v + area(i), 0);
    const between = (at: (Mat4 | null)[], a: number, b: number) => this.measure(a, b, mulMat(invRigid(at[a]!), at[b]!), 2400, TOUCH, 900);
    const total = (at: (Mat4 | null)[], links: Mate[]) => {
      let sum = 0;
      for (const m of links) sum += (mated(m) * (twins[m.a][m.b] ? 0.15 : 1) + bonus(m)) * trust(m.hint) * (m.exact ? 3 : 1);
      for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) if (at[a] && at[b] && !links.some((m) => m.a === a && m.b === b)) { const r = between(at, a, b); if (r.contact > LEAST * 0.5) sum += fit(r) * (twins[a][b] ? 0.15 : 1); }
      return sum;
    };
    /** What hangs on `f` when its link towards `from` is cut. */
    const branch = (links: Mate[], f: number, from: number) => {
      const came = new Map<number, Mate | null>([[from, null]]), queue = [from];
      for (const i of queue) for (const m of links) { const to = m.a === i ? m.b : m.b === i ? m.a : -1; if (to >= 0 && !came.has(to)) { came.set(to, m); queue.push(to); } }
      const cut = came.get(f), side = [f];
      if (!cut) return null;
      for (const i of side) for (const m of links) { const to = m.a === i ? m.b : m.b === i ? m.a : -1; if (m !== cut && to >= 0 && !side.includes(to)) side.push(to); }
      return { cut, side };
    };
    const move = (at: (Mat4 | null)[], links: Mate[], m: Mate, f: number) => {
      const from = f === m.a ? m.b : m.a, b = at[f] && at[from] ? branch(links, f, from) : null;
      if (!b || b.side.reduce((v, i) => v + area(i), 0) > whole * 0.1 || b.cut.exact) return null;
      const by = mulMat(mulMat(at[from]!, f === m.b ? m.matrix : invRigid(m.matrix)), invRigid(at[f]!)), next = at.slice();
      for (const i of b.side) next[i] = mulMat(by, at[i]!);
      const hit = next.flatMap((p, k) => (p && !b.side.includes(k) && b.side.some((i) => between(next, Math.min(i, k), Math.max(i, k)).clash > CLASH) ? [k] : []));
      return { places: next, used: [...links.filter((x) => x !== b.cut), m], cut: b.cut, hit };
    };
    const order = [...mates].sort((x, y) => worth(y) - worth(x));
    let now = { places, used }, score = total(places, used);
    for (let round = 0; round < 6; round++) {
      let found = false;
      for (const m of order) {
        if (found) break;
        if (now.used.includes(m)) continue;
        for (const f of [m.a, m.b]) {
          const one = move(now.places, now.used, m, f);
          if (!one || one.hit.length > 1 || worth(m) < worth(one.cut)) continue;
          let best: { places: (Mat4 | null)[]; used: Mate[] } | null = one.hit.length ? null : one, most = best ? total(one.places, one.used) : 0;
          const x = one.hit[0];
          if (x !== undefined) for (const o of order.filter((o) => o.a === x || o.b === x).slice(0, 24)) {
            const two = move(one.places, one.used, o, x);
            if (!two || two.hit.length) continue;
            const v = total(two.places, two.used);
            if (v > most) { best = two; most = v; }
          }
          if (best && most > score + 5) { now = { places: best.places, used: best.used }; score = most; found = true; break; }
        }
      }
      if (!found) break;
    }
    return now;
  }

  /** Beam search for the arrangement with the most mated surface. */
  private assemble(mates: Mate[]): PuzzleResult {
    interface State { places: (Mat4 | null)[]; used: Mate[]; score: number; count: number }
    const n = this.pieces.length;
    const area = (i: number) => this.pts[i].each * this.pts[i].count;
    const twins = this.pieces.map((_, i) => this.pieces.map((__, j) => i !== j && this.twins(i, j)));
    const linked = new Set(mates.flatMap((m) => [m.a, m.b]));
    let best: State = { places: new Array(n).fill(null), used: [], score: 0, count: 0 };
    const seeds = [...linked].sort((x, y) => area(y) - area(x)).slice(0, 2);
    for (const seed of seeds) {
      const first: State = { places: this.pieces.map((_, i) => (i === seed ? IDENTITY : null)), used: [], score: 0, count: 1 };
      let beam = [first];
      while (beam.length) {
        const next = new Map<string, State>();
        for (const s of beam) {
          if (s.score > best.score) best = s;
          const seen = new Set<string>();
          for (const m of mates) {
            const fresh = s.places[m.a] ? m.b : m.a, old = fresh === m.a ? m.b : m.a;
            if (s.places[fresh] || !s.places[old]) continue;
            const place = mulMat(s.places[old]!, fresh === m.b ? m.matrix : invRigid(m.matrix));
            // Several joints often lead to the same spot.
            const spot = fresh + ':' + [...mapPoint(place, this.pts[fresh].min), ...mapPoint(place, this.pts[fresh].max)].map((x) => Math.round(x * 2)).join();
            if (seen.has(spot)) continue;
            seen.add(spot);
            const against = (i: number) => (i < fresh ? mulMat(invRigid(s.places[i]!), place) : mulMat(invRigid(place), s.places[i]!));
            if (s.places.some((p, i) => p && i !== old && this.measure(Math.min(i, fresh), Math.max(i, fresh), against(i), 220, 1.2, 220).clash > 0.1)) continue;
            let gain = 0, ok = true;
            for (let i = 0; i < n && ok; i++) {
              if (!s.places[i]) continue;
              const [a, b] = i < fresh ? [i, fresh] : [fresh, i];
              const r = this.measure(a, b, against(i), 2400, TOUCH, 900);
              // The pair's own fit was already judged when it was found.
              if (i !== old && r.clash > CLASH) ok = false;
              if (i === old || r.contact > LEAST * 0.5) gain += (i === old ? mated(m) : fit(r)) * (twins[a][b] ? 0.15 : 1);
            }
            if (!ok) continue;
            const places = s.places.slice();
            places[fresh] = place;
            const state = { places, used: [...s.used, m], score: s.score + (gain + bonus(m)) * trust(m.hint) * (m.exact ? 3 : 1), count: s.count + 1 };
            const key = places.map((p) => (p ? p.slice(12, 15).map((x) => x.toFixed(0)).join() + p[0].toFixed(1) + p[5].toFixed(1) : '-')).join('|');
            const twin = next.get(key);
            if (!twin || twin.score < state.score) next.set(key, state);
          }
        }
        beam = [...next.values()].sort((x, y) => y.score - x.score).slice(0, 10);
      }
      if (best.count === n) break;
    }
    best = { ...best, ...this.improve(best.places, best.used, mates, twins) };
    return {
      places: best.places,
      mates: best.used.map((m) => ({ ...m, sure: m.exact || m.hint > 0.97 || (!!m.firm && !mates.some((o) => o !== m && o.a === m.a && o.b === m.b && worth(o) > worth(m) * 0.93 && !this.same(o, m))) })),
    };
  }
}

/** Smallest spread of the contact's directions: 0 for a flat or gently curved touch that can slide away, up to 1/3 for a peg in its socket. */
function held([a, b, c, d, e, f]: number[]): number {
  const t = (a + b + c) / 3, p = Math.sqrt(((a - t) ** 2 + (b - t) ** 2 + (c - t) ** 2 + 2 * (d * d + e * e + f * f)) / 6);
  if (p < 1e-9) return t;
  const [x, y, z, u, v, w] = [a - t, b - t, c - t, d, e, f].map((k) => k / p);
  const det = x * (y * z - w * w) - u * (u * z - w * v) + v * (u * w - y * v);
  return Math.max(0, t + 2 * p * Math.cos(Math.acos(Math.max(-1, Math.min(1, det / 2))) / 3 + (2 * Math.PI) / 3));
}

/** A ball or a peg that fits its socket is no coincidence, however small. */
const bonus = (m: Mate) => (m.ball ? Math.min(400, m.contact * 5) : (m.keyed ?? 0) ** 2 * 600 + (m.held ?? 0) * 2 * m.contact);
/** Mated surface, counted for less when it is mostly near misses. */
const mated = (m: Mate) => m.contact * (m.exact || m.ball || m.snug === undefined ? 1 : 0.5 + 0.5 * m.snug);
const worth = (m: Mate) => (mated(m) + bonus(m)) * trust(m.hint);

/** Makers turn pieces for printing, but a joint that lines up exactly the way the file has it is no accident. */
const trust = (hint: number) => 1 + 0.15 * hint + (hint > 0.97 ? 0.5 : 0);
/** Such joints may also be drawn deeper into each other, like a boot in a trouser leg. */
const allowed = (hint: number) => (hint > 0.97 ? 0.1 : CLASH);
interface Fitting { contact: number; clash: number; lock: number }
/** Mated surface, worth less the more the pieces run into each other, and little when they can slide off each other. */
const fit = (m: Fitting, sure = false) => m.contact * Math.max(0.1, 1 - 8 * m.clash) * (sure ? 1 : Math.max(0.15, Math.min(1, m.lock / 0.07)));

/** Angle between two turns, radians. */
function angle(m: Mat4, o: Mat4): number {
  let t = 0;
  for (const i of [0, 1, 2, 4, 5, 6, 8, 9, 10]) t += m[i] * o[i];
  return Math.acos(Math.max(-1, Math.min(1, (t - 1) / 2)));
}

/** Shortest turn that takes direction `from` onto `to`. */
function aim(from: Vec3, to: Vec3): Mat4 {
  const f = normalize(from), t = normalize(to), v = cross(f, t), c = dot(f, t), k = 1 / (1 + c);
  return [
    v[0] * v[0] * k + c, v[0] * v[1] * k + v[2], v[0] * v[2] * k - v[1], 0,
    v[1] * v[0] * k - v[2], v[1] * v[1] * k + c, v[1] * v[2] * k + v[0], 0,
    v[2] * v[0] * k + v[1], v[2] * v[1] * k - v[0], v[2] * v[2] * k + c, 0,
    0, 0, 0, 1,
  ];
}

/** Same placement to within half a millimeter anywhere on the piece. */
function near(m: Mat4, o: Mat4, s: Samples, far = 0.5): boolean {
  return [s.min, s.max, [s.min[0], s.max[1], s.min[2]] as Vec3].every((p) => {
    const q = mapPoint(m, p), r = mapPoint(o, p);
    return Math.hypot(q[0] - r[0], q[1] - r[1], q[2] - r[2]) < far;
  });
}

