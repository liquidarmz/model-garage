import { describe, it, expect } from 'vitest';
import { getKernel, fromSolid, toSolid, solidBounds, type Manifold } from '../src/core/geometry';
import { suggestPlans, shortlist, completePlan, PRESETS } from '../src/core/smartcut';
import { buildParts, newId, type CutSpec } from '../src/core/pipeline';
import { DEFAULT_CONNECTOR } from '../src/core/connectors';
import { PRINTERS } from '../src/core/printers';
import { analyzeMesh, type TriMesh } from '../src/core/mesh';
import { PaintMemory, type PaintSource } from '../src/core/paintTransfer';
import { isProject, packProject, unpackProject } from '../src/core/project';
import { chopPrompt, readChop } from '../src/app/chopPlan';

const P2S = PRINTERS[0];

/** A figure whose raised arm stands beside its head, both above the shoulder. */
async function figure(tilt = 0): Promise<Manifold> {
  const { Manifold: M } = await getKernel();
  return M.union([
    M.cylinder(120, 28, 40, 48), M.cylinder(24, 11, 11, 48).translate([0, 0, 115]), M.sphere(28, 48).translate([0, 0, 160]),
    M.sphere(16, 48).translate([40, 0, 105]), M.cylinder(95, 13, 13, 48).translate([52, 0, 100]), M.cube([40, 20, 20], true).translate([38, 0, 108]),
  ]).rotate([tilt, tilt * 0.7, 0]);
}

const neckCut = (): CutSpec => ({ id: newId('cut'), plane: { normal: [0, 0, 1], offset: 128 }, anchor: [0, 0, 128], neck: 0.6, reasons: [] });
const partsOf = async (s: Manifold, cuts: CutSpec[]) => (await buildParts(s, cuts, DEFAULT_CONNECTOR)).parts.filter((p) => p.kind === 'part');

/** Painted area on the model's own skin. New faces (the cut and connector holes, by the neck's axis) are left out. */
function areaBySlot(m: TriMesh, colors: Uint8Array): number[] {
  const out = [0, 0, 0, 0], p = m.positions;
  for (let t = 0; t < colors.length; t++) {
    const [a, b, c] = [0, 1, 2].map((k) => m.indices[t * 3 + k] * 3);
    const [x, y, z] = [0, 1, 2].map((k) => (p[a + k] + p[b + k] + p[c + k]) / 3);
    if (Math.hypot(x, y) < 11.5 && z < 145) continue;
    const u = [0, 1, 2].map((k) => p[b + k] - p[a + k]), v = [0, 1, 2].map((k) => p[c + k] - p[a + k]);
    out[colors[t]] += Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) / 2;
  }
  return out;
}

describe('local cuts', () => {
  it('cuts the neck without severing the raised arm beside it', async () => {
    const parts = await partsOf(await figure(), [neckCut()]);
    expect(parts.length).toBe(2);
    // The arm still reaches 195 mm on the body.
    expect(Math.max(...parts.map((p) => solidBounds(p.solid)).filter((b) => b.min[2] < 1).map((b) => b.max[2]))).toBeGreaterThan(190);
    for (const p of parts) expect(analyzeMesh(fromSolid(p.solid)).watertight).toBe(true);
  });

  it('cuts everything the plane meets when asked to', async () => {
    expect((await partsOf(await figure(), [{ ...neckCut(), across: true }])).length).toBe(3);
  });

  it('finds cuts on a leaning figure', async () => {
    const plans = await suggestPlans(await figure(30), P2S);
    expect(plans.find((p) => p.preset.kind === 'hidden')!.cuts.length).toBeGreaterThan(0);
  }, 30_000);
});

describe('honest numbers', () => {
  it('gives no hidden-seam score to a model with no seams', async () => {
    const { Manifold: M } = await getKernel();
    const plan = await completePlan(M.sphere(20, 32), P2S, [], PRESETS[0]);
    expect(plan.cuts.length).toBe(0);
    expect(plan.scores.hidden).toBeNull();
  });

  it('drops loose dust and says so', async () => {
    const { Manifold: M } = await getKernel();
    const dusty = [M.sphere(20, 32), ...[0, 1, 2].map((i) => M.cube([0.3, 0.3, 0.3]).translate([30 + i, 0, 0]))].map(fromSolid);
    const r = await toSolid(dusty);
    expect(r.solid.decompose().length).toBe(1);
    expect(r.repaired.join(' ')).toMatch(/3/);
  });
});

describe('kept paint', () => {
  it('survives connectors and a moved seam', async () => {
    const whole = fromSolid(await figure());
    const colors = new Uint8Array(whole.indices.length / 3);
    for (let t = 0; t < colors.length; t++) if (whole.positions[whole.indices[t * 3] * 3 + 2] > 140) colors[t] = 2;
    const before = areaBySlot(whole, colors)[2];
    const memory = new PaintMemory([{ mesh: whole, colors }]);
    for (const offset of [128, 129]) {
      const cut = { ...neckCut(), plane: { normal: [0, 0, 1] as [number, number, number], offset }, anchor: [0, 0, offset] as [number, number, number] };
      const after = (await partsOf(await figure(), [cut])).map((p) => memory.repaint(fromSolid(p.solid))).reduce((s, r) => s + areaBySlot(r.mesh, r.colors)[2], 0);
      expect(Math.abs(after - before) / before).toBeLessThan(0.001);
    }
  });

  it('comes back from a saved project', async () => {
    const whole = fromSolid(await figure());
    const paint: PaintSource[] = [{ mesh: whole, colors: new Uint8Array(whole.indices.length / 3).map((_, i) => i % 4) }];
    const info = { fileName: 'Fig', repairs: [], printer: P2S.id, cuts: [neckCut()], connector: DEFAULT_CONNECTOR, connectorsApplied: true, palette: ['#fff'], slotCount: 4 };
    const bytes = await packProject(whole, info, paint);
    const zip = await isProject(bytes.slice().buffer as ArrayBuffer);
    const back = await unpackProject(zip!);
    expect(back.whole).toEqual(whole);
    expect(back.paint).toEqual(paint);
    expect(back.info).toMatchObject(info);
    expect(await isProject(new ArrayBuffer(100))).toBeNull();
  });
});

describe("Claude's plan", () => {
  it('uses only cuts that exist, once each, and keeps the names', async () => {
    const choices = await shortlist(await figure());
    expect(choices.length).toBeGreaterThan(1);
    const { cuts } = readChop({ body: 'Body', cuts: [{ number: 1, piece: 'Head', why: 'Under the chin' }, { number: 1, piece: 'Again' }, { number: 999, piece: 'Ghost' }, null], summary: 'ok' }, choices);
    expect(cuts.length).toBe(1);
    expect(cuts[0]).toMatchObject({ frees: 'Head', from: 'Body' });
    expect(() => readChop({ cuts: [{ number: 999 }] }, choices)).toThrow();
    expect(() => readChop('nonsense', choices)).toThrow();
    expect(chopPrompt(choices, { printer: P2S, note: 'leave the arms on', size: [80, 80, 195] }, 4)).toContain('"leave the arms on"');
  }, 30_000);
});
