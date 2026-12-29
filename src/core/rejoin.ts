import type { Manifold, ManifoldToplevel } from 'manifold-3d';
import { cross, dot, fromSolid, normalize, simplified, solidBounds, solidFromMesh, toSolid } from './geometry';
import { TriTree } from './bvh';
import { type FlatFace, type Fit, FaceFinder, combineFaces, fitFaces } from './flatFaces';
import type { ModelItem } from './loaders';
import { fillPockets } from './pockets';
import { IDENTITY, type Mat4, invRigid, mapPoint, moveBy, mulMat, turnAbout } from './mat';
import { CLEAR, followPictures } from './guide';
import type { RGBImage } from './imagePaint';
import { type Camera, type Crop, PictureJudge, dotted, readPicture } from './picture';
import { type Mate, type PlaceHints, type PuzzleCrew, PuzzleSolver } from './puzzle';
import { type TriMesh, type Vec3, computeBounds, pickTriangles, shellTriangles, splitShells, transformMesh, triAdjacency, triangleNormalsAndAreas } from './mesh';
import { FILLER, type FlatSeam, fillContact, fillFlatSeam, findContact, flatSeam, plugSlot, sharedRegion } from './seam';

/** Widest gap (lost layers) bridged between two matching flat faces, mm. */
const MAX_FLAT_GAP = 5;
/** Matches scoring below this are not used on their own. */
const MIN_SCORE = 0.72;
/** Parts from different files that share more of their volume than this were not placed on purpose. */
const SUNK = 0.35;
/** Play around a plug that was found by its shape is closed up to this wide, mm. */
const PLAY = 1.3;
/** More pieces than this take too long to try against each other. */
const PUZZLE_MAX = 30;

/** Pieces with more triangles than this are thinned out a hair before fusing. */
const DENSE = 100_000;

interface Piece {
  name: string;
  /** Pieces with the same group number were already positioned together in the file. */
  group: number;
  /** Which part of the file this came from; one part can hold several loose shells. */
  source: number;
  /** Which dropped file or object it came from. Pieces of one item keep their places relative to each other. */
  item: number;
  /** Where it starts out, before any matching. */
  home: Mat4;
  solid: Manifold;
  /** Smoothed copy for quick checks, made when needed. */
  light?: Manifold;
  mesh: TriMesh;
  volume: number;
  notes: string[];
  include: boolean;
  /** Chosen filament for the whole piece; undefined keeps its own colors. */
  slot?: number;
  matrix: Mat4;
  faces: FlatFace[];
  /** Cut faces divided by a slot or rail, as one outline each. */
  combined: FlatFace[];
  finder: FaceFinder;
  tree?: TriTree;
  hints?: PlaceHints;
}

/** Two pieces found to belong together, by their cut faces or (without faces) by the shape of plug and socket. */
interface Match { a: number; fa?: FlatFace; b: number; fb?: FlatFace; fits: Fit[]; pick: number; sure: boolean; hand: boolean }

interface Joint {
  id: number;
  a: number;
  b: number;
  /** Set for flat faces; curved contacts have none. */
  fa?: FlatFace;
  fb?: FlatFace;
  gap: number;
  area: number;
  at: Vec3;
  axis: Vec3;
  /** Volume the two pieces share, for parts drawn slightly into each other. */
  sunk?: number;
  match?: Match;
}

export interface PieceInfo {
  name: string;
  notes: string[];
  include: boolean;
  slot: number | null;
  painted: boolean;
  matrix: Mat4;
  /** False when nothing in the set connects to this piece. */
  connected: boolean;
  volume: number;
}

export interface JointInfo {
  id: number;
  a: number;
  b: number;
  flat: boolean;
  gap: number;
  area: number;
  at: Vec3;
  /** How the two pieces came to sit together. */
  how: 'placed' | 'matched' | 'hand';
  sure: boolean;
  /** Volume the two pieces share where they are drawn into each other, mm3. */
  sunk: number;
  /** Other turns that fit almost as well. */
  turns: number;
}

export interface RejoinState {
  pieces: PieceInfo[];
  joints: JointInfo[];
  palette: string[] | null;
  /** A picture moved pieces, and they can still be put back. */
  guided: boolean;
}

export type RejoinEdit =
  | { kind: 'include'; piece: number; on: boolean }
  | { kind: 'slot'; piece: number; slot: number | null }
  | { kind: 'gap'; joint: number; gap: number }
  | { kind: 'turn'; joint: number; degrees?: number }
  | { kind: 'reject'; joint: number }
  /** Join two pieces by the flat faces under two clicked points (each in its piece's own coordinates). */
  | { kind: 'mate'; a: number; pa: Vec3; b: number; pb: Vec3 }
  | { kind: 'restart' };

/** A picture of the finished model, and where in it to look. */
export interface Reference { image: RGBImage; crop?: Crop }

/** What comparing with a picture showed. */
export interface PictureReport {
  /** Whether the model could be recognized in the picture at all. */
  clear: boolean;
  /** How well it agrees, 0 to 1. */
  score: number;
  /** Where in the picture the model was found. */
  box: Crop;
  /** Where the picture was taken from, in the space the pieces are placed in. */
  camera: Camera;
  /** Pieces that went somewhere else because of the picture. */
  moved: number[];
  /** Joints the picture decided between equals. */
  settled: number;
}

export interface MergeReport {
  bodies: number;
  /** Seams that had an open gap, and the widest one. */
  gapsClosed: number;
  widestGap: number;
  /** Hidden cavities filled (old connector holes, trapped gaps), and larger hollows left alone. */
  cavitiesFilled: number;
  hollowsKept: number;
  crumbsRemoved: number;
  /** Bits that floated just off the model and got a short bridge. */
  tied: number;
  /** Small lumps in the file that touched nothing and were left out. */
  straysDropped: number;
  /** Lowest share of any flat seam that is solid all the way across (1 = fully fused). */
  weakest: number;
  /** Share of the pieces' volume that vanished because they sat inside one another. Near 0 for a real fit. */
  overlap: number;
  leftOut: string[];
}

/** Puts a model that arrived in pieces back together as one solid. */
export class RejoinSession {
  private wasm: ManifoldToplevel;
  private pieces: Piece[] = [];
  private joints: Joint[] = [];
  private matches: Match[] = [];
  private rejected = new Set<string>();
  private solver: PuzzleSolver | null = null;
  private refused: Mate[] = [];
  private palette: string[] | null = null;
  private nextId = 1;
  /** Curved gaps up to this wide are closed, mm. */
  private reach = 0.4;
  moved = false;
  /** Helpers that try pieces against each other side by side. */
  crew: PuzzleCrew | null = null;
  private before: { matrices: Mat4[]; include: boolean[]; matches: Match[] } | null = null;
  progress: (label: string) => void = () => {};

  constructor(wasm: ManifoldToplevel) {
    this.wasm = wasm;
  }

