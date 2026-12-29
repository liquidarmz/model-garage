import { useEffect, useMemo } from 'react';
import { type ThreeEvent, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import type { RejoinView } from './store';
import { useColoredGeometry } from './coloredGeometry';

export const TINTS = ['#9FB7D9', '#E0A96D', '#9CCB9A', '#D99AB5', '#C9B6E4', '#E6D27A', '#8FD1CF', '#E39A8D'];

interface SceneProps {
  view: RejoinView;
  palette: string[];
  onPick(piece: number, at: [number, number, number]): void;
  /** Give unpainted pieces a tint so they are easy to tell apart, until one is given a filament. */
  tint: boolean;
  /** Look from here, in the space the pieces are placed in. Every new object turns the view again. */
  aim?: { toward: [number, number, number] } | null;
}

function Piece({ view, palette, onPick: pick, tint, index, offset }: SceneProps & { index: number; offset: THREE.Vector3 }) {
  const piece = view.pieces[index];
  const flat = piece.slot ?? (piece.painted || !tint ? null : -1);
  const colors = useMemo(() => (flat === null ? piece.mesh.colors ?? new Uint8Array(piece.mesh.indices.length / 3) : new Uint8Array(piece.mesh.indices.length / 3).fill(Math.max(0, flat))), [piece.mesh, flat]);
  const shades = useMemo(() => (flat === -1 ? [TINTS[index % TINTS.length]] : palette), [flat, index, palette]);
  const geom = useColoredGeometry(piece.mesh, colors, shades, 0);
  const matrix = useMemo(() => new THREE.Matrix4().makeTranslation(offset).multiply(new THREE.Matrix4().fromArray(piece.matrix)), [piece.matrix, offset]);
  const joint = view.joints.find((j) => j.id === view.selected);
  const lit = joint ? joint.a === index || joint.b === index : view.picking?.[0]?.piece === index;
  const click = (e: ThreeEvent<MouseEvent>) => {
    // Ignore the end of a drag that turned the view.
    if (!view.picking || e.delta > 4) return;
    e.stopPropagation();
    const p = e.object.worldToLocal(e.point.clone());
    pick(index, [p.x, p.y, p.z]);
  };
  return (
    <mesh geometry={geom} matrixAutoUpdate={false} matrix={matrix} onClick={click} castShadow receiveShadow>
      <meshStandardMaterial vertexColors roughness={0.55} metalness={0.05} emissive={lit ? '#3a4a66' : '#000000'}
        transparent={!piece.include} opacity={piece.include ? 1 : 0.2} depthWrite={piece.include} />
    </mesh>
  );
}

/** The pieces in the positions worked out so far, pulled apart by the spread slider. */
export function RejoinScene({ view, palette, onPick, tint, aim }: SceneProps) {
  const { camera, controls } = useThree() as unknown as { camera: THREE.PerspectiveCamera; controls: { target: THREE.Vector3; update(): void } | null };
  const boxes = useMemo(() => view.pieces.map((p) => {
    const box = new THREE.Box3();
    const v = new THREE.Vector3(), m = new THREE.Matrix4().fromArray(p.matrix), pos = p.mesh.positions;
    const step = 3 * Math.max(1, Math.floor(pos.length / 30000));
    for (let i = 0; i < pos.length; i += step) box.expandByPoint(v.set(pos[i], pos[i + 1], pos[i + 2]).applyMatrix4(m));
    return box;
  }), [view.pieces]);
  const { base, size, offsets } = useMemo(() => {
    // Frame the joined pieces; ones without a place line up beside them.
    const all = boxes.reduce((a, b, i) => (view.pieces[i].connected ? a.union(b) : a), new THREE.Box3());
    const mid = all.getCenter(new THREE.Vector3());
    const span = Math.max(...all.getSize(new THREE.Vector3()).toArray(), 1);
    // Center the set over the plate.
    const shift = new THREE.Vector3(-mid.x, -mid.y, -all.min.z);
    let side = all.max.x + shift.x + span * (0.12 + 0.35 * view.spread);
    return {
      base: shift, size: span,
      offsets: boxes.map((b, i) => {
        if (!view.pieces[i].connected) {
          const c = b.getCenter(new THREE.Vector3()), at = side - b.min.x;
          side += b.max.x - b.min.x + span * 0.06;
          return new THREE.Vector3(at, -c.y, -b.min.z);
        }
        const d = b.getCenter(new THREE.Vector3()).sub(mid);
        const l = d.length();
        return d.multiplyScalar(l > 1e-3 ? (span * 0.6 * view.spread) / l : 0).add(shift).add(new THREE.Vector3(0, 0, span * 0.3 * view.spread));
      }),
    };
  }, [boxes, view.spread, view.pieces]);
  const count = view.pieces.length;
  useEffect(() => {
    const target = new THREE.Vector3(0, size * 0.5, 0);
    camera.position.set(size * 1.0, size * 1.15, size * 1.7);
    camera.near = size / 100;
    camera.far = size * 40;
    camera.updateProjectionMatrix();
    if (controls) { controls.target.copy(target); controls.update(); }
    // Reframe only when the arrangement's size changes, not on every slider move.
  }, [size, count, camera, controls]);
  useEffect(() => {
    if (!aim) return;
    const [x, y, z] = aim.toward, target = new THREE.Vector3(0, size * 0.5, 0);
    // The plate lies flat in the scene, so up is Y here and Z for the pieces.
    camera.position.set(x, z, -y).multiplyScalar(size * 2.1).add(target);
    if (controls) { controls.target.copy(target); controls.update(); }
  }, [aim, size, camera, controls]);
  return (
    <>
      {view.pieces.map((_, i) => <Piece key={i} view={view} palette={palette} onPick={onPick} tint={tint} index={i} offset={offsets[i]} />)}
      {view.joints.filter((j) => j.id === view.selected).map((j) => (
        <mesh key={j.id} position={new THREE.Vector3(...j.at).add(base).add(new THREE.Vector3(0, 0, size * 0.3 * view.spread))} renderOrder={10}>
          <sphereGeometry args={[size * 0.014, 20, 14]} />
          <meshBasicMaterial color={j.sure ? '#3fb97b' : '#f2b33d'} depthTest={false} transparent />
        </mesh>
      ))}
    </>
  );
}
