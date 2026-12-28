import type { Manifold } from 'manifold-3d';
import { toSolid, fromSolid, solidBounds, getKernel, simplified, type Plane } from './geometry';
import { loadModelItems, type ModelItem } from './loaders';
import { type TriMesh, type MeshHealth, analyzeMesh, shellTriangles, type Vec3 } from './mesh';
import { puzzleCrew } from './puzzleCrew';
import { RejoinSession, bestBottom, type MergeReport, type RejoinEdit, type RejoinState } from './rejoin';
import type { PrinterProfile } from './printers';
import { type SplitPlan, type PlanPreset, type Candidate, suggestPlans, shortlist, completePlan } from './smartcut';
import { type CutSpec, type CutFace, type BuiltPart, buildParts, sectionAnchor } from './pipeline';
import type { ConnectorSettings } from './connectors';
import { layoutOnPlates, rotationBetween } from './orient';
import { sampleFigure } from './samples';
import { type ProjectInfo, isProject, packProject, unpackProject } from './project';
import { type ModelSummary, type PieceView, type PrintPlan, Planner } from './planner';
import type { PaintSource } from './paintTransfer';
import { type ExportObject, export3mf } from './export3mf';

export interface Bounds { min: Vec3; max: Vec3 }

/** A part as plain data (safe to send between threads). */
export interface PartData {
  id: string;
  name: string;
  kind: 'part' | 'pin';
  mesh: TriMesh;
  faces: CutFace[];
  bounds: Bounds;
}

export interface BaseData {
  fileName: string;
  /** Printable objects in the file; `item` is the one loaded. */
  items: { name: string; triangles: number }[];
  item: number;
  health: MeshHealth;
  repairs: string[];
  bounds: Bounds;
  part: PartData;
  /** Filament colors that came with the file. */
  palette: string[] | null;
  /** Separate bodies in the loaded object (more than one means it may have arrived in pieces). */
  bodies: number;
}

export interface BuildData {
  parts: PartData[];
  warnings: string[];
  connectorsPlaced: number;
}

export interface PlacedData {
  id: string;
  plate: number;
  mesh: TriMesh;
}

export type Progress = (label: string) => void;

/**
 * Owns every Manifold object for one open model. All geometry work goes
 * through here so solids are created and freed in one place (WASM memory is
 * not garbage collected). In the app this runs inside a Web Worker.
 */
export class GeometryEngine {
  private base: Manifold | null = null;
  private parts: BuiltPart[] = [];
  private fileName = 'Model';
  private label = 'Model';
  private items: ModelItem[] = [];
  private item = 0;
  private repairs: string[] = [];
  private palette: string[] | null = null;
  private rejoin: RejoinSession | null = null;
  private planner: Planner | null = null;
  progress: Progress = () => {};

  async load(name: string, buffer: ArrayBuffer): Promise<BaseData> {
    this.progress(`Reading ${name}`);
    this.items = await loadModelItems(name, buffer);
    this.fileName = name;
    // Start with the biggest object; the others can be picked afterwards.
    this.palette = this.items.find((i) => i.palette)?.palette ?? null;
    const tris = this.items.map(itemTriangles);
    return this.pickItem(tris.indexOf(Math.max(...tris)));
  }

  /** Load one object of a multi-object file. */
  async pickItem(index: number): Promise<BaseData> {
    const item = this.items[index];
    if (!item) throw new Error('That object is not in this file.');
    this.progress(`Checking and repairing ${itemTriangles(item).toLocaleString()} triangles`);
    const { solid, repaired } = await toSolid(item.parts, item.negatives);
    this.item = index;
    const label = this.items.length > 1 ? `${this.fileName} (${item.name})` : this.fileName;
    return this.setBase(solid, label, repaired);
  }

  async sample(height = 300): Promise<BaseData> {
    this.progress('Building the sample figure');
    this.items = [];
    this.item = 0;
    this.palette = null;
    return this.setBase(await sampleFigure(height), `Sample figure (${height} mm)`, []);
  }

  async scale(factor: number): Promise<BaseData> {
    const base = this.need();
    return this.setBase(base.scale([factor, factor, factor]), this.label, []);
  }

  async mirror(axis: 0 | 1 | 2): Promise<BaseData> {
    const base = this.need();
    const n: Vec3 = [0, 0, 0];
    n[axis] = 1;
    return this.setBase(base.mirror(n), this.label, this.repairs);
  }

  /** Start rejoining: from several files, or from the objects in the file that is already open. */
  async rejoinOpen(files: { name: string; buffer: ArrayBuffer }[] | null): Promise<RejoinState & { meshes: TriMesh[] }> {
    let items = this.items;
    if (files) {
      items = [];
      for (const f of files) {
        this.progress(`Reading ${f.name}`);
        items.push(...(await loadModelItems(f.name, f.buffer)));
      }
      mergePalettes(items);
    }
    const session = new RejoinSession(await getKernel());
    session.crew = puzzleCrew;
    session.progress = (l) => this.progress(l);
    try {
      await session.open(items);
    } catch (e) {
      session.dispose();
      throw e;
    }
    this.rejoin?.dispose();
    this.rejoin = session;
    return { ...session.state(), meshes: session.meshes() };
  }

