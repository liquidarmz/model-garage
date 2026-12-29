import { describe, expect, it } from 'vitest';
import { fromSolid, getKernel } from '../src/core/geometry';
import { computeBounds } from '../src/core/mesh';
import { fillPockets } from '../src/core/pockets';

describe('hollow sockets', () => {
  it('fills the space behind a thin slit but leaves an open hole alone', async () => {
    const k = await getKernel();
    // A 12 mm ball loose in a 16 mm socket, with a 1 mm slit around its stem; and an open 8 mm hole.
    const block = k.Manifold.cube([60, 40, 40], true).subtract(k.Manifold.sphere(16, 40).translate([-10, 0, 0])).subtract(k.Manifold.cylinder(40, 5, 5, 40).translate([-10, 0, 0]));
    const plug = k.Manifold.sphere(12, 40).add(k.Manifold.cylinder(30, 4, 4, 40)).add(k.Manifold.cube([1, 1, 34], true).translate([0, 0, -14])).translate([-10, 0, 0]);
    const solid = block.subtract(k.Manifold.cylinder(60, 4, 4, 40, true).translate([22, 0, 0])).add(plug);
    const mesh = fromSolid(solid), box = computeBounds(mesh.positions);
    const fill = fillPockets(k, mesh, [box]);
    expect(fill.length).toBe(1);
    const done = k.Manifold.union([solid, ...fill]);
    const gained = done.volume() - solid.volume(), pocket = (4 / 3) * Math.PI * (16 ** 3 - 12 ** 3);
    expect(gained).toBeGreaterThan(pocket * 0.8);
    expect(gained).toBeLessThan(pocket * 1.1);
    const drill = k.Manifold.cylinder(30, 3, 3, 30, true).translate([22, 0, 0]);
    expect(done.intersect(drill).volume()).toBeLessThan(1);
  });
});
