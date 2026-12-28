import { describe, it, expect } from 'vitest';
import { getKernel, fromSolid, solidFromMesh, toSolid } from '../src/core/geometry';
import { readPaintCode } from '../src/core/paint';
import { paintCode } from '../src/core/export3mf';

describe('colors carried by solids', () => {
  it('keeps shape and colors through cuts and joins', async () => {
    const wasm = await getKernel();
    const ball = wasm.Manifold.sphere(20, 64);
    const mesh = fromSolid(ball);
    // Paint the top half red (1), the rest blue (2).
    mesh.colors = Uint8Array.from({ length: mesh.indices.length / 3 }, (_, t) => (mesh.positions[mesh.indices[t * 3] * 3 + 2] > 0 ? 1 : 2));
    const solid = solidFromMesh(wasm, mesh);
    const cut = solid.subtract(wasm.Manifold.cube([5, 5, 100], true)).rotate([0, 0, 30]);
    expect(cut.volume()).toBeCloseTo(ball.subtract(wasm.Manifold.cube([5, 5, 100], true)).volume(), 1);
    const out = fromSolid(cut);
    expect(new Set(out.colors)).toEqual(new Set([1, 2]));
    const hole = new Set<number>(), c30 = Math.cos(Math.PI / 6), s30 = 0.5;
    for (let t = 0; t < out.colors!.length; t++) {
      const [x, y] = [0, 1].map((k) => [0, 1, 2].reduce((n, v) => n + out.positions[out.indices[t * 3 + v] * 3 + k], 0) / 3);
      // Walls of the hole are new surface: one color, the main one.
      if (Math.max(...[x * c30 + y * s30, y * c30 - x * s30].map(Math.abs)) < 2.6) { hole.add(out.colors![t]); continue; }
      const z = (out.positions[out.indices[t * 3] * 3 + 2] + out.positions[out.indices[t * 3 + 1] * 3 + 2] + out.positions[out.indices[t * 3 + 2] * 3 + 2]) / 3;
      if (out.colors![t] === 1) expect(z).toBeGreaterThan(-3);
      if (out.colors![t] === 2) expect(z).toBeLessThan(3);
    }
    expect(hole.size).toBe(1);
  });

  it('reads slicer paint codes back', () => {
    for (let s = 0; s < 16; s++) expect(readPaintCode(paintCode(s))).toBe(s);
    expect(readPaintCode('2C5C5C5C35C5C5C3')).toBe(7); // mostly filament 8, a corner of filament 5
  });

  it('caps a ring-shaped opening as a ring', async () => {
    const wasm = await getKernel();
    const tube = wasm.Manifold.cylinder(30, 10, 10, 48).subtract(wasm.Manifold.cylinder(40, 6, 6, 48).translate([0, 0, -5]));
    const m = fromSolid(tube);
    const open: number[] = [];
    for (let t = 0; t < m.indices.length; t += 3) if (![0, 1, 2].every((k) => m.positions[m.indices[t + k] * 3 + 2] < 1e-6)) open.push(m.indices[t], m.indices[t + 1], m.indices[t + 2]);
    expect(open.length).toBeLessThan(m.indices.length);
    const { solid } = await toSolid({ positions: m.positions, indices: Uint32Array.from(open) });
    expect(solid.volume()).toBeCloseTo(tube.volume(), 0);
    expect(solid.genus()).toBe(1);
  });

  it('rebuilds a piece that cannot be stitched', { timeout: 60_000 }, async () => {
    const wasm = await getKernel();
    const m = fromSolid(wasm.Manifold.sphere(20, 48));
    // Triangle soup with random jitter: nothing lines up any more.
    const pos = new Float32Array(m.indices.length * 3);
    let seed = 1;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 0.3;
    m.indices.forEach((v, i) => { for (let k = 0; k < 3; k++) pos[i * 3 + k] = m.positions[v * 3 + k] + rnd(); });
    const { solid, repaired } = await toSolid({ positions: pos, indices: Uint32Array.from(pos.length / 3 ? Array(pos.length / 3).keys() : []) });
    expect(Math.abs(solid.volume() / wasm.Manifold.sphere(20, 48).volume() - 1)).toBeLessThan(0.05);
    expect(repaired.join(' ')).toMatch(/Rebuilt a badly damaged/);
  });
});
