import { useMemo } from 'react';
import { Canvas } from '@react-three/fiber';
import { Grid, OrbitControls } from '@react-three/drei';
import { PictureCard } from './Pictures';
import { usePlans } from './planStore';
import { RejoinScene, TINTS } from './RejoinScene';
import type { RejoinView } from './store';

/** A file in a single color shows its pieces in tints, so they can be told apart. */
const useTint = (view: RejoinView | null) => useMemo(() => {
  const seen = new Set<number>();
  for (const p of view?.pieces ?? []) for (const c of p.mesh.colors ?? [0]) seen.add(c);
  return seen.size < 2;
  // Only the meshes matter, and those stay the same while pieces move.
  // eslint-disable-next-line react-hooks/exhaustive-deps
}, [view?.pieces.length, view?.name]);

/** The pieces in 3D, sliding into place. */
export function AssembleView() {
  const view = usePlans((s) => s.puzzle);
  const palette = usePlans((s) => s.palette);
  const pick = usePlans((s) => s.pickFace);
  const tint = useTint(view);
  const aim = usePlans((s) => s.aim);
  if (!view) return null;
  return (
    <Canvas shadows camera={{ fov: 40, position: [200, 220, 340] }} style={{ background: 'radial-gradient(circle at 50% 35%, #1f2530 0%, #12151b 70%)' }}>
      <hemisphereLight args={['#dfe8ff', '#1b1e24', 0.8]} />
      <directionalLight position={[300, 600, 400]} intensity={1.6} />
      <directionalLight position={[-400, 200, -300]} intensity={0.6} />
      <group rotation={[-Math.PI / 2, 0, 0]}>
        <Grid rotation={[Math.PI / 2, 0, 0]} args={[600, 600]} cellSize={10} sectionSize={50} cellColor="#2b313c" sectionColor="#3a4353" fadeDistance={1400} infiniteGrid />
        <RejoinScene view={view} palette={palette} onPick={pick} tint={tint} aim={aim} />
      </group>
      <OrbitControls makeDefault enableDamping dampingFactor={0.12} />
    </Canvas>
  );
}

export function AssemblePanel() {
  const { puzzle, palette, busy, setPuzzle, edit, colorPiece, fuse, keepApart } = usePlans();
  const tint = useTint(puzzle);
  if (!puzzle) return null;
  const { pieces, joints, picking, selected } = puzzle;
  const on = pieces.filter((p) => p.include), homeless = on.filter((p) => !p.connected).length;
  const placed = pieces.filter((p) => p.connected).length, guesses = joints.filter((j) => !j.sure);
  const color = (i: number) => {
    const p = pieces[i];
    if (p.slot !== null) return palette[p.slot];
    return tint ? TINTS[i % TINTS.length] : palette[p.mesh.colors?.[0] ?? 0];
  };
  return (
    <div className="panel-body">
      <div>
        <h2>{guesses.length ? `Best guess: ${placed} of ${pieces.length} pieces placed` : placed === pieces.length ? `All ${placed} pieces fit together` : `${placed} of ${pieces.length} pieces fit together`}</h2>
        <p className="muted">{guesses.length ? 'Some joints were hard to read. Turn the model and check it before you make it one piece.' : 'Turn the model to check it. If it looks right, make it one piece.'}</p>
      </div>

      <button className="primary big wide" disabled={!!busy || on.length < 2 || homeless > 0} onClick={() => void fuse()}>Make it one piece</button>
      {homeless > 0 && <p className="badge warn">{homeless === 1 ? 'One piece that is switched on has' : `${homeless} pieces that are switched on have`} no place yet. Join {homeless === 1 ? 'it' : 'them'} by hand below, or switch {homeless === 1 ? 'it' : 'them'} off.</p>}

      <PictureCard />

      <label className="slider">Pull the pieces apart
        <input type="range" min={0} max={1} step={0.01} value={puzzle.spread} onChange={(e) => setPuzzle({ spread: +e.target.value })} />
      </label>

      {guesses.length > 0 && (
        <div className="card guess">
          <div className="card-title">{guesses.length === 1 ? 'Check this joint' : `Check these ${guesses.length} joints`}</div>
          <p className='muted small'>{guesses.length === 1 ? 'This one could go more than one way. Pick it to see where it is' : 'These could go more than one way. Pick one to see where it is'}, then try the next fit until it looks right.</p>
          <ul className="seams">
            {guesses.map((j) => (
              <li key={j.id} className={selected === j.id ? 'sel' : ''}>
                <button className="seam-title" aria-expanded={selected === j.id} onClick={() => setPuzzle({ selected: selected === j.id ? null : j.id })}>{pieces[j.a].name} + {pieces[j.b].name}</button>
                {selected === j.id && (
                  <div className="row seam-edit">
                    {j.turns > 1 && <button className="small" disabled={!!busy} onClick={() => void edit({ kind: 'turn', joint: j.id })}>Next fit</button>}
                    {j.how !== 'placed' && <button className="small danger" disabled={!!busy} onClick={() => void edit({ kind: 'reject', joint: j.id })}>Does not go here</button>}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="card">
        <div className="card-title">Pieces and colors</div>
        <ul className="piece-list">
          {pieces.map((p, i) => (
            <li key={i}>
              <label className="check">
                <input type="checkbox" checked={p.include} disabled={!!busy} onChange={(e) => void edit({ kind: 'include', piece: i, on: e.target.checked })} />
                <span>{p.name}</span>
              </label>
              {!p.connected && <em>{p.include ? 'no place yet' : 'left out'}</em>}
              {p.painted && p.slot === null
                ? <small>painted</small>
                : <input type="color" className="chip" value={color(i).slice(0, 7)} disabled={!!busy} aria-label={`Color of ${p.name}`} title="Change the color" onChange={(e) => void colorPiece(i, e.target.value)} />}
            </li>
          ))}
        </ul>
        {tint && <p className="hint">The file has one color. The tints only tell the pieces apart until you pick a color for a piece.</p>}
      </div>

      {picking
        ? (
          <div className="plan-wait">
            <span>{picking.length ? 'Now click the matching flat face on the other piece.' : 'Click the flat face that should be joined.'}</span>
            <button className="ghost small" onClick={() => setPuzzle({ picking: null })}>Stop</button>
          </div>
        )
        : <button className="ghost" disabled={!!busy} onClick={() => setPuzzle({ picking: [], selected: null, spread: Math.max(puzzle.spread, 0.4) })}>Join two pieces by hand</button>}
      <button className="linkish" disabled={!!busy} onClick={() => void keepApart()}>Print the pieces separately instead</button>
    </div>
  );
}