  /** Read pieces from one or more files, repairing each one by itself. `repaired` holds copies already fixed, one per item. */
  async open(items: ModelItem[], repaired?: Manifold[]): Promise<void> {
    let group = 0, source = 0;
    const lone = items.length === 1 && items[0].parts.length === 1;
    this.palette = items.find((i) => i.palette)?.palette ?? null;
    const total = items.reduce((n, i) => n + i.parts.length, 0);
    const crowd = (n: number) => { if (n > 60) throw new Error(`This has ${n} pieces. Up to 60 can be put together at a time.`); };
    crowd(total);
    let done = 0;
    for (const [n, item] of items.entries()) {
      // One object holding several loose shells: treat each shell as a piece.
      const from = this.pieces.length;
      const parts = lone ? splitShells(item.parts[0]).filter((s) => s.indices.length >= 12) : item.parts;
      for (let i = 0; i < parts.length; i++) {
        const name = lone ? `Piece ${i + 1}` : (item.parts.length > 1 && item.partNames?.[i]) || item.name;
        const ready = !lone && parts.length === 1 && parts[i].colors && repaired?.[n];
        if (!ready) this.progress(`Repairing ${name}${total > 1 ? ` (${++done} of ${total})` : ''}`);
        const mesh = parts[i];
        const colored: TriMesh = { ...mesh, colors: mesh.colors ?? new Uint8Array(mesh.indices.length / 3) };
        let fixed;
        try {
          fixed = ready ? { solid: ready.translate([0, 0, 0]), repaired: [] } : await toSolid(colored, item.negatives);
        } catch {
          throw new Error(`"${name}" is too damaged to repair.`);
        }
        if (fixed.solid.isEmpty() || fixed.solid.volume() < 0.01) { fixed.solid.delete(); continue; }
        source++;
        // A plate often saves several loose pieces as one object (a pair of horns, say), so each must be free to move.
        const loose = item.parts.length === 1 ? separate(this.wasm, fixed.solid) : [fixed.solid];
        loose.forEach((s, k) => this.add(loose.length > 1 ? `${name} ${k + 1}` : name, loose.length > 1 ? group++ : group, source, n, s, k ? [] : fixed.repaired, item.hints));
      }
      if (item.parts.length > 1) group = this.regroup(from, group);
      group++;
    }
    if (this.pieces.length < 2) throw new Error('There is only one piece here, so there is nothing to rejoin.');
    crowd(this.pieces.length);
    this.begin();
    if (this.scattered()) await this.solve().prepare(this.crew);
    this.finish();
  }

  /** Parts of one object belong together only where they touch: a pair of hands laid side by side is two pieces. */
  private regroup(from: number, group: number): number {
    const list = this.pieces.slice(from), left = new Set(list);
    let next = group;
    while (left.size) {
      const [first] = left, queue = [first];
      left.delete(first);
      while (queue.length) {
        const p = queue.pop()!;
        p.group = next;
        for (const q of [...left]) if (boxesMeet(p.solid, q.solid, 1.5) && p.solid.minGap(q.solid, 1.5) < 1.5) { left.delete(q); queue.push(q); }
      }
      next++;
    }
    return next - 1;
  }

  private add(name: string, group: number, source: number, item: number, solid: Manifold, notes: string[], hints?: PlaceHints) {
    const mesh = fromSolid(solid);
    const finder = new FaceFinder(mesh);
    const faces = finder.all(3);
    this.pieces.push({ hints, name, group, source, item, home: IDENTITY, solid, mesh, notes, volume: solid.volume(), include: true, matrix: IDENTITY, finder, faces, combined: combineFaces(this.wasm, faces) });
  }

  dispose() {
    for (const p of this.pieces) { p.solid.delete(); p.light?.delete(); }
    this.pieces = [];
    this.joints = [];
    this.matches = [];
  }

  meshes(): TriMesh[] {
    return this.pieces.map((p) => ({ positions: p.mesh.positions.slice(), indices: p.mesh.indices.slice(), colors: p.mesh.colors?.slice() }));
  }

  state(): RejoinState {
    const main = this.mainCluster();
    return {
      palette: this.palette,
      guided: !!this.before,
      pieces: this.pieces.map((p, i) => ({
        name: p.name, notes: p.notes, include: p.include, slot: p.slot ?? null, matrix: p.matrix, volume: p.volume,
        painted: new Set(p.mesh.colors).size > 1, connected: main.has(i),
      })),
      // One entry per pair of pieces, led by its biggest seam.
      joints: this.joints.filter((j) => !this.joints.some((o) => o !== j && o.a === j.a && o.b === j.b && (o.area > j.area || (o.area === j.area && o.id < j.id)))).map((j) => ({
        id: j.id, a: j.a, b: j.b, flat: !!j.fa, gap: j.gap, area: j.area, sunk: j.sunk ?? 0, at: j.at,
        how: j.match ? (j.match.hand ? 'hand' : 'matched') : 'placed',
        sure: j.match?.sure ?? true, turns: j.match?.fits.length ?? 1,
      })),
    };
  }

  edit(e: RejoinEdit): RejoinState {
    // From here on, putting things back would undo the person's own changes too.
    if (e.kind !== 'include' && e.kind !== 'slot') this.before = null;
    if (e.kind === 'include') this.pieces[e.piece].include = e.on;
    else if (e.kind === 'slot') this.pieces[e.piece].slot = e.slot ?? undefined;
    else if (e.kind === 'restart') { this.rejected.clear(); this.refused = []; this.matches = []; this.solveAll(); }
    else if (e.kind === 'mate') this.mate(e.a, e.pa, e.b, e.pb);
    else {
      const j = this.joints.find((x) => x.id === e.joint);
      if (!j) throw new Error('That joint is gone.');
      if (e.kind === 'reject') {
        if (!j.match) throw new Error('These pieces came placed this way in the file.');
        const m = j.match;
        if (m.fa) this.rejected.add(matchKey(m));
        else this.refused.push({ a: m.a, b: m.b, matrix: m.fits[m.pick].matrix, contact: 0, hint: 0 });
        this.matches = this.matches.filter((m) => m !== j.match && m.hand);
        this.solveAll();
      } else {
        const swing = this.sideOf(j);
        if (!swing) throw new Error('Those pieces are also held together elsewhere, so this joint cannot move alone.');
        let move: Mat4;
        if (e.kind === 'gap') move = moveBy(j.axis.map((x) => x * (e.gap - j.gap)) as Vec3);
        else if (e.degrees === undefined && j.match && j.match.fits.length > 1) {
          const m = j.match;
          m.pick = (m.pick + 1) % m.fits.length;
          move = mulMat(mulMat(this.pieces[m.a].matrix, m.fits[m.pick].matrix), invRigid(this.pieces[m.b].matrix));
          if (swing.has(m.a)) move = invRigid(move);
        } else move = turnAbout(j.axis, ((e.degrees ?? 90) * Math.PI) / 180, j.at);
        for (const i of swing) this.pieces[i].matrix = mulMat(move, this.pieces[i].matrix);
        this.findJoints();
      }
    }
    return this.state();
  }

