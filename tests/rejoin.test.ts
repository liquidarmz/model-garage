import { describe, it, expect } from 'vitest';
import type { Manifold } from 'manifold-3d';
import { getKernel, fromSolid, solidFromMesh } from '../src/core/geometry';
import { sampleFigure } from '../src/core/samples';
import { buildParts, newId, type CutSpec } from '../src/core/pipeline';
import { DEFAULT_CONNECTOR, type ConnectorType } from '../src/core/connectors';
import { RejoinSession } from '../src/core/rejoin';
import type { ModelItem } from '../src/core/loaders';
import { analyzeMesh, type TriMesh, type Vec3 } from '../src/core/mesh';

const item = (name: string, m: TriMesh): ModelItem => ({ name, parts: [m], negatives: [] });
const cut = (normal: Vec3, offset: number, anchor: Vec3): CutSpec => ({ id: newId('c'), plane: { normal, offset }, anchor, neck: 0, reasons: [] });
/** Turn and move a part to somewhere unrelated, like a print plate would. */
const scatter = (s: Manifold, i: number) => s.rotate([90 * (i % 4), 37 * i, 61 * i]).translate([400 * (i + 1), 90 * i, 0]);

/** Largest distance between two solids' surfaces is awkward to get; volume of what differs is a good stand-in. */
function mismatch(a: Manifold, b: Manifold): number {
  return a.subtract(b).volume() + b.subtract(a).volume();
}

async function run(items: ModelItem[], reach = 0.4) {
  const s = new RejoinSession(await getKernel());
  await s.open(items);
  const state = s.state();
  const out = s.merge({ reach });
  if (process.env.DBG) console.log(out.report, out.solid.decompose().map((x) => [x.volume(), x.boundingBox()]), state.pieces.map((p) => [p.name, p.include, p.connected, p.volume]), JSON.stringify(state.joints));
  expect(analyzeMesh(fromSolid(out.solid)).watertight).toBe(true);
  return { s, state, ...out };
}

