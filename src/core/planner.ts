import type { Manifold } from 'manifold-3d';
import { fromSolid, getKernel, toSolid } from './geometry';
import type { FileSettings, ModelItem, SupportGuide } from './loaders';
import type { TriMesh, Vec3 } from './mesh';
import { PRINTERS, type PrinterProfile } from './printers';
import { type PackItem, type PackResult, pack } from './pack';
import { type Part, type Pose, bestFit, colorBorder, findPoses, footprint, measure, preparePart, room } from './pose';
import { type PlateEstimate, type PrintSettings, STANDARD, estimatePlate } from './estimate';
import { type Rot, UPRIGHT, mulRot, spin, turnPositions } from './layers';
import { type ProjectObject, writeProject } from './project3mf';
import { puzzleCrew } from './puzzleCrew';
import { type MergeReport, type RejoinState, RejoinSession, bestBottom } from './rejoin';
import { rotationBetween } from './orient';
import { buildParts } from './pipeline';
import { DEFAULT_CONNECTOR } from './connectors';
import { PRESETS, completePlan } from './smartcut';

/** What the person cares about most. Changes the ranking only, never the plans themselves. */
export type Goal = 'balanced' | 'time' | 'waste' | 'seams' | 'size';
export const GOALS: { id: Goal; label: string; blurb: string }[] = [
  { id: 'balanced', label: 'Balanced', blurb: 'Time, filament, glue-ups and size together' },
  { id: 'time', label: 'Fastest', blurb: 'Fewest hours on the printer' },
  { id: 'waste', label: 'Least waste', blurb: 'Least purge and support' },
  { id: 'seams', label: 'No seams', blurb: 'Fewest pieces to glue' },
  { id: 'size', label: 'Full size', blurb: 'Never shrink the model' },
];

export type PlanKind = 'asis' | 'turned' | 'colors' | 'whole' | 'smaller' | 'recut';

export interface PlacedPiece { part: number; rot: Rot; yaw: number; plate: number; x: number; y: number; steady: number; asMade: boolean; size: Vec3 }

export interface PlatePlan extends PlateEstimate { slots: number[] }

export interface Totals { hours: number; model: number; support: number; waste: number; swaps: number; plates: number; seams: number }

export interface PrintPlan {
  id: string;
  kind: PlanKind;
  printer: string;
  title: string;
  /** What to do, in one line. */
  summary: string;
  why: string[];
  cautions: string[];
  /** Which set of parts it prints: as they came, rejoined, or cut for this printer. */
  set: string;
  scale: number;
  pieces: PlacedPiece[];
  towers: ([number, number] | null)[];
  plates: PlatePlan[];
  totals: Totals;
}

/** A piece ready to draw: centered on its spot, base at zero. */
export interface PieceView { name: string; plate: number; x: number; y: number; mesh: TriMesh; slot: number }

export interface ModelSummary {
  name: string;
  /** Pieces the files hold. */
  pieces: { name: string; triangles: number; size: Vec3; colors: number[] }[];
  palette: string[];
  /** The printer the project was made for, when it says so. */
  madeFor?: string;
  /** Whether the pieces belong together, and how far putting them together has come. */
  rejoin: { state: 'whole' | 'apart' | 'kit' | 'none' | 'found' | 'joined'; note: string; seams: number };
  locked: boolean;
  notes: string[];
}

interface PartSet { id: string; parts: Part[]; /** Glue joints needed after printing. */ seams: number; notes: string[] }

/** Most filaments a project can use on each printer before colors have to be merged. */
export const COLOR_LIMIT: Record<string, number> = { 'bambu-p2s': 16, 'bambu-x2d': 16, 'bambu-h2c': 7, 'bambu-h3c': 9, 'snapmaker-u1': 4 };