  /** Compare with pictures of the finished model: move pieces that clearly sit differently in them. */
  follow(pictures: Reference[]): { state: RejoinState; reports: PictureReport[] } {
    this.progress('Comparing with your picture');
    const main = this.mainCluster(), n = this.pieces.length;
    const places = this.pieces.map((p, i) => (main.has(i) ? p.matrix : null));
    const between = (a: number, b: number) => mulMat(invRigid(this.pieces[a].matrix), this.pieces[b].matrix);
    // The joints holding it together now, without the ones that only happen to touch as well.
    const root = Array.from({ length: n }, (_, i) => i), find = (i: number): number => (root[i] === i ? i : (root[i] = find(root[i])));
    type Link = Mate & { sure: boolean; match?: Match };
    const used: Link[] = [], all: Link[] = [];
    for (const m of this.matches) if (main.has(m.a) && main.has(m.b) && find(m.a) !== find(m.b)) {
      root[find(m.a)] = find(m.b);
      const list = m.fits.map((f, k): Link => ({ a: m.a, b: m.b, matrix: k === m.pick ? between(m.a, m.b) : f.matrix, contact: f.score * 1000, hint: 0, exact: m.hand, sure: m.sure, match: m }));
      used.push(list[m.pick]);
      all.push(...list);
    }
    for (const j of [...this.joints].sort((x, y) => y.area - x.area)) if (main.has(j.a) && main.has(j.b) && find(j.a) !== find(j.b)) {
      root[find(j.a)] = find(j.b);
      used.push({ a: j.a, b: j.b, matrix: between(j.a, j.b), contact: 1, hint: 1, exact: true, sure: true });
    }
    const solver = this.solve();
    for (const m of solver.everyMate()) {
      const twin = used.find((u) => u.a === m.a && u.b === m.b && sameSpot(u.matrix, m.matrix));
      if (twin) Object.assign(twin, { contact: m.contact, hint: m.hint, ball: m.ball, keyed: m.keyed, held: m.held, snug: m.snug, exact: twin.exact || m.exact });
      else if (!all.some((u) => u.a === m.a && u.b === m.b && !used.includes(u) && sameSpot(u.matrix, m.matrix) && Object.assign(u, { contact: m.contact, hint: m.hint, ball: m.ball, keyed: m.keyed, held: m.held, snug: m.snug }))) all.push({ ...m, sure: false });
    }
    const allowed = all.filter((m) => !this.refused.some((r) => r.a === m.a && r.b === m.b && sameSpot(r.matrix, m.matrix)));
    const slots = this.pieces.map((p) => p.slot);
    const dots = dotted(this.pieces.map((p, i) => (slots[i] === undefined ? p.mesh : { ...p.mesh, colors: new Uint8Array(p.mesh.indices.length / 3).fill(slots[i]!) })));
    const looks = pictures.map((p) => readPicture(p.image, p.crop)), judges = looks.map((l) => new PictureJudge(l, dots, this.palette ?? []));
    const r = followPictures(judges, this.pieces.map((p) => p.volume), places, used, allowed, { clash: (a, b, m) => solver.clash(a, b, m), worth: (m) => solver.worth(m), same: (m, o) => solver.same(m, o) }, this.progress);
    if (r.moved.length || r.settled.length) {
      if (r.moved.length) this.before ??= { matrices: this.pieces.map((p) => p.matrix), include: this.pieces.map((p) => p.include), matches: this.matches.map((m) => ({ ...m })) };
      r.places.forEach((m, i) => { if (m) { this.pieces[i].matrix = m; if (r.moved.includes(i)) this.pieces[i].include = true; } });
      this.matches = (r.mates as Link[]).flatMap((m): Match[] => {
        if (m.match || !m.exact) {
          const old = m.match, sure = m.sure || r.settled.includes(m) || !used.includes(m);
          if (old) { old.pick = Math.max(0, old.fits.findIndex((f) => sameSpot(f.matrix, m.matrix))); old.sure = sure; return [old]; }
          const others = solver.options(m.a, m.b).filter((o) => !sameSpot(o.matrix, m.matrix));
          return [{ a: m.a, b: m.b, fits: [m, ...others].map((o) => ({ matrix: o.matrix, score: 1, overlap: 1, lost: 0 })), pick: 0, sure, hand: false }];
        }
        return [];
      });
      if (r.moved.length) this.moved = true;
      this.findJoints();
    }
    return {
      state: this.state(),
      reports: r.views.map((v, k) => ({ clear: v.score >= CLEAR, score: v.score, box: looks[k].box, camera: v.camera, moved: r.moved, settled: r.settled.length })),
    };
  }

  /** Put the pieces back the way they were before any picture moved them. */
  unfollow(): RejoinState {
    const { before } = this;
    if (before) {
      this.pieces.forEach((p, i) => { p.matrix = before.matrices[i]; p.include = before.include[i]; });
      this.matches = before.matches;
      this.before = null;
      this.findJoints();
    }
    return this.state();
  }

  /** Pieces on the B side of a joint, or null when the two sides are also linked another way. */
  private sideOf(j: Joint): Set<number> | null {
    const side = new Set([j.b]);
    const queue = [j.b];
    while (queue.length) {
      const p = queue.pop()!;
      const visit = (o: number) => { if (!side.has(o)) { side.add(o); queue.push(o); } };
      for (const k of this.joints) {
        if ((k.a === j.a && k.b === j.b) || (k.a === j.b && k.b === j.a)) continue;
        if (k.a === p) visit(k.b); else if (k.b === p) visit(k.a);
      }
      this.pieces.forEach((q, i) => { if (q.group === this.pieces[p].group) visit(i); });
    }
    return side.has(j.a) ? null : side;
  }

  // ---------- working out how the pieces fit ----------

  private solveAll() {
    this.begin();
    this.finish();
  }

  /** Several groups left that the straight cuts could not place. */
  private scattered() {
    return this.clusters().length > 1 && this.pieces.length <= PUZZLE_MAX;
  }

  private begin() {
    this.progress('Checking how the pieces fit together');
    this.spreadOut();
    for (const p of this.pieces) p.matrix = p.home;
    this.moved = false;
    this.findJoints();
    // Hand-made joints first, then matches found by shape.
    for (const m of this.matches) this.apply(m);
    if (this.matches.length) this.findJoints();
    if (this.clusters().length > 1) this.matchFaces();
  }

  private finish() {
    if (this.scattered()) this.puzzle();
    // Small pieces that belong nowhere are almost always loose connector pins.
    const biggest = Math.max(...this.pieces.map((p) => p.volume));
    const main = this.mainCluster(), along: number[] = [];
    // A loose shell nothing connects to keeps its place next to the rest of its own part.
    this.pieces.forEach((p, i) => {
      if (main.has(i) || p.matrix !== p.home) return;
      const kin = this.pieces.find((q, k) => main.has(k) && (q.source === p.source || (q.item === p.item && q.matrix === q.home)));
      if (kin) { p.matrix = kin.matrix; along.push(i); }
    });
    this.pieces.forEach((p, i) => { p.include = main.has(i) || p.volume > biggest * 0.03; });
    if (this.moved || this.pieces.every((p, i) => !p.include || main.has(i))) this.settle([...main], along);
  }

  /** Straight cuts first: big flat faces with the same outline, even with some height lost between them. */
  private matchFaces() {
    this.progress('Matching cut faces');
    let misses = 0;
    for (const m of this.candidates()) {
      const label = this.clusterOf();
      if (label[m.a] === label[m.b]) continue;
      if (this.matches.some((x) => x.fa && (x.fa === m.fa || x.fb === m.fb || x.fa === m.fb || x.fb === m.fa))) continue;
      // Skip turns that would push one part through another.
      if (!this.seat(m, label)) { if (++misses > 40) break; continue; }
      this.apply(m);
      this.matches.push(m);
      this.findJoints();
    }
  }

  /** The turn that stands the assembled model the way it was designed, as most of its pieces remember it. */
  private upright(places: (Mat4 | null)[]): Mat4 | null {
    const votes: { turn: Mat4; weight: number }[] = [];
    places.forEach((m, i) => {
      const { hints, volume } = this.pieces[i];
      for (const h of m ? [hints?.assembly, hints?.design] : []) {
        if (!h) continue;
        const turn = mulMat(h, invRigid(m!));
        turn[12] = turn[13] = turn[14] = 0;
        const same = votes.find((v) => [0, 1, 2, 4, 5, 6, 8, 9, 10].every((k) => Math.abs(v.turn[k] - turn[k]) < 0.05));
        if (same) same.weight += volume ** (2 / 3); else votes.push({ turn, weight: volume ** (2 / 3) });
      }
    });
    votes.sort((x, y) => y.weight - x.weight);
    return votes[0]?.turn ?? null;
  }