  async rejoinEdit(edit: RejoinEdit): Promise<RejoinState> {
    if (!this.rejoin) throw new Error('Nothing is being rejoined.');
    return this.rejoin.edit(edit);
  }

  /** Fuse the pieces and make the result the open model. */
  async rejoinMerge(name: string, reach: number, palette: string[]): Promise<{ base: BaseData; report: MergeReport }> {
    if (!this.rejoin) throw new Error('Nothing is being rejoined.');
    const { solid, report } = this.rejoin.merge({ reach });
    let up = solid;
    if (this.rejoin.moved) {
      // Pieces kept the main part's print position, which is rarely right for the whole model.
      this.progress('Finding the best side to stand on');
      const bottom = bestBottom(fromSolid(solid));
      if (bottom) { up = solid.transform(rotationBetween(bottom, [0, 0, -1]) as never); solid.delete(); }
    }
    this.items = [];
    this.item = 0;
    this.palette = palette;
    const base = await this.setBase(up, name, []);
    this.rejoin.dispose();
    this.rejoin = null;
    return { base, report };
  }

  async rejoinClose(): Promise<void> {
    this.rejoin?.dispose();
    this.rejoin = null;
  }

  async turn(axis: 0 | 1 | 2): Promise<BaseData> {
    const r: Vec3 = [0, 0, 0];
    r[axis] = 90;
    return this.setBase(this.need().rotate(r), this.label, this.repairs);
  }

  async suggest(printer: PrinterProfile): Promise<SplitPlan[]> {
    this.progress('Finding the best places to cut');
    return suggestPlans(this.need(), printer);
  }

  /** Distinct places to cut, plus a light copy of the model to draw them on. */
  async cutChoices(): Promise<{ choices: Candidate[]; mesh: TriMesh }> {
    this.progress('Looking for places to cut');
    const base = this.need();
    const choices = await shortlist(base);
    if (base.numTri() <= 150_000) return { choices, mesh: fromSolid(base) };
    const light = simplified(base, 0.1);
    const mesh = fromSolid(light);
    light.delete();
    return { choices, mesh };
  }

  /** Check chosen cuts against the printer, adding any still needed to fit. */
  async finishPlan(cuts: CutSpec[], printer: PrinterProfile, preset: PlanPreset): Promise<SplitPlan> {
    this.progress('Checking the plan');
    return completePlan(this.need(), printer, cuts, preset);
  }

  /** Pack the model, its cuts and its paint into one file. Zipping here keeps the page free and fast. */
  async saveProject(info: ProjectInfo, paint: PaintSource[]): Promise<Uint8Array> {
    return packProject(fromSolid(this.need()), info, paint);
  }

  /** Open a file: a saved project comes back with its cuts and paint. */
  async open(name: string, data: ArrayBuffer): Promise<{ base: BaseData; project?: { info: ProjectInfo; paint: PaintSource[] } }> {
    const zip = await isProject(data);
    if (!zip) return { base: await this.load(name, data) };
    this.progress(`Opening ${name}`);
    const { whole, info, paint } = await unpackProject(zip);
    this.items = [];
    this.item = 0;
    this.palette = null;
    this.fileName = info.fileName;
    const { solid } = await toSolid(whole);
    return { base: await this.setBase(solid, info.fileName, info.repairs), project: { info, paint } };
  }

  async export3mf(objects: ExportObject[], palette: string[]): Promise<Uint8Array> {
    return export3mf(objects, palette);
  }

  async anchor(plane: Plane): Promise<Vec3 | null> {
    return sectionAnchor(this.need(), plane);
  }

  async build(cuts: CutSpec[], connectors: ConnectorSettings | null): Promise<BuildData> {
    const base = this.need();
    this.progress(connectors ? 'Adding connectors' : 'Updating parts');
    const res = await buildParts(base, cuts, connectors);
    this.freeParts();
    this.parts = res.parts;
    return { parts: res.parts.map(toPartData), warnings: res.warnings, connectorsPlaced: res.connectorsPlaced };
  }

  async layout(printer: PrinterProfile): Promise<PlacedData[]> {
    this.progress('Laying parts out on the plate');
    const placed = layoutOnPlates(this.parts, printer);
    return placed.map((p) => {
      const mesh = fromSolid(p.solid);
      p.solid.delete();
      return { id: p.id, plate: p.plate, mesh };
    });
  }