const TURNS = [0, 90, 45, 135];
const bits = (n: number) => { let c = 0; for (; n; n &= n - 1) c++; return c; };
const slotsOf = (mask: number) => Array.from({ length: 32 }, (_, i) => i).filter((i) => mask & (1 << i));
const plural = (n: number, one: string, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;

/** Works out how to print a model, whole or in pieces, on a given printer. */
export class Planner {
  progress: (label: string) => void = () => {};
  palette: string[] = ['#D0D0D0'];
  private files: PartSet = { id: 'files', parts: [], seams: 0, notes: [] };
  private whole: PartSet | null = null;
  private wholeSolid: Manifold | null = null;
  /** The fused model together with the pieces that were left out of it. */
  private beside: PartSet | null = null;
  private solids: Manifold[] = [];
  private source: ModelItem[] = [];
  private session: RejoinSession | null = null;
  private cuts = new Map<string, PartSet | null>();
  /** Parts with close colors merged, for printers that can't hold them all. */
  private merged = new Map<string, Part>();
  private made: { plate: number }[] = [];
  private settings: FileSettings = {};
  private print: PrintSettings = STANDARD;
  private h = 0.2;
  private name = 'Model';
  summary: ModelSummary | null = null;

  /** Read the pieces and repair them. */
  async open(items: ModelItem[], name: string): Promise<ModelSummary> {
    this.dispose();
    this.name = name;
    this.palette = items.find((i) => i.palette)?.palette?.slice(0, 32) ?? ['#D0D0D0'];
    this.settings = items.find((i) => i.settings)?.settings ?? {};
    const lh = this.settings.layerHeight;
    this.h = lh && lh >= 0.08 && lh <= 0.28 ? lh : 0.2;
    this.print = { walls: this.settings.walls ?? 2, infill: this.settings.infill ?? 15, supports: true };
    const notes: string[] = [];
    const parts: Part[] = [], sources: number[] = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      this.progress(`Checking ${it.name}${items.length > 1 ? ` (${i + 1} of ${items.length})` : ''}`);
      const { solid, repaired } = await toSolid(it.parts, it.negatives);
      const part = preparePart(it.name, solid, it.parts[0]?.colors?.[0] ?? 0);
      if (it.bands) part.bands = it.bands;
      if (it.guides) part.guides = it.guides;
      if (repaired.length) notes.push(`${it.name}: ${repaired.join(', ')}.`);
      parts.push(part); sources.push(i);
      this.solids.push(solid);
      this.made.push({ plate: it.plate ?? 0 });
    }
    this.files = { id: 'files', parts, seams: 0, notes: [] };
    const locked = parts.some((p) => p.bands);
    let rejoin: ModelSummary['rejoin'] = { state: 'whole', note: 'It came in one piece.', seams: 0 };
    if (locked) {
      rejoin = { state: 'none', note: 'Its colors change at set heights, so it stays exactly as the file has it.', seams: 0 };
    } else if (items.length > 1) rejoin = { state: 'apart', note: 'It came in pieces.', seams: 0 };
    this.source = items;
    this.summary = {
      name, palette: this.palette, madeFor: this.settings.printer, rejoin, locked, notes,
      pieces: parts.map((p) => ({ name: p.name, triangles: p.mesh.indices.length / 3, size: boxOf(p.hull), colors: p.bands ? [...new Set(p.bands.map((b) => b.slot))] : p.mesh.colors ? [...new Set(p.mesh.colors)] : [p.slot] })),
    };
    return this.summary;
  }

  /**
   * Work out how the pieces go together. Null when they do not belong together, unless `force` asks for the
   * arrangement anyway. Nothing is fused yet, so it can be looked at and corrected first.
   */
  async assemble(force = false): Promise<RejoinState | null> {
    const sum = this.summary, parts = this.files.parts;
    if (!sum) throw new Error('Drop a model first.');
    if (parts.length < 2 || sum.locked) return null;
    this.session?.dispose();
    this.session = null;
    const say = (state: ModelSummary['rejoin']['state'], note: string) => { sum.rejoin = { state, note, seams: 0 }; return null; };
    if (!force && looksLikeKit(parts)) return say('kit', 'Several pieces are identical, so this looks like a set, not one split model.');
    const session = new RejoinSession(await getKernel());
    session.crew = puzzleCrew;
    session.progress = this.progress;
    try {
      await session.open(this.source, this.solids);
    } catch (e) {
      session.dispose();
      return say('none', e instanceof Error ? e.message : 'The pieces could not be compared.');
    }
    const st = session.state();
    // Parts that only brush against each other on the plate are neighbors, not a split model.
    const real = st.joints.some((j) => (j.how === 'matched' ? j.sure : !session.moved && (j.sunk >= 5 || j.area >= 0.08 * Math.min(st.pieces[j.a].volume, st.pieces[j.b].volume) ** (2 / 3))));
    if (!real && !force) {
      session.dispose();
      return say('none', 'The pieces do not fit into each other, so this looks like separate objects.');
    }
    // Pieces that belong nowhere start out left aside.
    st.pieces.forEach((p, i) => { if (!p.connected && p.include && !force) session.edit({ kind: 'include', piece: i, on: false }); });
    this.session = session;
    const n = st.pieces.filter((p) => p.connected).length;
    sum.rejoin = { state: 'found', note: n === st.pieces.length ? `All ${n} pieces fit together.` : `${n} of ${st.pieces.length} pieces fit together.`, seams: n - 1 };
    this.files.seams = n - 1;
    return session.state();
  }

  /** The pieces as they are being put together. */
  get puzzle(): RejoinSession {
    if (!this.session) throw new Error('Nothing is being put together.');
    return this.session;
  }

  /** Fuse the pieces that are switched on into one solid; the rest print beside it. */
  async fuse(palette = this.palette, reach = 0.4): Promise<MergeReport> {
    const { state, solid, report } = { state: this.puzzle.state(), ...this.puzzle.merge({ reach }) };
    const used = state.pieces.filter((p) => p.include).length;
    if (report.bodies > 1 || report.weakest < 0.6) {
      solid.delete();
      throw new Error(report.bodies > 1 ? 'Some pieces do not touch the rest. Join them by hand, or leave them out.' : 'One joint is too thin to hold. Look over the joints marked in yellow.');
    }
    this.palette = palette;
    const bottom = this.puzzle.moved ? bestBottom(fromSolid(solid)) : null;
    let up = solid;
    if (bottom) { up = solid.transform(rotationBetween(bottom, [0, 0, -1]) as never); solid.delete(); }
    this.wholeSolid?.delete();
    this.wholeSolid = up;
    this.progress('Measuring the whole model');
    const extra: string[] = [];
    if (report.gapsClosed) extra.push(`Closed ${plural(report.gapsClosed, 'gap')} up to ${report.widestGap.toFixed(1)} mm wide.`);
    if (report.cavitiesFilled) extra.push(`Filled ${plural(report.cavitiesFilled, 'hidden hole')} inside the joints.`);
    if (report.straysDropped) extra.push(`Left out ${plural(report.straysDropped, 'loose lump')} in the file that touched nothing.`);
    if (report.tied) extra.push(`Tied on ${plural(report.tied, 'bit')} that floated in the air.`);
    this.whole = { id: 'whole', parts: [preparePart(this.name, up, 0)], seams: 0, notes: extra };
    const loose = this.puzzle.loose();
    this.beside = loose.length ? { id: 'whole+', parts: [...this.whole.parts, ...loose.map((l) => preparePart(l.name, l.solid, 0))], seams: 0, notes: extra } : null;
    for (const l of loose) l.solid.delete();
    this.cuts.clear();
    this.merged.clear();
    this.summary!.palette = palette;
    this.summary!.rejoin = { state: 'joined', note: `${used} pieces fused into one solid body.${used < state.pieces.length ? ` ${state.pieces.length - used} left out.` : ''}`, seams: used - 1 };
    return report;
  }

  /** The fused model on one printer: full size when it fits, or as big as it goes. `loose` adds the pieces that were left out. */
  wholePlan(printer: PrinterProfile, loose = true): PrintPlan | null {
    if (!this.whole) return null;
    const set = this.fitColors(this.whole, printer);
    this.progress(`Fitting it on the ${printer.name}`);
    // A figure belongs on its feet: only turn it when that saves a lot or makes it a good deal bigger.
    const best = this.arrange(printer, set, 'whole') ?? this.shrink(printer, set), stand = this.standing(printer, set);
    const plan = stand && best && stand.scale >= best.scale * 0.72 && score(stand, 'balanced') < Math.max(score(best, 'balanced') * 1.3, score(best, 'balanced') + 4) ? stand : best ?? stand;
    if (plan && loose && this.beside) {
      const all = this.fitColors(this.beside, printer);
      const poses = all.parts.map((p, i): Pose => {
        const rot = i ? UPRIGHT : plan.pieces[0].rot;
        return { ...measure(p, rot, this.h, plan.scale), rot, asMade: rot === UPRIGHT, steady: 1, cost: 0 };
      });
      const both = this.lay(printer, all, poses, plan.kind, plan.scale);
      if (both) return this.explain([both], printer)[0];
    }
    return plan && this.explain([plan], printer)[0];
  }

  /** Every sensible way to print the model on one printer, unranked. The file's own way comes first. */
  async plans(printer: PrinterProfile): Promise<PrintPlan[]> {
    if (!this.summary) throw new Error('Drop a model first.');
    const whole = this.whole && this.fitColors(this.whole, printer);
    const out: PrintPlan[] = [];
    const add = (p: PrintPlan | null) => { if (p) out.push(p); };
    this.progress(`${printer.name}: measuring the model as it came`);
    add(this.asMade(printer));
    if (this.summary.locked) return this.explain(out, printer);
    const files = this.fitColors(this.files, printer), single = files.parts.length === 1;
    this.progress(`${printer.name}: turning ${single ? 'the model' : 'the pieces'} every way`);
    add(this.arrange(printer, files, 'turned'));
    if (!single) add(this.arrange(printer, files, 'colors'));
    if (whole) {
      this.progress(`${printer.name}: trying it as one piece`);
      add(this.arrange(printer, whole, 'whole'));
    }
    const target = whole ?? files;
    if (!out.some((p) => p.set === target.id && p.scale === 1 && p.plates.length === 1 && p.kind !== 'asis')) {
      this.progress(`${printer.name}: finding the biggest size that fits`);
      add(this.shrink(printer, target));
    }
    const cut = await this.recut(printer);
    if (cut) add(this.arrange(printer, this.fitColors(cut, printer), 'recut'));
    return this.explain(out, printer);
  }

  /** Exactly the way the file has it, when it fits. */
  private asMade(printer: PrinterProfile): PrintPlan | null {
    const set = this.fitColors(this.files, printer), parts = set.parts;
    const poses: Pose[] = [];
    for (const p of parts) {
      const colors = p.mesh.colors || p.bands ? 2 : 1;
      if (bestFit(p.hull, UPRIGHT, room(printer, colors)).scale < 1) return null;
      const m = measure(p, UPRIGHT, this.h);
      poses.push({ ...m, rot: UPRIGHT, asMade: true, steady: 1, cost: 0 });
    }
    // Keep the file's own plates when each one still fits; otherwise spread the pieces out again.
    const plates = this.made.map((m) => m.plate);
    return this.lay(printer, set, poses, 'asis', 1, plates, true) ?? this.lay(printer, set, poses, 'asis', 1, plates) ?? this.lay(printer, set, poses, 'asis', 1);
  }

  /** Best stance for every part, then nested onto as few plates as possible. */
  private arrange(printer: PrinterProfile, set: PartSet, kind: PlanKind): PrintPlan | null {
    const options = set.parts.map((p) => findPoses(p, printer, this.palette, this.print, this.h));
    if (options.some((o) => !o.length)) return null;
    let groups: number[] | undefined;
    if (kind === 'colors') {
      const mask = options.map((o) => this.mask(o[0]));
      const kinds = [...new Set(mask)];
      if (kinds.length < 2 || kinds.length > 6) return null;
      groups = mask.map((m) => kinds.indexOf(m));
    }
    const pick = options.map((o) => o[0]);
    let best = this.lay(printer, set, pick, kind, 1, groups);
    if (!best) {
      // The favorite stance may leave no room for the prime tower: try the others, one part at a time.
      for (let i = 0; i < options.length && !best; i++) for (const alt of options[i].slice(1)) {
        const next = pick.slice(); next[i] = alt;
        best = this.lay(printer, set, next, kind, 1, groups);
        if (best) { pick[i] = alt; break; }
      }
      if (!best) return null;
    }
    // Parts on one plate share layers and color changes, so the best stance alone is not always best together.
    if (options.length <= 12 && options.length > 1) for (let i = 0; i < options.length; i++) for (const alt of options[i]) {
      if (alt === pick[i]) continue;
      const next = pick.slice(); next[i] = alt;
      const p = this.lay(printer, set, next, kind, 1, groups);
      if (p && score(p, 'balanced') < score(best, 'balanced') * 0.98) { best = p; pick[i] = alt; }
    }
    return best;
  }

  /** The fused model the way it stands in the picture, as big as fits. */
  private standing(printer: PrinterProfile, set: PartSet): PrintPlan | null {
    const part = set.parts[0], colors = bits(this.mask(measure(part, UPRIGHT, this.h, 1, true)));
    const at = (k: number) => {
      const poses: Pose[] = [{ ...measure(part, UPRIGHT, this.h, k), rot: UPRIGHT, asMade: true, steady: 1, cost: 0 }];
      return this.lay(printer, set, poses, k < 1 ? 'smaller' : 'whole', k);
    };
    let k = Math.min(1, Math.floor(bestFit(part.hull, UPRIGHT, room(printer, colors)).scale * 100) / 100);
    for (let i = 0; i < 12 && k >= 0.3; i++, k = Math.floor(k * 96) / 100) {
      if (!this.fits(printer, set, [UPRIGHT], k, colors)) continue;
      const p = at(k);
      if (p) return p;
    }
    return null;
  }

  /** Biggest size at which everything goes on one plate, prime tower included. */
  private shrink(printer: PrinterProfile, set: PartSet): PrintPlan | null {
    if (set.parts.length > 12) return null;
    const colors = bits(set.parts.reduce((m, p) => m | this.mask(measure(p, UPRIGHT, this.h, 1, true)), 0));
    const space = room(printer, colors);
    // Rank stances by the size they allow first and by time second.
    const stances = set.parts.map((p) => {
      const all = [{ rot: UPRIGHT as Rot }, ...findPoses(p, printer, this.palette, this.print, this.h, { scale: 0.2, colors, keep: 40 })];
      const fits = all.map(({ rot }) => ({ rot, max: bestFit(p.hull, rot, space).scale }));
      const top = Math.max(...fits.map((f) => f.max));
      return fits.filter((f) => f.max > top * 0.85).sort((a, b) => b.max - a.max).slice(0, set.parts.length > 1 ? 1 : 8);
    });
    const layAt = (rots: Rot[], k: number) => this.fits(printer, set, rots, k, colors);
    let best: PrintPlan | null = null;
    for (let n = 0; n < Math.max(...stances.map((s) => s.length)); n++) {
      const rots = stances.map((s) => s[Math.min(n, s.length - 1)].rot);
      let lo = 0, hi = Math.min(1, ...stances.map((s) => s[Math.min(n, s.length - 1)].max));
      if (best && hi < best.scale * 0.8) continue;
      if (layAt(rots, hi)) lo = hi;
      else for (let i = 0; i < 7; i++) { const mid = lo ? (lo + hi) / 2 : hi * 0.75; if (layAt(rots, mid)) lo = mid; else { hi = mid; if (!lo && mid < 0.3) break; } }
      // Round down to a tidy percentage.
      const k = Math.floor(lo * 100) / 100;
      if (k < 0.3 || k >= 1) continue;
      const poses = set.parts.map((p, i): Pose => ({ ...measure(p, rots[i], this.h, k), rot: rots[i], asMade: rots[i] === UPRIGHT, steady: 1, cost: 0 }));
      const plan = this.lay(printer, set, poses, 'smaller', k);
      if (plan && (!best || score(plan, 'balanced') < score(best, 'balanced'))) best = plan;
    }
    return best;
  }

  /** Cut whatever is too big for the printer, and nothing else. */
  private async recut(printer: PrinterProfile): Promise<PartSet | null> {
    const set = this.whole ?? this.files;
    const tooBig = set.parts.map((p) => !findPoses(p, printer, this.palette, this.print, this.h, { keep: 1 }).length);
    if (!tooBig.some(Boolean)) return null;
    const key = `${room(printer, this.palette.length)}`;
    const known = this.cuts.get(key);
    if (known !== undefined) return known;
    const out: Part[] = [], notes: string[] = [];
    let seams = 0;
    const limit: PrinterProfile = { ...printer, volume: room(printer, this.palette.length).map((v) => v + 4) as Vec3 };
    for (let i = 0; i < set.parts.length; i++) {
      if (!tooBig[i]) { out.push(set.parts[i]); continue; }
      const solid = this.whole ? this.wholeSolid! : this.solids[i];
      this.progress(`${printer.name}: looking for the best place to cut ${set.parts[i].name}`);
      const plan = await completePlan(solid, limit, [], PRESETS.find((p) => p.kind === 'fewest')!);
      if (!plan.allFit || !plan.cuts.length) { this.cuts.set(key, null); return null; }
      this.progress(`${printer.name}: cutting and adding pins`);
      const built = await buildParts(solid, plan.cuts, DEFAULT_CONNECTOR);
      notes.push(...built.warnings);
      seams += built.parts.filter((p) => p.kind === 'part').length - 1;
      for (const b of built.parts) { out.push(preparePart(b.name, b.solid, set.parts[i].slot)); b.solid.delete(); }
    }
    const result: PartSet = { id: `cut:${key}`, parts: out, seams, notes };
    this.cuts.set(key, result);
    return result;
  }

  /** Colors a printer has no nozzle or feeder for join their closest neighbor. */
  private colorMap(limit: number): number[] | null {
    const all = this.whole ? [...this.files.parts, ...this.whole.parts] : this.files.parts;
    const area = new Float64Array(32);
    for (const p of all) {
      if (p.mesh.colors) for (const c of p.mesh.colors) area[c]++;
      else area[p.slot] += p.mesh.indices.length / 3;
    }
    const map = this.palette.map((_, i) => i);
    const live = map.filter((i) => area[i] > 0);
    if (live.length <= limit) return null;
    const rgb = this.palette.map((c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16) || 0));
    // Weighted by how the eye sees red, green and blue.
    const far = (a: number, b: number) => Math.hypot((rgb[a][0] - rgb[b][0]) * 1.4, (rgb[a][1] - rgb[b][1]) * 2, (rgb[a][2] - rgb[b][2]) * 1.2);
    while (live.length > limit) {
      let pick = [0, 1], low = Infinity;
      for (const a of live) for (const b of live) if (a !== b && area[a] <= area[b] && far(a, b) < low) { low = far(a, b); pick = [a, b]; }
      const [from, to] = pick;
      map.forEach((m, i) => { if (m === from) map[i] = to; });
      area[to] += area[from];
      live.splice(live.indexOf(from), 1);
    }
    return map;
  }

  private fitColors(set: PartSet, printer: PrinterProfile): PartSet {
    const limit = COLOR_LIMIT[printer.id], map = this.colorMap(limit);
    if (!map) return set;
    return {
      ...set, parts: set.parts.map((p, i) => {
        const key = `${set.id}|${i}|${limit}`;
        let q = this.merged.get(key);
        if (!q) {
          const mesh = p.mesh.colors ? { ...p.mesh, colors: p.mesh.colors.map((c) => map[c] ?? c) } : p.mesh;
          q = { ...p, mesh, slot: map[p.slot] ?? p.slot, border: colorBorder(mesh), seen: new Map() };
          this.merged.set(key, q);
        }
        return q;
      }),
    };
  }

  private mask(m: { layers: { colors: Uint32Array } }): number { return m.layers.colors.reduce((a, b) => a | b, 0); }

  private items(set: PartSet, poses: { rot: Rot; layers: Pose['layers']; support: Pose['support'] }[], printer: PrinterProfile, colors: number, k: number, grow = 1, still = false): { items: PackItem[]; yaws: number[][] } | null {
    const yaws: number[][] = [], items: PackItem[] = [];
    const space = room(printer, colors);
    for (let i = 0; i < poses.length; i++) {
      const p = set.parts[i], m = poses[i];
      const tight = bestFit(p.hull, m.rot, space.map((v) => v / (k * grow)) as Vec3);
      const list = still ? [0] : [...new Set([tight.yaw, tight.yaw + 90, ...TURNS])];
      const turns = list.map((y) => footprint(p, m, m.rot, y, k, grow));
      items.push({ turns, colors: this.mask(m), supports: m.support.overhang > 15, tall: m.layers.colors.length * this.h });
      yaws.push(list);
    }
    return { items, yaws };
  }

  private fits(printer: PrinterProfile, set: PartSet, rots: Rot[], k: number, colors: number): boolean {
    const poses = set.parts.map((p, i) => ({ ...measure(p, rots[i], this.h, 1, true), rot: rots[i] }));
    if (poses.some((p) => p.size[2] * k > room(printer, colors)[2])) return false;
    const it = this.items(set, poses, printer, colors, 1, k);
    return !!it && pack(it.items, printer, undefined, true, COLOR_LIMIT[printer.id])?.plates === 1;
  }

  private lay(printer: PrinterProfile, set: PartSet, poses: Pose[], kind: PlanKind, scale: number, groups?: number[], still = false): PrintPlan | null {
    const colors = bits(poses.reduce((m, p) => m | this.mask(p), 0));
    const it = this.items(set, poses, printer, colors, scale, 1, still)!;
    const r: PackResult | null = pack(it.items, printer, groups, true, COLOR_LIMIT[printer.id]);
    if (!r) return null;
    const pieces = poses.map((p, i): PlacedPiece => ({ part: i, rot: p.rot, yaw: it.yaws[i][r.spots[i].turn], plate: r.spots[i].plate, x: r.spots[i].x, y: r.spots[i].y, steady: p.steady, asMade: p.asMade, size: p.size }));
    const plates = Array.from({ length: r.plates }, (_, n): PlatePlan => {
      const here = poses.filter((_, i) => pieces[i].plate === n);
      return { ...estimatePlate(here, printer, this.palette, this.print), slots: slotsOf(here.reduce((m, p) => m | this.mask(p), 0)) };
    });
    const sum = (k: 'hours' | 'model' | 'support' | 'waste' | 'swaps') => plates.reduce((s, p) => s + p[k], 0);
    return {
      id: `${printer.id}:${kind}`, kind, printer: printer.id, set: set.id, scale, pieces, towers: r.towers, plates,
      title: '', summary: '', why: [], cautions: [],
      totals: { hours: sum('hours'), model: sum('model'), support: sum('support'), waste: sum('waste'), swaps: sum('swaps'), plates: r.plates, seams: set.seams },
    };
  }

  private parts(plan: PrintPlan): PartSet {
    return this.fitColors(this.rawParts(plan.set), PRINTERS.find((p) => p.id === plan.printer)!);
  }

  private rawParts(set: string): PartSet {
    if (set === 'files') return this.files;
    if (set === 'whole' && this.whole) return this.whole;
    if (set === 'whole+' && this.beside) return this.beside;
    const cut = this.cuts.get(set.slice(4));
    if (!cut) throw new Error('That plan is no longer available.');
    return cut;
  }

  /** Names, reasons and warnings in plain words. */
  private explain(plans: PrintPlan[], printer: PrinterProfile): PrintPlan[] {
    const base = plans.find((p) => p.kind === 'asis');
    const kept: PrintPlan[] = [];
    for (const p of plans) {
      // Two routes can end in the same print; show it once.
      if (kept.some((k) => k.set === p.set && k.scale === p.scale && k.totals.plates === p.totals.plates && Math.abs(k.totals.hours - p.totals.hours) < 0.02 * k.totals.hours && Math.abs(k.totals.waste - p.totals.waste) < 3)) continue;
      kept.push(p);
    }
    for (const p of kept) {
      const t = p.totals, n = p.pieces.length, set = this.parts(p), many = n > 1;
      const turned = p.pieces.filter((x) => !x.asMade).length;
      const onPlates = t.plates === 1 ? 'one plate' : `${t.plates} plates`;
      const pct = `${Math.round(p.scale * 100)}%`;
      switch (p.kind) {
        case 'asis': p.title = 'As it came'; p.summary = `Standing the way the file has ${many ? 'them' : 'it'}, on ${onPlates}.`; break;
        case 'turned':
          p.title = many ? (turned ? 'Turn and nest the pieces' : 'Nest the pieces') : turned ? 'Turn it' : 'Print it as it stands';
          p.summary = many ? `${turned ? `Turn ${plural(turned, 'piece')} and pack` : 'Pack'} all ${n} onto ${onPlates}.` : turned ? 'Lay it on a better side before printing.' : 'It already stands on its best side.';
          break;
        case 'colors': p.title = 'One plate per color group'; p.summary = `Pieces that share filaments print together, on ${onPlates}.`; break;
        case 'whole': p.title = many ? 'Rejoin the pieces that fit' : 'Rejoin into one piece'; p.summary = many ? `Fuse what clearly belongs together and print ${n} parts on ${onPlates}.` : `Fuse the pieces and print the model whole on ${onPlates}. Nothing to glue.`; break;
        case 'smaller': p.title = `${p.set === 'whole' ? 'Rejoin and print' : 'Print'} at ${pct}`; p.summary = `The biggest size that fits ${many ? 'everything on one plate' : `the ${printer.name.replace(/^(Bambu Lab|Snapmaker) /, '')} whole`}.`; break;
        case 'recut': p.title = `${p.set !== 'files' && this.whole ? 'Rejoin, then cut' : 'Cut'} into ${set.seams + 1}`; p.summary = `Full size, cut only where the printer needs it, with pins to line it up. ${plural(set.seams, 'seam')} to glue.`; break;
      }
      if (base && p !== base) {
        const b = base.totals, dh = b.hours - t.hours, dw = b.waste + b.support - t.waste - t.support;
        if (p.scale === 1) {
          if (dh > 0.25 && dh > b.hours * 0.06) p.why.push(`About ${duration(dh)} faster than the file's own layout.`);
          else if (dh < -0.25 && -dh > b.hours * 0.06) p.cautions.push(`About ${duration(-dh)} slower than the file's own layout.`);
          if (dw > 5 && dw > 0.08 * (b.waste + b.support)) p.why.push(`Saves about ${Math.round(dw)} g of purge and support.`);
          else if (dw < -5) p.cautions.push(`Uses about ${Math.round(-dw)} g more purge and support.`);
          if (b.swaps - t.swaps > 20) p.why.push(`${(b.swaps - t.swaps).toLocaleString('en-US')} fewer color changes.`);
        }
        if (t.plates < b.plates) p.why.push(`${plural(t.plates, 'plate')} instead of ${b.plates}.`);
        if (t.seams < b.seams) p.why.push(t.seams ? `${plural(t.seams, 'seam')} instead of ${b.seams}.` : `No glue: ${plural(b.seams, 'seam')} gone.`);
      }
      if (p.set === 'whole' || p.kind === 'recut') p.why.push(...set.notes);
      if (p.scale < 1) p.cautions.push(`Shrinks the model to ${pct}. Thin details and any screw or peg holes shrink too.`);
      if (p.set === 'files' && p.pieces.some((x) => set.parts[x.part].guides && !(x.asMade && p.scale === 1))) p.cautions.push('The file\'s own support blockers only fit the way it came, so they are left out here. Look over the supports.');
      if (this.summary?.locked) p.cautions.push('Flat pictures full of fine detail can take up to twice this long. Go by the slicer\'s time.');
      const shaky = p.pieces.filter((x) => x.steady < 0.25).length;
      if (shaky) p.cautions.push(`${shaky === 1 && !many ? 'It stands' : `${plural(shaky, 'piece')} stand${shaky === 1 ? 's' : ''}`} tall on a small base. Use a brim.`);
      const map = this.colorMap(COLOR_LIMIT[printer.id]);
      if (map) p.cautions.push(`The ${printer.name} can't print ${new Set(this.summary!.pieces.flatMap((x) => x.colors)).size} colors in one project, so the closest shades are merged into ${COLOR_LIMIT[printer.id]}.`);
      const most = Math.max(...p.plates.map((x) => x.slots.length));
      if (most > printer.maxColors) p.cautions.push(`Needs ${most} filaments loaded on one plate; the ${printer.name} holds ${printer.maxColors} with one feeder.`);
    }
    return kept;
  }

  /** The chosen plan as meshes to draw, one per piece, standing where they print. */
  view(plan: PrintPlan): PieceView[] {
    const set = this.parts(plan);
    return plan.pieces.map((q) => {
      const part = set.parts[q.part], { mesh } = stand(part.mesh.colors ? part.mesh : part.light, q, plan.scale);
      if (part.bands) {
        const p = mesh.positions, idx = mesh.indices;
        mesh.colors = Uint8Array.from({ length: idx.length / 3 }, (_, t) => {
          const z = (p[idx[t * 3] * 3 + 2] + p[idx[t * 3 + 1] * 3 + 2] + p[idx[t * 3 + 2] * 3 + 2]) / 3;
          return part.bands!.findLast((b) => b.z <= z + 0.01)?.slot ?? part.slot;
        });
      }
      return { name: part.name, plate: q.plate, x: q.x, y: q.y, mesh, slot: part.slot };
    });
  }

  /** Full slicer project for a plan. */
  async export(plan: PrintPlan, printer: PrinterProfile): Promise<Uint8Array> {
    this.progress('Writing the slicer project');
    const set = this.parts(plan);
    const objects = plan.pieces.map((q): ProjectObject => {
      const part = set.parts[q.part];
      return { name: part.name, ...stand(part.mesh, q, plan.scale, q.asMade && plan.scale === 1 ? part.guides : undefined), slot: part.slot, plate: q.plate, x: q.x, y: q.y };
    });
    const overhang = plan.pieces.some((q) => measure(set.parts[q.part], q.rot, this.h, plan.scale).support.overhang > 15);
    const layerChanges = plan.plates.map((_, n) => {
      const first = plan.pieces.find((q) => q.plate === n && set.parts[q.part].bands);
      return first && set.parts[first.part].bands!.slice(1);
    });
    return writeProject(objects, { printer, palette: this.palette, supports: overhang && plan.plates.some((p) => p.support > 0.5), keep: this.settings, towers: plan.towers, layerChanges, title: `${this.name} - ${plan.title}` });
  }

  dispose() {
    this.session?.dispose();
    this.session = null;
    this.source = [];
    for (const s of this.solids) s.delete();
    this.solids = [];
    this.wholeSolid?.delete();
    this.wholeSolid = null;
    this.beside = null;
    this.whole = null;
    this.cuts.clear();
    this.merged.clear();
    this.made = [];
    this.summary = null;
    this.files = { id: 'files', parts: [], seams: 0, notes: [] };
  }
}