  /** Soles and other flat undersides show how a model stands: turn it when it clearly rests on something better than now. */
  private settle(ids: number[], along: number[]) {
    const meshes = ids.map((i) => transformMesh(fromSolid(this.light(i)), this.pieces[i].matrix));
    const points: Vec3[] = [];
    for (const m of meshes) for (let v = 0; v < m.positions.length; v += 3) points.push([m.positions[v], m.positions[v + 1], m.positions[v + 2]]);
    const shell = this.wasm.Manifold.hull(points), hull = fromSolid(shell);
    shell.delete();
    const corner = (m: TriMesh, t: number, k: number): Vec3 => { const v = m.indices[t * 3 + k] * 3; return [m.positions[v], m.positions[v + 1], m.positions[v + 2]]; };
    const face = (m: TriMesh, t: number) => {
      const [a, b, c] = [0, 1, 2].map((k) => corner(m, t, k)), n = cross([b[0] - a[0], b[1] - a[1], b[2] - a[2]], [c[0] - a[0], c[1] - a[1], c[2] - a[2]]), long = Math.hypot(...n);
      return { n: normalize(n), at: a, area: long / 2 };
    };
    const planes: { n: Vec3; d: number; area: number }[] = [{ n: [0, 0, -1], d: points.reduce((m, p) => Math.max(m, -p[2]), -Infinity), area: 0 }];
    for (let t = 0; t < hull.indices.length / 3; t++) {
      const { n, at, area } = face(hull, t);
      if (!(area > 0)) continue;
      const same = planes.find((p) => dot(p.n, n) > 0.9995);
      if (same) same.area += area; else planes.push({ n, d: dot(n, at), area });
    }
    const all = planes.reduce((sum, p) => sum + p.area, 0);
    const [now, ...rest] = planes, tries = [now, ...rest.sort((a, b) => b.area - a.area).slice(0, 24)], touch = tries.map(() => 0);
    for (const m of meshes) for (let t = 0; t < m.indices.length / 3; t++) {
      const { n, area } = face(m, t);
      tries.forEach((p, i) => { if (dot(n, p.n) > 0.996 && [0, 1, 2].every((k) => dot(p.n, corner(m, t, k)) > p.d - 0.5)) touch[i] += area; });
    }
    const best = touch.indexOf(Math.max(...touch)), pick = tries[best];
    if (!best || touch[best] < Math.max(pick.area * 0.25, all * 0.01) || touch[best] < touch[0] * 4) return;
    const down = pick.n, u = normalize(Math.abs(down[0]) < 0.9 ? cross(down, [1, 0, 0]) : cross(down, [0, 1, 0])), up = down.map((v) => -v) as Vec3, w = cross(up, u);
    const turn: Mat4 = [u[0], w[0], up[0], 0, u[1], w[1], up[1], 0, u[2], w[2], up[2], 0, 0, 0, 0, 1];
    for (const i of [...ids, ...along]) this.pieces[i].matrix = mulMat(turn, this.pieces[i].matrix);
    this.findJoints();
  }

  private solve(): PuzzleSolver {
    this.solver ??= new PuzzleSolver(this.wasm, this.pieces.map((p, i) => {
      return { mesh: fromSolid(this.light(i)), faces: p.faces, hints: p.hints, group: p.group, item: p.item };
    }));
    this.solver.progress = this.progress;
    return this.solver;
  }

  /** Pegs, sockets, ball joints and curved seams: try the pieces against each other like a puzzle. */
  private puzzle() {
    const hand = this.matches.filter((m) => m.hand);
    const fixed = hand.map((m): Mate => (m.a < m.b
      ? { a: m.a, b: m.b, matrix: m.fits[m.pick].matrix, contact: 1, hint: 1 }
      : { a: m.b, b: m.a, matrix: invRigid(m.fits[m.pick].matrix), contact: 1, hint: 1 }));
    const { places, mates } = this.solve().solve(this.refused, fixed);
    const size = (ids: number[]) => ids.reduce((sum, i) => sum + this.pieces[i].volume, 0);
    const placed = places.flatMap((p, i) => (p ? [i] : [])), before = [...this.mainCluster()];
    // Straight cuts that already hold more of the model together win.
    if (placed.length < 2 || placed.length < before.length || (placed.length === before.length && size(placed) <= size(before) * 1.001)) return;
    const anchor = placed.reduce((m, i) => (this.pieces[i].volume > this.pieces[m].volume ? i : m));
    const base = this.upright(places) ?? mulMat(this.pieces[anchor].home, invRigid(places[anchor]!));
    for (const p of this.pieces) p.matrix = p.home;
    for (const i of placed) this.pieces[i].matrix = mulMat(base, places[i]!);
    this.moved = true;
    this.matches = [...hand, ...mates.filter((m) => this.pieces[m.a].group !== this.pieces[m.b].group && !hand.some((h) => (h.a === m.a && h.b === m.b) || (h.a === m.b && h.b === m.a))).map((m): Match => {
      const others = this.solver!.options(m.a, m.b).filter((o) => o.matrix !== m.matrix);
      return { a: m.a, b: m.b, fits: [m, ...others].map((o) => ({ matrix: o.matrix, score: 1, overlap: 1, lost: 0 })), pick: 0, sure: m.sure, hand: false };
    })];
    this.findJoints();
    // Straight cuts may still add what the puzzle left over.
    if (this.clusters().length > 1) this.matchFaces();
  }

  /**
   * Loose files are often each saved at the origin, so they sit inside one another.
   * Touching means nothing then: line them up side by side and go by their shapes.
   */
  private spreadOut() {
    const items = [...new Set(this.pieces.map((p) => p.item))];
    const biggest = Math.max(...this.pieces.map((p) => p.volume));
    const total = this.pieces.reduce((sum, p) => sum + p.volume, 0);
    let shared = 0, clash = false;
    this.pieces.forEach((p, i) => this.pieces.slice(i + 1).forEach((q) => {
      if (p.item === q.item || !boxesMeet(p.solid, q.solid, 0)) return;
      const both = overlapVolume(p.solid, q.solid), small = Math.min(p.volume, q.volume);
      shared += both;
      // Assembled parts may sink into each other a little, and a pin drawn inside its body is fine.
      if (small > biggest * 0.03 && both > small * SUNK) clash = true;
    }));
    clash ||= shared > total * 0.04;
    if (!clash) return;
    let x = -Infinity;
    for (const item of items) {
      const mine = this.pieces.filter((p) => p.item === item);
      const boxes = mine.map((p) => p.solid.boundingBox());
      const low = Math.min(...boxes.map((b) => b.min[0])), high = Math.max(...boxes.map((b) => b.max[0]));
      const shift = x === -Infinity ? 0 : x + 20 - low;
      for (const p of mine) p.home = shift ? moveBy([shift, 0, 0]) : IDENTITY;
      x = high + shift;
    }
  }