  /** Read files for planning and see whether their pieces belong together. */
  async planOpen(files: { name: string; buffer: ArrayBuffer }[]): Promise<ModelSummary> {
    const items: ModelItem[] = [];
    for (const f of files) {
      this.progress(`Reading ${f.name}`);
      const own = await loadModelItems(f.name, f.buffer);
      // Loose files usually hold one nameless part each; the file name says more.
      if (own.length === 1 && files.length > 1) own[0].name = f.name.replace(/\.[^.]+$/, '');
      items.push(...own);
    }
    if (files.length > 1) mergePalettes(items);
    return this.newPlanner().open(items, files.length === 1 ? files[0].name.replace(/\.[^.]+$/, '') : `${files.length} files`);
  }

  /** Plan the built-in figure with its back painted, so standing it up means a color change on every layer. */
  async planSample(): Promise<ModelSummary> {
    const solid = await sampleFigure(150);
    const mesh = fromSolid(solid);
    solid.delete();
    const p = mesh.positions, idx = mesh.indices;
    mesh.colors = Uint8Array.from({ length: idx.length / 3 }, (_, t) => (p[idx[t * 3] * 3 + 1] + p[idx[t * 3 + 1] * 3 + 1] + p[idx[t * 3 + 2] * 3 + 1] > 9 ? 1 : 0));
    return this.newPlanner().open([{ name: 'Sample figure', parts: [mesh], negatives: [], palette: ['#3E6FB0', '#E2B23C'] }], 'Sample figure');
  }

  async planFor(printer: PrinterProfile): Promise<PrintPlan[]> { return this.needPlanner().plans(printer); }

  async planView(plan: PrintPlan): Promise<PieceView[]> { return this.needPlanner().view(plan); }

  async planExport(plan: PrintPlan, printer: PrinterProfile): Promise<Uint8Array> { return this.needPlanner().export(plan, printer); }

  private newPlanner(): Planner {
    this.planner?.dispose();
    this.planner = new Planner();
    this.planner.progress = (l) => this.progress(l);
    return this.planner;
  }

  private needPlanner(): Planner {
    if (!this.planner) throw new Error('Drop a model first.');
    return this.planner;
  }

  /** Free everything (closing the model). */
  dispose() {
    this.freeParts();
    this.base?.delete();
    this.base = null;
  }

  private need(): Manifold {
    if (!this.base) throw new Error('Drop a model first.');
    return this.base;
  }

  private freeParts() {
    for (const p of this.parts) p.solid.delete();
    this.parts = [];
  }

  private async setBase(solid: Manifold, name: string, repairs: string[]): Promise<BaseData> {
    await getKernel();
    // Sit the model on the plate, centered.
    const b = solidBounds(solid);
    const centered = solid.translate([-(b.min[0] + b.max[0]) / 2, -(b.min[1] + b.max[1]) / 2, -b.min[2]]);
    solid.delete();
    this.dispose();
    this.base = centered;
    this.label = name;
    this.repairs = repairs;
    const whole: BuiltPart = { id: 'p0', name: 'Part 1', kind: 'part', solid: centered.translate([0, 0, 0]), faces: [] };
    this.parts = [whole];
    const part = toPartData(whole);
    const items = this.items.map((i) => ({ name: i.name, triangles: itemTriangles(i) }));
    return { fileName: name, items, item: this.item, health: analyzeMesh(part.mesh), repairs, bounds: part.bounds, part, palette: this.palette, bodies: countBodies(part.mesh) };
  }
}

/** Bodies big enough to be a piece of the model rather than debris. */
function countBodies(m: TriMesh): number {
  const sizes = shellTriangles(m).map((t) => t.length);
  const biggest = Math.max(...sizes);
  return sizes.filter((n) => n >= Math.max(8, biggest * 0.01)).length;
}

/** Files opened together each bring their own filament list; give them one shared list. */
function mergePalettes(items: ModelItem[]) {
  const shared: string[] = [];
  for (const i of items) {
    if (!i.palette) continue;
    const slot = i.palette.map((c) => { const at = shared.indexOf(c); return at >= 0 ? at : shared.push(c) - 1; });
    for (const m of i.parts) if (m.colors) m.colors = m.colors.map((c) => slot[c] ?? 0);
  }
  if (shared.length) for (const i of items) i.palette = shared;
}

function itemTriangles(i: ModelItem): number {
  return i.parts.reduce((n, m) => n + m.indices.length / 3, 0);
}

function toPartData(p: BuiltPart): PartData {
  return { id: p.id, name: p.name, kind: p.kind, faces: p.faces, mesh: fromSolid(p.solid), bounds: solidBounds(p.solid) };
}

/** Methods callable across the worker boundary. */
export type EngineMethod = 'load' | 'pickItem' | 'sample' | 'scale' | 'mirror' | 'suggest' | 'anchor' | 'build' | 'layout' | 'turn' | 'rejoinOpen' | 'rejoinEdit' | 'rejoinMerge' | 'rejoinClose' | 'dispose' | 'cutChoices' | 'finishPlan' | 'saveProject' | 'open' | 'export3mf' | 'planOpen' | 'planSample' | 'planFor' | 'planView' | 'planExport';