function stand(m: TriMesh, q: PlacedPiece, scale: number, guides?: SupportGuide[]): { mesh: TriMesh; guides?: SupportGuide[] } {
  const turn = mulRot(spin(q.yaw), q.rot).map((v) => v * scale) as Rot;
  const t = turnPositions(m.positions, turn);
  const c = [(t.min[0] + t.max[0]) / 2, (t.min[1] + t.max[1]) / 2, t.min[2]];
  for (let i = 0; i < t.p.length; i++) t.p[i] -= c[i % 3];
  return {
    mesh: { positions: t.p, indices: m.indices.slice(), ...(m.colors ? { colors: m.colors.slice() } : {}) },
    guides: guides?.map((g) => {
      const { p } = turnPositions(g.mesh.positions, turn);
      for (let i = 0; i < p.length; i++) p[i] -= c[i % 3];
      return { role: g.role, mesh: { positions: p, indices: g.mesh.indices.slice() } };
    }),
  };
}

function boxOf(hull: Float32Array): Vec3 {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < hull.length; i++) { const k = i % 3; lo[k] = Math.min(lo[k], hull[i]); hi[k] = Math.max(hi[k], hull[i]); }
  return [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
}

/** Sets with several identical pieces (legs, clips, tiles) are kits: every flat side would "match". */
export function looksLikeKit(parts: { volume: number; hull: Float32Array }[]): boolean {
  const seen: { v: number; s: number[]; n: number }[] = [];
  for (const p of parts) {
    const s = boxOf(p.hull).sort((a, b) => a - b);
    const same = seen.find((o) => Math.abs(o.v - p.volume) < o.v * 0.002 && o.s.every((x, k) => Math.abs(x - s[k]) < 0.1 + x * 0.002));
    if (same) same.n++; else seen.push({ v: p.volume, s, n: 1 });
  }
  // Pairs are normal for a split figure: two arms, two halves of a head.
  return seen.some((o) => o.n >= 3);
}