  private candidates(): Match[] {
    const label = this.clusterOf();
    const found: Match[] = [];
    for (let a = 0; a < this.pieces.length; a++) {
      for (let b = a + 1; b < this.pieces.length; b++) {
        if (label[a] === label[b]) continue;
        for (const fa of matchable(this.pieces[a])) {
          if (fa.area < 20) continue;
          if (fa.crisp < 0.6) continue;
          for (const fb of matchable(this.pieces[b])) {
            if (fb.area < 20) continue;
            if (fb.crisp < 0.6) continue;
            const m: Match = { a, fa, b, fb, fits: [], pick: 0, sure: true, hand: false };
            if (this.rejected.has(matchKey(m))) continue;
            const fits = fitFaces(this.wasm, fa, fb).filter((f) => f.score >= MIN_SCORE);
            if (!fits.length) continue;
            // Rails, slots and split-up cut faces: the right position makes other faces meet too.
            for (const f of fits) f.score += 0.2 * Math.min(1, this.alsoMeeting(m, f) / fa.area);
            fits.sort((x, y) => y.score - x.score);
            m.fits = fits.filter((f) => f.score > fits[0].score - 0.2);
            m.sure = fits[0].score > 0.85 && !m.fits.some((f, i) => i > 0 && f.score > fits[0].score - 0.04 && !this.sameLook(m, m.fits[0], f));
            found.push(m);
          }
        }
      }
    }
    // Big seams outrank small ones when both fit well: they are harder to match by luck.
    const largest = Math.max(1, ...found.map((m) => m.fa!.area));
    const rank = (m: Match) => m.fits[0].score + 0.1 * Math.sqrt(m.fa!.area / largest);
    found.sort((x, y) => rank(y) - rank(x));
    for (const m of found) {
      const rival = found.some((o) => o !== m && (o.fa === m.fa || o.fb === m.fb || o.fa === m.fb || o.fb === m.fa) && o.fits[0].score > m.fits[0].score - 0.04);
      if (rival) m.sure = false;
    }
    return found;
  }

  /** True when two turns give the same result because one of the pieces is symmetric (a round leg, say). */
  private sameLook(m: Match, f: Fit, g: Fit): boolean {
    const still = (i: number, turn: Mat4) => {
      const p = this.pieces[i].mesh.positions, tree = this.tree(i);
      const step = 3 * Math.max(1, Math.floor(p.length / 3 / 150));
      for (let v = 0; v < p.length; v += step) {
        const q = mapPoint(turn, [p[v], p[v + 1], p[v + 2]]);
        if (!tree.closest(q[0], q[1], q[2], 0.3)) return false;
      }
      return true;
    };
    return still(m.b, mulMat(invRigid(g.matrix), f.matrix)) || still(m.a, mulMat(g.matrix, invRigid(f.matrix)));
  }

  /** Area of other flat faces that come together when a match is applied. */
  private alsoMeeting(m: Match, f: Fit): number {
    let area = 0;
    for (const fa of this.pieces[m.a].faces) {
      if (fa === m.fa) continue;
      for (const fb of this.pieces[m.b].faces) {
        if (fb === m.fb) continue;
        const s = flatSeam(this.wasm, fa, IDENTITY, fb, f.matrix, 0.5);
        if (s && s.alike > 0.7) area += s.shared;
      }
    }
    return area;
  }

  private apply(m: Match) {
    const label = this.clusterOf();
    const inB = this.pieces.flatMap((_, i) => (label[i] === label[m.b] ? [i] : []));
    const inA = this.pieces.flatMap((_, i) => (label[i] === label[m.a] ? [i] : []));
    if (label[m.a] === label[m.b]) return;
    const weight = (l: number[]) => l.reduce((s, i) => s + this.pieces[i].volume, 0);
    let move = mulMat(mulMat(this.pieces[m.a].matrix, m.fits[m.pick].matrix), invRigid(this.pieces[m.b].matrix));
    let side = inB;
    // Move the lighter side so the main body keeps its position.
    if (weight(inB) > weight(inA)) { move = invRigid(move); side = inA; }
    for (const i of side) this.pieces[i].matrix = mulMat(move, this.pieces[i].matrix);
    this.moved = true;
  }

  /**
   * Pick the first turn that doesn't push one part through another. Rails and
   * slots have clearance, so if touching faces make others overlap, back the
   * part off a little and settle it on whichever faces meet first.
   */
  private seat(m: Match, label: number[]): boolean {
    for (let i = 0; i < Math.min(4, m.fits.length); i++) {
      const fit = m.fits[i];
      for (const back of [0, 0.25, 0.5]) {
        const n = m.fa!.normal;
        const lifted: Fit = { ...fit, matrix: mulMat(moveBy(n.map((x) => x * back) as Vec3), fit.matrix) };
        m.fits[i] = lifted;
        if (this.collides(m, i, label)) { m.fits[i] = fit; continue; }
        if (back) {
          let low = Infinity;
          for (const fa of this.pieces[m.a].faces) {
            if (dot(fa.normal, n) < 0.999) continue;
            for (const fb of this.pieces[m.b].faces) { const s = flatSeam(this.wasm, fa, IDENTITY, fb, lifted.matrix, 0.6); if (s) low = Math.min(low, s.gap); }
          }
          if (Number.isFinite(low)) m.fits[i] = { ...fit, matrix: mulMat(moveBy(n.map((x) => -x * low) as Vec3), lifted.matrix) };
        }
        m.pick = i;
        return true;
      }
    }
    return false;
  }

  /** The piece with fine detail smoothed away: enough to see whether two pieces run into each other. */
  private light(i: number): Manifold {
    const p = this.pieces[i];
    return (p.light ??= simplified(p.solid, 0.03));
  }

  private collides(m: Match, pick: number, label: number[]): boolean {
    const move = mulMat(mulMat(this.pieces[m.a].matrix, m.fits[pick].matrix), invRigid(this.pieces[m.b].matrix));
    const place = (i: number, extra?: Mat4) => this.light(i).transform((extra ? mulMat(extra, this.pieces[i].matrix) : this.pieces[i].matrix) as never);
    for (let b = 0; b < this.pieces.length; b++) {
      if (label[b] !== label[m.b]) continue;
      const sb = place(b, move);
      for (let a = 0; a < this.pieces.length; a++) {
        if (label[a] !== label[m.a]) continue;
        const sa = place(a);
        const hit = boxesMeet(sa, sb, 0) ? overlapVolume(sa, sb) : 0;
        sa.delete();
        if (hit > Math.min(0.04 * Math.min(this.pieces[a].volume, this.pieces[b].volume), Math.max(1, m.fa!.area * 0.1))) { sb.delete(); return true; }
      }
      sb.delete();
    }
    return false;
  }

  private mate(a: number, pa: Vec3, b: number, pb: Vec3) {
    if (a === b) throw new Error('Pick faces on two different pieces.');
    const label = this.clusterOf();
    if (label[a] === label[b]) throw new Error('Those pieces are already joined. Separate them first.');
    const face = (i: number, at: Vec3) => {
      const p = this.pieces[i];
      const tri = this.tree(i).closest(at[0], at[1], at[2])!.tri;
      const known = p.faces.find((f) => f.tris.includes(tri));
      const f = known ?? p.finder.at(tri);
      if (!f || f.area < 1) throw new Error('Pick a flat cut face on each piece.');
      return f;
    };
    const fa = face(a, pa), fb = face(b, pb);
    const fits = fitFaces(this.wasm, fa, fb, true);
    if (!fits.length) throw new Error('Those two faces could not be lined up.');
    const m: Match = { a, fa, b, fb, fits, pick: 0, sure: true, hand: true };
    this.apply(m);
    this.matches.push(m);
    this.pieces[a].include = this.pieces[b].include = true;
    this.findJoints();
  }

