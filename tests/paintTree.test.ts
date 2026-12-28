import { describe, expect, it } from 'vitest';
import { expandPaint, mainState, parsePaintTree } from '../src/core/paintTree';
import { flushVolume } from '../src/core/flush';
import { type TriMesh, analyzeMesh } from '../src/core/mesh';

const tetra: TriMesh = {
  positions: new Float32Array([0, 0, 0, 20, 0, 0, 0, 20, 0, 0, 0, 20]),
  indices: new Uint32Array([0, 2, 1, 0, 1, 3, 1, 2, 3, 0, 3, 2]),
};

describe('brush paint from slicer files', () => {
  it('reads whole-triangle codes', () => {
    expect(mainState(parsePaintTree('4'))).toBe(1);
    expect(mainState(parsePaintTree('8'))).toBe(2);
    expect(mainState(parsePaintTree('0C'))).toBe(3);
  });

  it('splits a partly painted triangle and keeps the mesh closed', () => {
    // Digits run from the last to the first: split into four, then four children: two plain, two in filament 2.
    const node = parsePaintTree('88003');
    expect(mainState(node)).toBeGreaterThanOrEqual(0);
    const out = expandPaint(tetra, new Map([[0, '88003']]), new Uint8Array([0, 0, 0, 0]), 0.3);
    expect(out.indices.length / 3).toBeGreaterThan(4);
    expect(new Set([...out.slots].map((s) => Math.max(0, s)))).toEqual(new Set([0, 1]));
    const h = analyzeMesh({ positions: out.positions, indices: out.indices });
    expect(h.openEdges).toBe(0);
  });
});

describe('purge volumes', () => {
  it('ask for more when going from dark to light', () => {
    expect(flushVolume('#000000', '#FFFFFF', 100)).toBeGreaterThan(flushVolume('#FFFFFF', '#000000', 100) * 2);
    expect(flushVolume('#777777', '#787878', 100)).toBeLessThan(200);
  });
});
