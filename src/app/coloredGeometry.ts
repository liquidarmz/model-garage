import { useEffect, useMemo } from 'react';
import * as THREE from 'three';
import type { TriMesh } from '../core/mesh';

/** Non-indexed geometry with per-vertex colors, one color per triangle. */
export function useColoredGeometry(mesh: TriMesh, colors: Uint8Array, palette: string[], version: number, tint?: string) {
  const geom = useMemo(() => {
    const g = new THREE.BufferGeometry();
    const n = mesh.indices.length;
    const pos = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const v = mesh.indices[i] * 3;
      pos[i * 3] = mesh.positions[v];
      pos[i * 3 + 1] = mesh.positions[v + 1];
      pos[i * 3 + 2] = mesh.positions[v + 2];
    }
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
    g.computeVertexNormals();
    g.computeBoundingBox();
    g.computeBoundingSphere();
    return g;
  }, [mesh]);
  useEffect(() => {
    const attr = geom.getAttribute('color') as THREE.BufferAttribute;
    const arr = attr.array as Float32Array;
    const pal = palette.map((c) => new THREE.Color(c));
    const tintC = tint ? new THREE.Color(tint) : null;
    const tris = colors.length;
    for (let t = 0; t < tris; t++) {
      const slot = colors[t];
      // Unpainted (slot 0) shows the part's tint while chopping so parts are easy to tell apart.
      const c = slot === 0 && tintC ? tintC : pal[slot] ?? pal[0];
      for (let k = 0; k < 3; k++) {
        arr[(t * 3 + k) * 3] = c.r;
        arr[(t * 3 + k) * 3 + 1] = c.g;
        arr[(t * 3 + k) * 3 + 2] = c.b;
      }
    }
    attr.needsUpdate = true;
  }, [geom, colors, palette, version, tint]);
  useEffect(() => () => geom.dispose(), [geom]);
  return geom;
}