  private tree(i: number): TriTree {
    return (this.pieces[i].tree ??= new TriTree(this.pieces[i].mesh));
  }

  /** B's mesh and tree stay put; A is moved into B's coordinates. */
  private contact(a: number, b: number, reach = this.reach) {
    const rel = mulMat(invRigid(this.pieces[b].matrix), this.pieces[a].matrix);
    return findContact(transformMesh(this.pieces[a].mesh, rel), this.pieces[b].mesh, this.tree(b), reach);
  }

  /** Find every place where pieces meet in their current positions. */
  private findJoints() {
    const old = new Map(this.joints.map((j) => [`${j.a}:${j.b}:${j.fa ? this.pieces[j.a].faces.indexOf(j.fa) : 'c'}:${j.fb ? this.pieces[j.b].faces.indexOf(j.fb) : 'c'}`, j.id]));
    const joints: Joint[] = [];
    const push = (j: Omit<Joint, 'id'>) => {
      const key = `${j.a}:${j.b}:${j.fa ? this.pieces[j.a].faces.indexOf(j.fa) : 'c'}:${j.fb ? this.pieces[j.b].faces.indexOf(j.fb) : 'c'}`;
      joints.push({ ...j, id: old.get(key) ?? this.nextId++ });
    };
    const placed = this.pieces.map((p) => p.solid.transform(p.matrix as never));
    for (let a = 0; a < this.pieces.length; a++) {
      for (let b = a + 1; b < this.pieces.length; b++) {
        if (!boxesMeet(placed[a], placed[b], MAX_FLAT_GAP)) continue;
        const pa = this.pieces[a], pb = this.pieces[b];
        const match = this.matches.find((m) => (m.a === a && m.b === b) || (m.a === b && m.b === a));
        const seams = this.flatSeams(a, b, match);
        for (const { fa, fb, seam } of seams) {
          push({ a, b, fa, fb, gap: seam.gap, area: seam.shared, at: seam.frame.center, axis: seam.frame.normal, match });
        }
        const plug = match && !match.fa;
        if (seams.length || !boxesMeet(placed[a], placed[b], plug ? PLAY : this.reach)) continue;
        // No flat faces meet: look for curved contact, or pieces that overlap on purpose (inlays).
        const shared = overlapVolume(placed[a], placed[b]);
        const small = Math.min(pa.volume, pb.volume);
        // Files saved with every part at the origin overlap by accident; that is not a joint.
        if (!plug && pa.group !== pb.group && shared > small * SUNK) continue;
        const c = this.contact(a, b, plug ? PLAY : this.reach);
        if (!plug && !c && shared < 0.01) continue;
        const box = solidBounds(placed[a]), other = solidBounds(placed[b]);
        const at = [0, 1, 2].map((k) => (Math.max(box.min[k], other.min[k]) + Math.min(box.max[k], other.max[k])) / 2) as Vec3;
        push({ a, b, gap: c?.gap ?? 0, area: c?.area ?? 0, at, axis: [0, 0, 1], sunk: shared, match });
      }
    }
    for (const s of placed) s.delete();
    this.joints = joints;
  }

  private flatSeams(a: number, b: number, match?: Match): { fa: FlatFace; fb: FlatFace; seam: FlatSeam }[] {
    const pa = this.pieces[a], pb = this.pieces[b];
    const out: { fa: FlatFace; fb: FlatFace; seam: FlatSeam }[] = [];
    // A hand-picked face may be too small to be in the usual list.
    const extra = (p: Piece, f?: FlatFace) => (f && !p.faces.includes(f) ? [...p.faces, f] : p.faces);
    const mine = match?.fa && (match.a === a ? [match.fa, match.fb] : [match.fb, match.fa]);
    for (const fa of extra(pa, mine?.[0])) {
      for (const fb of extra(pb, mine?.[1])) {
        const seam = flatSeam(this.wasm, fa, pa.matrix, fb, pb.matrix, MAX_FLAT_GAP);
        if (seam) out.push({ fa, fb, seam });
      }
    }
    // The nearest partner wins: the far side of a thin tab is not a seam, and neither is a gap another piece fills.
    const filled = (s: (typeof out)[number]) => s.seam.gap > 0.5 && this.pieces.some((c, k) => {
      if (k === a || k === b) return false;
      const spot = (f: number) => { const { center, normal } = s.seam.frame; return mapPoint(invRigid(c.matrix), center.map((x, q) => x + normal[q] * s.seam.gap * f) as Vec3); };
      const holds = [0.25, 0.5, 0.75].filter((f) => this.tree(k).inside(spot(f))).length;
      return holds >= 2 || c.faces.some((f) => f.area > s.seam.shared * 0.5 && Math.abs(flatSeam(this.wasm, s.fa, pa.matrix, f, c.matrix, 0.3)?.shared ?? 0) > s.seam.shared * 0.5);
    });
    return out.filter((s) => !filled(s)).filter((s) => !out.some((o) => o !== s && (o.fa === s.fa || o.fb === s.fb) && Math.abs(o.seam.gap) < Math.abs(s.seam.gap) - 0.3 && o.seam.shared > s.seam.shared * 0.5));
  }

