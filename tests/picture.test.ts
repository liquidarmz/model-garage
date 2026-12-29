import { describe, expect, it } from 'vitest';
import { fromSolid, getKernel } from '../src/core/geometry';
import { followPictures } from '../src/core/guide';
import { type Mat4, IDENTITY, moveBy } from '../src/core/mat';
import type { TriMesh } from '../src/core/mesh';
import { findPegs } from '../src/core/pegs';
import { PictureJudge, cameraAt, dotted, readPicture } from '../src/core/picture';
import type { Mate } from '../src/core/puzzle';

const PALETTE = ['#D03030', '#2050C0', '#E8C020', '#202020'];
const paint = (m: TriMesh, slot: number): TriMesh => ({ ...m, colors: new Uint8Array(m.indices.length / 3).fill(slot) });

/** A body with a head, a flag that belongs at the shoulder but could also go at the foot, and a base. */
async function figure() {
  const k = await getKernel(), box = (x: number, y: number, z: number, slot: number) => paint(fromSolid(k.Manifold.cube([x, y, z], true)), slot);
  const meshes = [box(40, 24, 60, 0), box(20, 20, 20, 1), box(30, 8, 14, 2), box(70, 40, 8, 3)];
  const right = moveBy([35, 0, 18]), wrong = moveBy([35, 0, -20]);
  const places: Mat4[] = [IDENTITY, moveBy([0, 0, 40]), right, moveBy([0, 0, -34])];
  const mate = (b: number, matrix: Mat4, sure: boolean): Mate & { sure: boolean } => ({ a: 0, b, matrix, contact: 100, hint: 0, firm: true, sure });
  return { meshes, places, right, wrong, mates: [mate(1, places[1], true), mate(2, right, false), mate(3, places[3], true)], other: mate(2, wrong, false) };
}

/** A photo of an arrangement: painted spots on a gray backdrop. */
function photo(meshes: TriMesh[], places: Mat4[], toward: [number, number, number]) {
  const W = 260, data = new Uint8ClampedArray(W * W * 4), depth = new Float32Array(W * W).fill(-Infinity), cam = cameraAt(toward);
  for (let i = 0; i < W * W; i++) data.set([176, 178, 180, 255], i * 4);
  dotted(meshes, 400000).forEach((d, i) => {
    const m = places[i], hex = parseInt(PALETTE[d.c[0]].slice(1), 16);
    for (let s = 0; s < d.count; s++) {
      const q = [0, 1, 2].map((r) => m[r] * d.p[s * 3] + m[4 + r] * d.p[s * 3 + 1] + m[8 + r] * d.p[s * 3 + 2] + m[12 + r]);
      const at = (v: number[]) => v[0] * q[0] + v[1] * q[1] + v[2] * q[2], x = Math.round(W / 2 + at(cam.right) * 1.7), y = Math.round(W / 2 + at(cam.down) * 1.7), z = at(cam.toward), o = y * W + x;
      if (z > depth[o]) { depth[o] = z; data.set([hex >> 16, (hex >> 8) & 255, hex & 255, 255], o * 4); }
    }
  }, 60000);
  return { width: W, height: W, data };
}
const rules = { clash: () => 0, worth: (m: Mate) => m.contact };
const unit = (x: number, y: number, z: number) => { const l = Math.hypot(x, y, z); return [x / l, y / l, z / l] as [number, number, number]; };

describe('a picture of the finished model', () => {
  it('moves a piece to where one picture shows it, and leaves a right one alone', async () => {
    const f = await figure(), image = photo(f.meshes, f.places, unit(0.5, -1, 0.25));
    const judge = () => [new PictureJudge(readPicture(image), dotted(f.meshes), PALETTE)], sizes = [57600, 8000, 3360, 22400];
    const off = f.places.slice();
    off[2] = f.wrong;
    const used = [f.mates[0], f.other, f.mates[2]], all = [...f.mates, f.other];
    const fixed = followPictures(judge(), sizes, off, used, all, rules);
    expect(fixed.moved).toEqual([2]);
    expect(fixed.places[2]!.slice(12, 15)).toEqual(f.right.slice(12, 15));
    const kept = followPictures(judge(), sizes, f.places, f.mates, all, rules);
    expect(kept.moved).toEqual([]);
    expect(kept.after).toBeGreaterThan(0.8);
  }, 60000);

  it('is not misled by a second picture of something else', async () => {
    const f = await figure(), good = photo(f.meshes, f.places, unit(0.5, -1, 0.25));
    const k = await getKernel(), ball = photo([paint(fromSolid(k.Manifold.cylinder(6, 60, 60, 60)), 2)], [IDENTITY], unit(0, 0, 1));
    const dots = dotted(f.meshes), off = f.places.slice();
    off[2] = f.wrong;
    const r = followPictures([good, ball].map((g) => new PictureJudge(readPicture(g), dots, PALETTE)), [57600, 8000, 3360, 22400], off, [f.mates[0], f.other, f.mates[2]], [...f.mates, f.other], rules);
    expect(r.moved).toEqual([2]);
    expect(r.views.length).toBe(2);
  }, 60000);
});

describe('pegs', () => {
  it('finds a peg and the hole it goes into by the size of their ends', async () => {
    const k = await getKernel();
    const peg = fromSolid(k.Manifold.cube([40, 40, 10], true).add(k.Manifold.cylinder(8, 4, 4, 40).translate([0, 0, 5])));
    const hole = fromSolid(k.Manifold.cube([40, 40, 20], true).subtract(k.Manifold.cylinder(8, 4.1, 4.1, 40).translate([0, 0, 2])));
    const a = findPegs(peg).find((p) => p.kind === 'peg' && Math.abs(p.area - 50) < 2), b = findPegs(hole).find((p) => p.kind === 'hole');
    expect(a?.center[2]).toBeCloseTo(13, 1);
    expect(b?.center[2]).toBeCloseTo(2, 1);
    expect(Math.abs(Math.log(a!.area / b!.area))).toBeLessThan(0.12);
  }, 60000);
});
