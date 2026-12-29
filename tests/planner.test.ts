import { beforeAll, describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import { fromSolid, getKernel } from '../src/core/geometry';
import { layerStats, rotDown, supportStats, turnPositions, UPRIGHT } from '../src/core/layers';
import { loadModelItems, type ModelItem } from '../src/core/loaders';
import type { TriMesh, Vec3 } from '../src/core/mesh';
import { pack } from '../src/core/pack';
import { Planner, looksLikeKit, rank, score } from '../src/core/planner';
import { footprint, measure, preparePart } from '../src/core/pose';
import { PRINTERS } from '../src/core/printers';
import { writeProject } from '../src/core/project3mf';

let k: Awaited<ReturnType<typeof getKernel>>;
beforeAll(async () => { k = await getKernel(); });

const box = (x: number, y: number, z: number, at: Vec3 = [0, 0, 0]): TriMesh => {
  const s = k.Manifold.cube([x, y, z], true).translate(at);
  const m = fromSolid(s);
  s.delete();
  return m;
};
const paint = (m: TriMesh, f: (c: Vec3) => number): TriMesh => ({
  ...m,
  colors: Uint8Array.from({ length: m.indices.length / 3 }, (_, t) => f([0, 1, 2].map((a) => (m.positions[m.indices[t * 3] * 3 + a] + m.positions[m.indices[t * 3 + 1] * 3 + a] + m.positions[m.indices[t * 3 + 2] * 3 + a]) / 3) as Vec3)),
});
/** A tall block cut into slabs along x, each slab its own color: side by side as made, stacked when tipped over. */
const slabs = (): TriMesh => {
  const parts = [0, 1, 2].map((i) => k.Manifold.cube([20, 30, 60], true).translate([i * 20 - 20, 0, 0]));
  const s = k.Manifold.union(parts);
  const fine = s.refineToLength(6);
  const m = paint(fromSolid(fine), (c) => (c[0] < -10 ? 0 : c[0] < 10 ? 1 : 2));
  for (const p of parts) p.delete();
  s.delete(); fine.delete();
  return m;
};
const item = (name: string, mesh: TriMesh, extra: Partial<ModelItem> = {}): ModelItem => ({ name, parts: [mesh], negatives: [], ...extra });
const buffer = (b: Uint8Array) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
const printer = (id: string) => PRINTERS.find((p) => p.id === id)!;

describe('measuring a print', () => {
  it('gets area, outline and support of simple shapes right', () => {
    const m = box(20, 30, 10), t = turnPositions(m.positions, UPRIGHT);
    const l = layerStats(t.p, m, t.min[2], t.max[2], 0.2);
    expect(l.count).toBe(50);
    expect(l.area[25]).toBeCloseTo(600, 0);
    expect(l.wall[25]).toBeCloseTo(100, 0);
    expect(supportStats(t.p, m.indices, t.min, t.max).overhang).toBe(0);
  });

  it('finds what hangs in the air', () => {
    const leg = k.Manifold.cube([10, 10, 30], true), arm = k.Manifold.cube([40, 10, 10], true).translate([0, 0, 20]);
    const s = leg.add(arm), m = fromSolid(s), t = turnPositions(m.positions, UPRIGHT);
    const st = supportStats(t.p, m.indices, t.min, t.max);
    expect(st.overhang).toBeGreaterThan(200);
    expect(st.overhang).toBeLessThan(400);
    // Upside down nothing hangs.
    const f = turnPositions(m.positions, rotDown([0, 0, 1]));
    expect(supportStats(f.p, m.indices, f.min, f.max).overhang).toBe(0);
    for (const x of [leg, arm, s]) x.delete();
  });
});

describe('nesting', () => {
  const part = (x: number, y: number, z: number) => { const s = k.Manifold.cube([x, y, z], true); const p = preparePart('p', s); s.delete(); return p; };
  it('keeps parts apart and inside the plate', () => {
    const p = part(60, 40, 10), m = measure(p, UPRIGHT, 0.2);
    const f = footprint(p, m, UPRIGHT, 0, 1), g = footprint(p, m, UPRIGHT, 90, 1);
    expect([f.w, f.d, g.w, g.d].map(Math.round)).toEqual([60, 40, 40, 60]);
    const r = pack(Array.from({ length: 12 }, () => ({ turns: [f, g], colors: 1 })), printer('bambu-p2s'))!;
    expect(r.plates).toBe(1);
    const boxes = r.spots.map((s) => { const [w, d] = s.turn ? [40, 60] : [60, 40]; return [s.x - w / 2, s.y - d / 2, s.x + w / 2, s.y + d / 2]; });
    boxes.forEach((a, i) => {
      expect(Math.min(a[0], a[1])).toBeGreaterThanOrEqual(0);
      expect(Math.max(a[2], a[3])).toBeLessThanOrEqual(256);
      boxes.slice(i + 1).forEach((b) => expect(a[2] + 2 <= b[0] || b[2] + 2 <= a[0] || a[3] + 2 <= b[1] || b[3] + 2 <= a[1]).toBe(true));
    });
  });

  it('leaves room for the prime tower only when colors change', () => {
    const p = part(245, 245, 10), f = footprint(p, measure(p, UPRIGHT, 0.2), UPRIGHT, 0, 1);
    expect(pack([{ turns: [f], colors: 1 }], printer('bambu-p2s'))?.plates).toBe(1);
    expect(pack([{ turns: [f], colors: 3 }], printer('bambu-p2s'))).toBeNull();
    // A tall print gets a deeper prime tower, which has to stay on the plate.
    const small = { nx: 20, ny: 20, cells: new Uint8Array(400).fill(1) };
    const top = (tall: number) => pack([{ turns: [small], colors: 3, tall }], printer('bambu-p2s'))!.towers[0]![1];
    expect(top(250) + 43).toBeLessThan(256);
    expect(top(50)).toBeGreaterThan(top(250));
  });
});

describe('planning', () => {
  it('turns a painted model so its colors stack up', async () => {
    const p = new Planner();
    await p.open([item('Slabs', slabs(), { palette: ['#FFFFFF', '#D64545', '#2F6FDE'] })], 'slabs');
    const plans = await p.plans(printer('bambu-p2s'));
    const best = rank(plans, 'balanced')[0], made = plans.find((x) => x.kind === 'asis')!;
    expect(best.kind).toBe('turned');
    expect(best.totals.swaps).toBeLessThan(20);
    expect(made.totals.swaps).toBeGreaterThan(400);
    expect(best.totals.hours).toBeLessThan(made.totals.hours / 2);
    p.dispose();
  });

  it('puts a split model back together and drops the glue', async () => {
    const p = new Planner();
    await p.open([item('Top', box(40, 40, 20, [0, 0, 10])), item('Bottom', box(40, 40, 20, [0, 0, -10]))], 'split');
    const st = await p.assemble();
    expect(st!.pieces.every((x) => x.include)).toBe(true);
    await p.fuse(['#D0D0D0', '#ff0000']);
    expect(p.summary!.rejoin.state).toBe('joined');
    const w = p.wholePlan(printer('bambu-p2s'))!;
    expect([w.kind, w.scale, w.pieces.length]).toEqual(['whole', 1, 1]);
    p.dispose();
    const q = new Planner();
    await q.open([item('Top', box(40, 40, 30, [0, 0, 15])), item('Bottom', box(40, 40, 20, [0, 0, -10]))], 'split');
    expect(await q.assemble()).not.toBeNull();
    await q.fuse();
    const plans = await q.plans(printer('bambu-p2s')), best = rank(plans, 'seams')[0];
    expect(best.set).toBe('whole');
    expect(best.totals.seams).toBe(0);
    q.dispose();
  });

  it('prints pieces that found no place next to the fused model', async () => {
    const p = new Planner();
    await p.open([item('Top', box(40, 40, 20, [0, 0, 10])), item('Bottom', box(40, 40, 20, [0, 0, -10])), item('Badge', box(18, 7, 12, [60, 0, 0]))], 'split');
    expect(await p.assemble()).not.toBeNull();
    const badge = p.puzzle.state().pieces.findIndex((x) => x.name.startsWith('Badge'));
    p.puzzle.edit({ kind: 'include', piece: badge, on: false });
    await p.fuse();
    const both = p.wholePlan(printer('bambu-p2s'))!, one = p.wholePlan(printer('bambu-p2s'), false)!;
    expect([both.pieces.length, both.scale, both.plates.length, one.pieces.length]).toEqual([2, 1, 1, 1]);
    p.dispose();
  });

  it('does not fuse unrelated files that sit inside each other', async () => {
    const p = new Planner();
    const s = await p.open([item('Cube', box(40, 40, 40)), item('Slab', box(70, 20, 12)), item('Post', box(9, 13, 60))], 'pile');
    expect(await p.assemble()).toBeNull();
    expect(s.rejoin.state).toBe('none');
    const plans = await p.plans(printer('bambu-p2s'));
    expect(plans.every((x) => x.set === 'files')).toBe(true);
    p.dispose();
  });

  it('cuts or shrinks a model that is too big, and never shrinks for full size', async () => {
    const p = new Planner();
    await p.open([item('Beam', box(400, 60, 40))], 'beam');
    const plans = await p.plans(printer('bambu-p2s'));
    expect(plans.some((x) => x.kind === 'asis')).toBe(false);
    const small = plans.find((x) => x.kind === 'smaller')!, cut = plans.find((x) => x.kind === 'recut')!;
    expect(small.scale).toBeGreaterThan(0.75);
    expect(small.scale).toBeLessThan(1);
    expect(cut.totals.seams).toBe(1);
    expect(rank(plans, 'size')[0].kind).toBe('recut');
    expect(rank(plans, 'seams')[0].kind).toBe('smaller');
    expect(score(small, 'size')).toBeGreaterThan(1000);
    p.dispose();
  });

  it('leaves models alone whose colors change by height', async () => {
    const p = new Planner();
    const s = await p.open([item('Badge', box(80, 80, 2), { palette: ['#000000', '#FFFFFF'], bands: [{ z: 0, slot: 0 }, { z: 1.2, slot: 1 }], settings: { layerHeight: 0.08, firstLayer: 0.16 } })], 'badge');
    expect(s.locked).toBe(true);
    const plans = await p.plans(printer('bambu-p2s'));
    expect(plans.map((x) => x.kind)).toEqual(['asis']);
    expect(plans[0].totals.swaps).toBe(1);
    const zip = await JSZip.loadAsync(await p.export(plans[0], printer('bambu-p2s')));
    expect(await zip.file('Metadata/custom_gcode_per_layer.xml')!.async('string')).toContain('top_z="1.2"');
    const set = JSON.parse(await zip.file('Metadata/project_settings.config')!.async('string'));
    // The layers must land where the file had them, or the colors change at the wrong height.
    expect([set.layer_height, set.initial_layer_print_height]).toEqual(['0.08', '0.16']);
    p.dispose();
  });

  it('leaves more room between parts that need supports', () => {
    const f = { nx: 10, ny: 10, cells: new Uint8Array(100).fill(1) };
    const apart = (supports: boolean) => {
      const [a, b] = pack([{ turns: [f], colors: 1, supports }, { turns: [f], colors: 1, supports }], printer('bambu-p2s'))!.spots;
      return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) - 20;
    };
    expect(apart(false)).toBeGreaterThanOrEqual(4);
    expect(apart(true)).toBeGreaterThanOrEqual(8);
  });

  it('keeps support blockers only while the part stands as it came', async () => {
    const p = new Planner();
    await p.open([item('Arch', box(60, 30, 40), { guides: [{ role: 'support_blocker', mesh: box(10, 10, 10, [0, 0, 5]) }] })], 'arch');
    const pr = printer('bambu-p2s'), made = (await p.plans(pr)).find((x) => x.kind === 'asis')!;
    const back = await loadModelItems('x.3mf', buffer(await p.export(made, pr)));
    expect(back[0].parts.length).toBe(1);
    expect(back[0].guides!.map((g) => g.role)).toEqual(['support_blocker']);
    const low = (m: TriMesh, k: number) => Math.min(...m.positions.filter((_, i) => i % 3 === k));
    expect(made.pieces[0].yaw).toBe(0);
    expect(low(back[0].guides![0].mesh, 0) - low(back[0].parts[0], 0)).toBeCloseTo(25, 2);
    expect(low(back[0].guides![0].mesh, 2) - low(back[0].parts[0], 2)).toBeCloseTo(20, 2);
    const turned = await loadModelItems('x.3mf', buffer(await p.export({ ...made, pieces: made.pieces.map((x) => ({ ...x, asMade: false })) }, pr)));
    expect(turned[0].guides).toBeUndefined();
    p.dispose();
  });

  it('tells a kit from a split figure', () => {
    const p = (v: number, ...s: Vec3) => ({ volume: v, hull: new Float32Array([0, 0, 0, ...s]) });
    expect(looksLikeKit([p(10, 1, 2, 5), p(10, 5, 1, 2), p(10, 2, 1, 5), p(50, 5, 5, 5)])).toBe(true);
    expect(looksLikeKit([p(10, 1, 2, 5), p(10, 1, 2, 5), p(50, 5, 5, 5), p(20, 5, 2, 2)])).toBe(false);
  });
});