  private clusterOf(): number[] {
    const parent = this.pieces.map((_, i) => i);
    const root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i])));
    const byGroup = new Map<number, number>();
    this.pieces.forEach((p, i) => { const g = byGroup.get(p.group); if (g === undefined) byGroup.set(p.group, i); else parent[root(i)] = root(g); });
    for (const j of this.joints) parent[root(j.a)] = root(j.b);
    return this.pieces.map((_, i) => root(i));
  }

  private clusters(): number[][] {
    const map = new Map<number, number[]>();
    this.clusterOf().forEach((r, i) => { const l = map.get(r); if (l) l.push(i); else map.set(r, [i]); });
    return [...map.values()];
  }

  private mainCluster(): Set<number> {
    const weight = (l: number[]) => l.reduce((s, i) => s + this.pieces[i].volume, 0);
    return new Set(this.clusters().sort((x, y) => weight(y) - weight(x))[0]);
  }

  // ---------- making one solid ----------

  /** Fuse the included pieces into one solid, closing gaps and leftover connector holes. */
  merge(opts: { reach: number }): { solid: Manifold; report: MergeReport } {
    const { wasm } = this;
    this.reach = Math.max(0.05, opts.reach);
    const use = this.pieces.map((p) => p.include);
    if (use.filter(Boolean).length < 2) throw new Error('Keep at least two pieces to rejoin.');
    const parts: Manifold[] = [];
    this.pieces.forEach((p, i) => {
      if (!use[i]) return;
      const colors = p.slot !== undefined ? new Uint8Array(p.mesh.indices.length / 3).fill(p.slot) : p.mesh.colors!.slice();
      // Cut faces end up inside; if a sliver shows at the edge it should take the outside color.
      for (const j of this.joints) {
        const f = j.a === i ? j.fa : j.b === i ? j.fb : undefined;
        if (f && j.area > f.area * 0.8) for (const t of f.tris) colors[t] = FILLER;
      }
      const s = solidFromMesh(wasm, { ...p.mesh, colors });
      // Sculpts come far finer than any nozzle: drop what is under a hundredth of a millimeter.
      // Only now, because thinning can tear up the cut faces the matching depends on.
      const fine = colors.length > DENSE ? s.simplify(0.01) : s;
      parts.push(fine.transform(p.matrix as never));
      if (fine !== s) fine.delete();
      s.delete();
    });
    const seams: FlatSeam[] = [];
    let gapsClosed = 0, widestGap = 0;
    this.progress('Closing the seams');
    for (let a = 0; a < this.pieces.length; a++) {
      for (let b = a + 1; b < this.pieces.length; b++) {
        if (!use[a] || !use[b] || !this.near(a, b, MAX_FLAT_GAP)) continue;
        const match = this.matches.find((m) => (m.a === a && m.b === b) || (m.a === b && m.b === a));
        for (const { seam } of this.flatSeams(a, b, match)) {
          seams.push(seam);
          const f = fillFlatSeam(wasm, seam);
          if (f) parts.push(f);
          if (seam.gap > 0.01) { gapsClosed++; widestGap = Math.max(widestGap, seam.gap); }
        }
        // Slots that run out to the surface would leave a notch there.
        for (const [i, k] of [[a, b], [b, a]]) {
          for (const whole of this.pieces[i].combined) {
            if (!matchable(this.pieces[k]).some((f) => (flatSeam(wasm, whole, this.pieces[i].matrix, f, this.pieces[k].matrix, 0.6)?.alike ?? 0) > 0.8)) continue;
            const plug = plugSlot(wasm, this.pieces[i].solid, whole, this.pieces[i].faces);
            if (plug) { parts.push(plug.transform(this.pieces[i].matrix as never)); plug.delete(); }
          }
        }
        // Everything else that faces across a small gap: curved cuts, connector walls, inlays.
        const reach = match && !match.fa ? Math.max(PLAY, this.reach) : this.reach;
        if (!this.near(a, b, reach)) continue;
        const c = this.contact(a, b, reach);
        const f = c && fillContact(wasm, c);
        if (f) {
          parts.push(f.transform(this.pieces[b].matrix as never));
          f.delete();
          if (c.gap > 0.01 && c.area > 5) { gapsClosed++; widestGap = Math.max(widestGap, c.gap); }
        }
      }
    }
    this.progress('Fusing into one piece');
    const total = this.pieces.reduce((sum, p, i) => sum + (use[i] ? p.volume : 0), 0);
    let solid = wasm.Manifold.union(parts);
    const overlap = Math.max(0, 1 - solid.volume() / total);
    for (const p of parts) p.delete();
    let mesh = fromSolid(solid);
    // A ball in a roomy socket leaves a hollow behind a thin slit.
    const plugs = this.matches.filter((m) => !m.fa && use[m.a] && use[m.b]).map((m) => {
      const [A, B] = [m.a, m.b].map((i) => computeBounds(transformMesh(this.pieces[i].mesh, this.pieces[i].matrix).positions));
      return { min: A.min.map((v, k) => Math.max(v, B.min[k])) as Vec3, max: A.max.map((v, k) => Math.min(v, B.max[k])) as Vec3 };
    });
    const pockets = fillPockets(wasm, mesh, plugs);
    if (pockets.length) {
      const filled = wasm.Manifold.union([solid, ...pockets]);
      for (const p of pockets) p.delete();
      solid.delete();
      solid = filled;
      mesh = fromSolid(solid);
    }
    solid.delete();
    this.progress('Clearing old connector holes');
    // Sort the result's shells: real bodies, hidden cavities, hollows worth keeping, and crumbs.
    const shells = shellTriangles(mesh).map((tris) => ({ tris, volume: shellVolume(mesh, tris) }));
    const main = shells.reduce((m, s) => (s.volume > m.volume ? s : m));
    const keep = [main];
    let bodies = 1, hollowsKept = 0, cavitiesFilled = 0, crumbsRemoved = 0;
    for (const s of shells) {
      if (s === main || Math.abs(s.volume) < 0.01) continue;
      if (s.volume < 0) {
        // Connector pockets and trapped gaps are small; a big void is a hollow model.
        if (-s.volume > 3000 && -s.volume > main.volume * 0.015) { hollowsKept++; keep.push(s); } else cavitiesFilled++;
      } else if (s.volume < Math.min(0.5, main.volume * 1e-4)) crumbsRemoved++;
      else { bodies++; keep.push(s); }
    }
    if (bodies > 1) {
      // Something loose inside a cavity (a forgotten pin) is swallowed when the cavity is filled.
      const skin = new TriTree(pickTriangles(mesh, main.tris));
      for (const s of keep.slice(1)) {
        const v = mesh.indices[s.tris[0] * 3] * 3;
        if (s.volume > 0 && !hollowsKept && skin.inside([mesh.positions[v], mesh.positions[v + 1], mesh.positions[v + 2]])) { keep.splice(keep.indexOf(s), 1); bodies--; }
      }
    }
    if (keep.length < shells.length) {
      const tris: number[] = [];
      for (const s of keep) for (const t of s.tris) tris.push(t);
      mesh = pickTriangles(mesh, tris);
    }
    // A bit that floats just off the model (makers miss them) would print in thin air: tie it on.
    let tied = 0, straysDropped = 0;
    if (bodies > 1) {
      const all = shellTriangles(mesh), skin = new TriTree(pickTriangles(mesh, all.reduce((m, t) => (shellVolume(mesh, t) > shellVolume(mesh, m) ? t : m)))), ties: Manifold[] = [], strays = new Set<number>();
      for (const tris of all) {
        const v = shellVolume(mesh, tris);
        if (v < 0.01 || v > main.volume * 0.05) continue;
        const tie = strut(wasm, mesh, tris, v, skin);
        if (tie) ties.push(tie);
        // Too far off to bridge: a stray lump in the maker's file, unless it is a whole piece of its own.
        else if (v < main.volume * 0.01 && !this.pieces.some((p) => Math.abs(p.volume - v) < v * 0.05)) { for (const t of tris) strays.add(t); straysDropped++; }
      }
      if (strays.size) {
        mesh = pickTriangles(mesh, Array.from({ length: mesh.indices.length / 3 }, (_, t) => t).filter((t) => !strays.has(t)));
        bodies -= straysDropped;
      }
      if (ties.length) {
        const whole = solidFromMesh(wasm, mesh), one = wasm.Manifold.union([whole, ...ties]);
        mesh = fromSolid(one);
        tied = ties.length;
        bodies -= tied;
        for (const x of [whole, one, ...ties]) x.delete();
      }
    }
    // Seam filler takes the color of the surface around it.
    if (mesh.colors) blendFiller(mesh);
    solid = solidFromMesh(wasm, mesh);
    if (solid.status() !== 'NoError') throw new Error('The pieces could not be fused into a clean solid.');
    this.progress('Checking that the seams are solid');
    const weakest = seams.reduce((w, s) => Math.min(w, this.fused(solid, s)), 1);
    return {
      solid,
      report: { bodies, gapsClosed, widestGap, cavitiesFilled, hollowsKept, crumbsRemoved, tied, straysDropped, weakest, overlap, leftOut: this.pieces.filter((_, i) => !use[i]).map((p) => p.name) },
    };
  }

  /** The pieces that stay out of the fused model, standing the way the file had them, in the color picked for them. */
  loose(): { name: string; solid: Manifold }[] {
    return this.pieces.filter((p) => !p.include).map((p) => ({
      name: p.name,
      solid: p.slot === undefined ? p.solid.translate([0, 0, 0]) : solidFromMesh(this.wasm, { ...p.mesh, colors: new Uint8Array(p.mesh.indices.length / 3).fill(p.slot) }),
    }));
  }

  private near(a: number, b: number, pad: number): boolean {
    const A = this.pieces[a].solid.transform(this.pieces[a].matrix as never), B = this.pieces[b].solid.transform(this.pieces[b].matrix as never);
    const r = boxesMeet(A, B, pad);
    A.delete(); B.delete();
    return r;
  }

  /** Share of a flat seam that is solid when the result is sliced through the middle of the old gap. */
  private fused(solid: Manifold, s: FlatSeam): number {
    const { center: c, u, v, normal: n } = s.frame;
    const toFace: Mat4 = [u[0], v[0], n[0], 0, u[1], v[1], n[1], 0, u[2], v[2], n[2], 0, -dot(u, c), -dot(v, c), -dot(n, c), 1];
    const local = solid.transform(toFace as never);
    const slice = local.slice(Math.max(0, s.gap) / 2);
    const region = sharedRegion(this.wasm, s);
    const both = slice.intersect(region);
    const share = both.area() / Math.max(1e-6, region.area());
    local.delete(); slice.delete(); region.delete(); both.delete();
    return Math.min(1, share);
  }
}

