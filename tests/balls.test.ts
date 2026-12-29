import { describe, expect, it } from 'vitest';
import { findBalls } from '../src/core/balls';
import { fromSolid, getKernel } from '../src/core/geometry';
import { spread } from '../src/core/puzzle';

describe('ball joints', () => {
  it('finds a knob and the shallow socket it sits in', async () => {
    const k = await getKernel();
    const knob = k.Manifold.cube([80, 80, 20], true).add(k.Manifold.cylinder(20, 8, 8, 32).translate([5, 3, 5])).add(k.Manifold.sphere(20, 40).translate([5, 3, 40]));
    const cup = k.Manifold.cube([90, 90, 60], true).subtract(k.Manifold.sphere(20.4, 40).translate([-6, 4, 22]));
    const look = (m: typeof knob) => { const s = spread(fromSolid(m), 24000); return findBalls(s.p, s.n, 24000, s.each); };
    const a = look(knob).find((b) => !b.hollow)!, b = look(cup).find((x) => x.hollow)!;
    expect(a.r).toBeCloseTo(20, 0);
    expect(Math.hypot(a.center[0] - 5, a.center[1] - 3, a.center[2] - 40)).toBeLessThan(0.4);
    expect(b.r).toBeCloseTo(20.4, 0);
    expect(Math.hypot(b.center[0] + 6, b.center[1] - 4, b.center[2] - 22)).toBeLessThan(0.5);
  });
});
