import { describe, expect, it } from 'vitest';
import { TriTree } from '../src/core/bvh';
import { fromSolid, getKernel } from '../src/core/geometry';
import { NEAR, Zones } from '../src/core/zones';

describe('space around a piece', () => {
  it('never calls a point far when it is close, and tells inside from outside', async () => {
    const k = await getKernel();
    const mesh = fromSolid(k.Manifold.cube([60, 40, 30], true).rotate([20, 35, 10]).subtract(k.Manifold.sphere(12, 30).translate([10, 5, 8])));
    const z = new Zones(mesh), tree = new TriTree(mesh);
    let far = 0;
    for (let i = 0; i < 4000; i++) {
      const p = [0.5545497, 0.308517, 0.7548777].map((g) => ((((i + 1) * g) % 1) - 0.5) * 90) as [number, number, number];
      const kind = z.at(...p);
      if (!kind) continue;
      far++;
      expect(tree.closest(...p, NEAR)).toBeNull();
      expect(tree.inside(p)).toBe(kind === 2);
    }
    expect(far).toBeGreaterThan(2000);
  });
});