describe('slicer projects', () => {
  it('come back with the same size, plates, colors and filaments', async () => {
    const m = slabs(), pr = printer('bambu-p2s');
    const bytes = await writeProject([{ name: 'A', mesh: m, plate: 0, x: 100, y: 100 }, { name: 'B & C', mesh: box(10, 20, 30), slot: 2, plate: 1, x: 50, y: 60 }], { printer: pr, palette: ['#FFFFFF', '#D64545', '#2F6FDE'], supports: true, plateNames: ['one', 'two'] });
    const back = await loadModelItems('x.3mf', buffer(bytes));
    expect(back.map((i) => [i.name, i.plate])).toEqual([['A', 0], ['B & C', 1]]);
    expect(back[0].palette).toEqual(['#FFFFFF', '#D64545', '#2F6FDE']);
    const count = (c: Uint8Array) => [0, 1, 2].map((s) => c.filter((x) => x === s).length);
    expect(count(back[0].parts[0].colors!)).toEqual(count(m.colors!));
    expect(new Set(back[1].parts[0].colors)).toEqual(new Set([2]));
    // Slicers look meshes up by id alone, so two objects must never share one.
    const zip = await JSZip.loadAsync(bytes), ids: string[] = [];
    for (const f of Object.keys(zip.files).filter((n) => n.startsWith('3D/Objects/') && n.endsWith('.model'))) ids.push(...[...(await zip.file(f)!.async('string')).matchAll(/<object id="(\d+)"/g)].map((x) => x[1]));
    expect(new Set(ids).size).toBe(2);
    const xs = back[0].parts[0].positions.filter((_, i) => i % 3 === 0);
    expect((Math.min(...xs) + Math.max(...xs)) / 2).toBeCloseTo(100, 1);
  });

  it('write the right settings for every printer', async () => {
    for (const pr of PRINTERS) {
      const zip = await JSZip.loadAsync(await writeProject([{ name: 'A', mesh: box(10, 10, 10), plate: 0, x: 100, y: 100 }], { printer: pr, palette: ['#FFFFFF', '#000000'], supports: false, keep: { layerHeight: 0.16, walls: 3, infill: 8 } }));
      const s = JSON.parse(await zip.file('Metadata/project_settings.config')!.async('string'));
      expect(s.filament_colour).toEqual(['#FFFFFF', '#000000']);
      expect([s.layer_height, s.wall_loops, s.sparse_infill_density]).toEqual(['0.16', '3', '8%']);
      expect(s.printer_model).toContain(pr.name.replace('Bambu Lab ', ''));
      // One table of flush volumes per nozzle, or the slicer refuses to slice.
      expect(s.flush_volumes_matrix.length % 4).toBe(0);
      if (Array.isArray(s.flush_multiplier) && pr.slicer === 'Bambu Studio') expect(s.flush_volumes_matrix.length / 4).toBe(s.flush_multiplier.length);
    }
  });
});