/** Break a solid into its separate bodies; bits under 1% stay with the biggest one. Takes over the solid. */
function separate(wasm: ManifoldToplevel, solid: Manifold): Manifold[] {
  const shells = solid.decompose();
  const biggest = Math.max(...shells.map((s) => s.volume()));
  const main = shells.filter((s) => s.volume() > Math.max(50, biggest * 0.01));
  // Hollow models have inner shells; telling which body owns which is not worth the risk.
  if (main.length < 2 || main.length > 30 || shells.some((s) => s.volume() < -50)) {
    for (const s of shells) s.delete();
    return [solid];
  }
  const at = main.findIndex((s) => s.volume() === biggest);
  const rest = shells.filter((s) => !main.includes(s));
  const out = main.map((s, i) => (i === at && rest.length ? wasm.Manifold.compose([s, ...rest]) : s));
  if (rest.length) main[at].delete();
  for (const s of rest) s.delete();
  solid.delete();
  return out;
}

const matchable = (p: Piece) => [...p.combined, ...p.faces];

const matchKey = (m: Match) => [`${m.a}@${m.fa!.center.map((x) => x.toFixed(2))}`, `${m.b}@${m.fb!.center.map((x) => x.toFixed(2))}`].sort().join('|');

function shellVolume(m: TriMesh, tris: number[]): number {
  const p = m.positions, o = m.indices[tris[0] * 3] * 3;
  const at = (t: number, k: number): Vec3 => { const v = m.indices[t * 3 + k] * 3; return [p[v] - p[o], p[v + 1] - p[o + 1], p[v + 2] - p[o + 2]]; };
  let sum = 0;
  for (const t of tris) {
    const a = at(t, 0), b = at(t, 1), c = at(t, 2);
    sum += a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
  }
  return sum / 6;
}

/** A short round bridge from a floating bit to the nearest spot on the main body, or null when it is too far away. */
function strut(wasm: ManifoldToplevel, m: TriMesh, tris: number[], volume: number, skin: TriTree): Manifold | null {
  let best: { from: Vec3; to: Vec3; gap: number } | null = null;
  for (const t of tris) for (let k = 0; k < 3; k++) {
    const v = m.indices[t * 3 + k] * 3, from: Vec3 = [m.positions[v], m.positions[v + 1], m.positions[v + 2]];
    const hit = skin.closest(from[0], from[1], from[2], best?.gap ?? 4);
    if (hit && (!best || hit.dist < best.gap)) best = { from, to: hit.point as Vec3, gap: hit.dist };
  }
  if (!best) return null;
  const r = Math.max(0.8, Math.min(3, Math.cbrt(volume) * 0.25)), mid = best.from.map((x, k) => (x + best!.to[k]) / 2) as Vec3;
  const way = best.from.map((x, k) => x - best!.to[k]) as Vec3, long = Math.hypot(...way);
  // Reach into both sides so it holds.
  const rod = wasm.Manifold.cylinder(long + 2 * r, r, r, 20, true), painted = fromSolid(rod);
  rod.delete();
  const plain = solidFromMesh(wasm, { ...painted, colors: new Uint8Array(painted.indices.length / 3).fill(FILLER) });
  const n = long > 1e-4 ? (way.map((x) => x / long) as Vec3) : ([0, 0, 1] as Vec3);
  const u = normalize(Math.abs(n[2]) < 0.9 ? cross([0, 0, 1], n) : cross([1, 0, 0], n)), w = cross(n, u);
  const out = plain.transform([...u, 0, ...w, 0, ...n, 0, ...mid, 1] as never);
  plain.delete();
  return out;
}

function boxesMeet(a: Manifold, b: Manifold, pad: number): boolean {
  const p = a.boundingBox(), q = b.boundingBox();
  return [0, 1, 2].every((k) => p.min[k] <= q.max[k] + pad && q.min[k] <= p.max[k] + pad);
}

function overlapVolume(a: Manifold, b: Manifold): number {
  const both = a.intersect(b);
  const v = both.volume();
  both.delete();
  return v;
}

/** Spread neighboring colors over seam filler, one ring of triangles at a time from both sides. */
function blendFiller(m: TriMesh) {
  const colors = m.colors!;
  const adj = triAdjacency(m);
  let front: number[] = [];
  const spread = (t: number, out: number[]) => {
    for (let e = 0; e < 3; e++) {
      const o = adj[t * 3 + e];
      if (o >= 0 && colors[o] === FILLER) { colors[o] = colors[t]; out.push(o); }
    }
  };
  for (let t = 0; t < colors.length; t++) if (colors[t] !== FILLER) spread(t, front);
  while (front.length) {
    const next: number[] = [];
    for (const t of front) spread(t, next);
    front = next;
  }
  for (let t = 0; t < colors.length; t++) if (colors[t] === FILLER) colors[t] = 0;
}

/**
 * Which way the finished model should face down: the flat side that leaves the
 * least overhang. Returns the outward normal, or null to leave it as it is.
 */
export function bestBottom(mesh: TriMesh): Vec3 | null {
  const { normals, areas } = triangleNormalsAndAreas(mesh);
  const cost = (d: Vec3) => {
    let low = -Infinity;
    const p = mesh.positions;
    for (let i = 0; i < p.length; i += 3) low = Math.max(low, p[i] * d[0] + p[i + 1] * d[1] + p[i + 2] * d[2]);
    let over = 0, rest = 0;
    for (let t = 0; t < areas.length; t++) {
      const f = normals[t * 3] * d[0] + normals[t * 3 + 1] * d[1] + normals[t * 3 + 2] * d[2];
      if (f < 0.7) continue;
      const v = mesh.indices[t * 3] * 3;
      if (p[v] * d[0] + p[v + 1] * d[1] + p[v + 2] * d[2] > low - 0.3) rest += areas[t]; else over += areas[t];
    }
    return over + (rest < 50 ? 1e6 : 0) - rest * 0.25;
  };
  const down: Vec3 = [0, 0, -1];
  const now = cost(down);
  let best = now, pick: Vec3 | null = null;
  for (const f of new FaceFinder(mesh).all(50, 12)) {
    const c = cost(f.normal);
    if (c < best) { best = c; pick = f.normal; }
  }
  // Only turn it for a clear gain.
  return pick && (now > 5e5 || best < now - 0.1 * Math.abs(now)) ? pick : null;
}

/** Two placements that look the same to the eye. */
const sameSpot = (m: Mat4, o: Mat4) => m.every((v, k) => Math.abs(v - o[k]) < (k > 11 ? 0.6 : 0.03));