describe('rejoin', { timeout: 60_000 }, () => {
  for (const type of ['none', 'dowel', 'pin', 'socket', 'dovetail', 'snap', 'magnet'] as ConnectorType[]) {
    it(`puts a scattered figure back together (${type})`, async () => {
      const fig = await sampleFigure(300);
      const built = await buildParts(fig, [type === 'dovetail' ? cut([0, 0, 1], 60, [-20, 0, 60]) : cut([0, 0, 1], 112, [0, 0, 112]), cut([0, 0, 1], 211, [0, 0, 211])], type === 'none' ? null : { ...DEFAULT_CONNECTOR, type });
      const items = built.parts.map((p, i) => item(p.name, fromSolid(scatter(p.solid, i))));
      const r = await run(items);
      expect(r.report.bodies).toBe(1);
      expect(r.report.weakest).toBeGreaterThan(0.98);
      expect(r.state.pieces.filter((p) => p.connected).length).toBeGreaterThanOrEqual(3);
      expect(Math.abs(r.solid.volume() / fig.volume() - 1)).toBeLessThan(0.002);
    });
  }

  it('does not fuse loose files that all sit at the origin through each other', async () => {
    const fig = await sampleFigure(200);
    const built = await buildParts(fig, [cut([0, 0, 1], 75, [0, 0, 75]), cut([0, 0, 1], 141, [0, 0, 141])], null);
    // Every slicer-ready file is centered and resting on z = 0.
    const items = built.parts.map((p, i) => {
      const turned = p.solid.rotate([90 * (i % 3), 0, 0]);
      const b = turned.boundingBox();
      return item(p.name, fromSolid(turned.translate([-(b.min[0] + b.max[0]) / 2, -(b.min[1] + b.max[1]) / 2, -b.min[2]])));
    });
    const r = await run(items);
    expect(r.report.bodies).toBe(1);
    expect(r.report.overlap).toBeLessThan(0.01);
    expect(Math.abs(r.solid.volume() / fig.volume() - 1)).toBeLessThan(0.002);
  });

  it('ties on a bit that floats off the model', async () => {
    const k = await getKernel();
    const low = k.Manifold.cube([30, 30, 20], true).translate([0, 0, -10]), high = k.Manifold.cube([30, 30, 20], true).translate([0, 0, 10]).add(k.Manifold.sphere(5, 24).translate([0, 0, 26]));
    const r = await run([item('Low', fromSolid(low)), { ...item('High', fromSolid(high)), parts: high.decompose().map((s) => fromSolid(s)) }]);
    expect([r.report.tied, r.report.bodies]).toEqual([1, 1]);
    expect(r.solid.decompose().length).toBe(1);
  });

  it('leaves out a stray lump that touches nothing', async () => {
    const k = await getKernel();
    const low = k.Manifold.cube([30, 30, 20], true).translate([0, 0, -10]), high = k.Manifold.cube([30, 30, 20], true).translate([0, 0, 10]).add(k.Manifold.sphere(2, 24).translate([0, 0, 34]));
    const r = await run([item('Low', fromSolid(low)), item('High', fromSolid(high))]);
    expect([r.report.straysDropped, r.report.bodies]).toEqual([1, 1]);
    expect(r.solid.decompose().length).toBe(1);
  });

  it('bridges lost layers without a groove', async () => {
    const wasm = await getKernel();
    const fig = await sampleFigure(200);
    // A 1.2 mm slab went missing at the waist.
    const slab = wasm.Manifold.cube([300, 300, 1.2], true).translate([0, 0, 75]);
    const [top, bottom] = fig.subtract(slab).splitByPlane([0, 0, 1], 75);
    const r = await run([item('top', fromSolid(top)), item('bottom', fromSolid(bottom))]);
    expect(r.report.bodies).toBe(1);
    expect(r.report.widestGap).toBeCloseTo(1.2, 1);
    expect(mismatch(r.solid, fig)).toBeLessThan(slab.intersect(fig).volume() * 0.02);
  });

  it('works out missing height on parts laid out on a plate', async () => {
    const wasm = await getKernel();
    const cone = wasm.Manifold.cylinder(80, 30, 12, 96).scale([1, 0.7, 1]);
    const slab = wasm.Manifold.cube([300, 300, 1.5], true).translate([0, 0, 40]);
    const [top, bottom] = cone.subtract(slab).splitByPlane([0, 0, 1], 40);
    const r = await run([item('top', fromSolid(scatter(top, 1))), item('bottom', fromSolid(scatter(bottom, 2)))]);
    expect(r.state.joints[0].gap).toBeCloseTo(1.5, 0);
    expect(r.solid.volume() / cone.volume()).toBeCloseTo(1, 2);
  });

  it('closes cut faces that were left open', async () => {
    const fig = await sampleFigure(200);
    const [top, bottom] = fig.splitByPlane([0, 0, 1], 75);
    const open = (s: Manifold) => {
      const m = fromSolid(s);
      const keep: number[] = [];
      for (let t = 0; t < m.indices.length; t += 3) if (![0, 1, 2].every((k) => Math.abs(m.positions[m.indices[t + k] * 3 + 2] - 75) < 1e-3)) keep.push(m.indices[t], m.indices[t + 1], m.indices[t + 2]);
      expect(keep.length).toBeLessThan(m.indices.length);
      return { positions: m.positions, indices: Uint32Array.from(keep) };
    };
    const r = await run([item('top', open(top)), item('bottom', open(bottom))]);
    expect(r.report.bodies).toBe(1);
    expect(mismatch(r.solid, fig) / fig.volume()).toBeLessThan(0.001);
  });

  it('closes a curved seam with clearance and keeps each color', async () => {
    const wasm = await getKernel();
    // A ball sitting in a socket with 0.2 mm all round, as color-separated kits come.
    const block = wasm.Manifold.cube([40, 40, 20], true).translate([0, 0, -10]);
    const ball = wasm.Manifold.sphere(10, 96);
    const holder = block.subtract(wasm.Manifold.sphere(10.2, 96));
    const paint = (s: Manifold, slot: number) => { const m = fromSolid(s); m.colors = new Uint8Array(m.indices.length / 3).fill(slot); return m; };
    const r = await run([item('holder', paint(holder, 1)), item('ball', paint(ball, 3))]);
    expect(r.report.bodies).toBe(1);
    expect(r.report.cavitiesFilled).toBeLessThan(5);
    expect(r.solid.volume() / block.add(ball).volume()).toBeCloseTo(1, 2);
    const m = fromSolid(r.solid);
    expect(new Set(m.colors)).toEqual(new Set([1, 3]));
  });

  it('keeps a hollow model hollow', async () => {
    const wasm = await getKernel();
    const shell = wasm.Manifold.sphere(40, 64).subtract(wasm.Manifold.sphere(36, 64));
    const [a, b] = shell.splitByPlane([0, 0, 1], 5);
    const r = await run([item('a', fromSolid(a)), item('b', fromSolid(b.translate([0, 0, -0.5])))]);
    expect(r.report.hollowsKept).toBe(1);
    expect(r.solid.volume() / shell.volume()).toBeCloseTo(1, 1);
  });

  it('joins faces picked by hand and undoes a wrong match', async () => {
    const wasm = await getKernel();
    const a = wasm.Manifold.cube([20, 30, 10]), b = wasm.Manifold.cube([20, 30, 25]).translate([200, 0, 0]);
    const s = new RejoinSession(wasm);
    await s.open([item('a', fromSolid(a)), item('b', fromSolid(b))]);
    let st = s.state();
    expect(st.joints.length).toBe(1);
    expect(st.joints[0].sure).toBe(false); // several faces match equally well
    st = s.edit({ kind: 'reject', joint: st.joints[0].id });
    for (let i = 0; i < 12 && st.joints.length; i++) st = s.edit({ kind: 'reject', joint: st.joints[0].id });
    expect(st.joints.length).toBe(0);
    st = s.edit({ kind: 'mate', a: 0, pa: [10, 15, 10], b: 1, pb: [210, 15, 0] });
    expect(st.joints[0].how).toBe('hand');
    const out = s.merge({ reach: 0.4 });
    const box = out.solid.boundingBox();
    expect([0, 1, 2].map((k) => Math.round(box.max[k] - box.min[k])).sort((x, y) => x - y)).toEqual([20, 30, 35]);
  });

  it('keeps painted colors on both sides of a seam', async () => {
    const wasm = await getKernel();
    const m = fromSolid(wasm.Manifold.cylinder(60, 12, 20, 64));
    m.colors = Uint8Array.from({ length: m.indices.length / 3 }, (_, t) => (m.positions[m.indices[t * 3] * 3] > 0 ? 2 : 4));
    const [a, b] = solidFromMesh(wasm, m).splitByPlane([0, 0, 1], 30);
    const r = await run([item('a', fromSolid(scatter(a, 1))), item('b', fromSolid(scatter(b, 3)))]);
    const out = fromSolid(r.solid);
    expect(new Set(out.colors)).toEqual(new Set([2, 4]));
    // The half-and-half paint tells the right turn from the other 23 a round face allows.
    expect(r.state.joints[0].gap).toBeLessThan(0.05);
    expect(r.solid.volume()).toBeCloseTo(wasm.Manifold.cylinder(60, 12, 20, 64).volume(), -2);
  });
});