export function duration(hours: number): string {
  const m = Math.round(hours * 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
}

/** Lower is better. Everything is weighed in hours so unlike things can be compared. */
export function score(p: PrintPlan, goal: Goal): number {
  const t = p.totals;
  // A smaller print is quicker just by being smaller; judge it as if it were full size.
  const full = p.scale ** 2.3, hours = t.hours / full, extra = (t.waste + t.support) / p.scale ** 2;
  const shrink = p.scale < 1 ? 1.5 + 12 * (1 - p.scale) : 0;
  const shaky = p.pieces.reduce((s, q) => s + (1 - q.steady), 0) * 0.5;
  const handling = 0.35 * (t.plates - 1) + 0.6 * t.seams + shaky;
  switch (goal) {
    case 'balanced': return hours + extra * 0.01 + handling + shrink;
    case 'time': return hours + shrink * 0.5 + 0.1 * (t.plates - 1) + shaky * 0.2;
    case 'waste': return extra + (hours + handling) * 0.5 + shrink * 3;
    case 'seams': return t.seams * 100 + hours + extra * 0.01 + 0.35 * (t.plates - 1) + shaky + shrink;
    case 'size': return (p.scale < 1 ? 1000 : 0) + hours + extra * 0.01 + handling;
  }
}

/** Best first. Estimates are a few percent off, so a near tie goes to the way the file already has it. */
export function rank(plans: PrintPlan[], goal: Goal): PrintPlan[] {
  const low = Math.min(...plans.map((p) => score(p, goal)));
  const cost = (p: PrintPlan) => { const s = score(p, goal); return p.kind === 'asis' && s < low * 1.05 ? low - 1e-6 : s; };
  return [...plans].sort((a, b) => cost(a) - cost(b));
}
