import { useState } from 'react';
import type { MergeReport } from '../core/rejoin';
import { useStore } from './store';

const mm = (v: number) => (v < 0.05 ? '0' : v.toFixed(v < 1 ? 2 : 1));

/** Puts a model that arrived in pieces back together. */
export function RejoinPanel() {
  const view = useStore((s) => s.rejoin)!;
  const busy = useStore((s) => !!s.busy);
  const palette = useStore((s) => s.palette);
  const slotCount = useStore((s) => s.slotCount);
  const edit = useStore((s) => s.editRejoin);
  const setView = useStore((s) => s.setRejoin);
  const colorPieces = useStore((s) => s.colorPieces);
  const finish = useStore((s) => s.finishRejoin);
  const close = useStore((s) => s.closeRejoin);
  const { pieces, joints, picking, selected } = view;
  const used = pieces.filter((p) => p.include);
  const loose = used.filter((p) => !p.connected);
  const check = joints.filter((j) => !j.sure).length;
  const plain = pieces.some((p) => !p.painted);
  return (
    <div className="panel-body">
      <h2>Rejoin the pieces</h2>
      <p className="muted">
        {loose.length === 0
          ? `All ${used.length} pieces fit together.${check ? ` ${check === 1 ? 'One joint could go' : `${check} joints could go`} more than one way, so give ${check === 1 ? 'it' : 'them'} a look.` : ''}`
          : `${loose.length} of ${used.length} pieces still need a place. Join them by hand, or leave them out.`}
      </p>
      <label className="slider">Spread pieces
        <input type="range" min={0} max={1} step={0.01} value={view.spread} onChange={(e) => setView({ spread: +e.target.value })} />
      </label>

      <div className="card">
        <div className="card-title">Pieces</div>
        <ul className="piece-list">
          {pieces.map((p, i) => (
            <li key={i}>
              <label className="check">
                <input type="checkbox" checked={p.include} disabled={busy} onChange={(e) => edit({ kind: 'include', piece: i, on: e.target.checked })} />
                <span>{p.name}</span>
              </label>
              {p.painted
                ? <small>painted</small>
                : <PieceColor slot={p.slot} colors={palette.slice(0, slotCount)} disabled={busy} onPick={(slot) => edit({ kind: 'slot', piece: i, slot })} name={p.name} />}
              {!p.connected && <em>{p.include ? 'not joined yet' : 'left out'}</em>}
              {p.notes.length > 0 && <small className="notes">{p.notes.join('. ')}</small>}
            </li>
          ))}
        </ul>
        {plain && <button className="ghost" disabled={busy} onClick={colorPieces}>Give each piece its own color</button>}
      </div>

      <div className="card">
        <div className="card-title">Joints</div>
        {!joints.length && <p className="muted small">No matching faces found yet.</p>}
        <ul className="seams">
          {joints.map((j) => {
            const open = j.id === selected;
            return (
              <li key={j.id} className={open ? 'sel' : ''}>
                <button className="seam-title" onClick={() => setView({ selected: open ? null : j.id })}>
                  <span>{pieces[j.a].name} + {pieces[j.b].name}</span>
                  <small className={j.sure ? '' : 'look'}>
                    {j.how === 'placed' ? 'Already in place' : j.how === 'hand' ? 'Joined by hand' : j.sure ? 'Matched by shape' : 'Matched, worth a look'}
                    {j.gap > 0.05 ? `, ${mm(j.gap)} mm gap will be filled` : ''}
                  </small>
                </button>
                {open && <JointEditor id={j.id} gap={j.gap} turns={j.turns} flat={j.flat} how={j.how} />}
              </li>
            );
          })}
        </ul>
        {picking
          ? (
            <div className="plan-wait">
              <span>{picking.length ? `Now click the matching face on the other piece.` : 'Click the cut face on the first piece.'}</span>
              <button className="ghost small" onClick={() => setView({ picking: null })}>Stop</button>
            </div>
          )
          : <button className="ghost" disabled={busy} onClick={() => setView({ picking: [], selected: null, spread: Math.max(view.spread, 0.4) })}>Join two faces by hand</button>}
      </div>

      <label className="slider">Close gaps up to {view.reach.toFixed(1)} mm on curved seams
        <input type="range" min={0.1} max={1.5} step={0.1} value={view.reach} onChange={(e) => setView({ reach: +e.target.value })} />
      </label>
      <p className="hint">Flat cuts are bridged up to 5 mm. Old pin, dowel and magnet holes inside the joints are filled in.</p>
      <button className="primary wide" disabled={busy || used.length < 2} onClick={finish}>Make it one piece</button>
      <button className="ghost wide" disabled={busy} onClick={close}>Cancel</button>
    </div>
  );
}

function JointEditor({ id, gap, turns, flat, how }: { id: number; gap: number; turns: number; flat: boolean; how: string }) {
  const edit = useStore((s) => s.editRejoin);
  const busy = useStore((s) => !!s.busy);
  const [space, setSpace] = useState(Math.max(0, gap));
  const [seen, setSeen] = useState(gap);
  // Follow the engine's value when something else moves the pieces.
  if (seen !== gap) { setSeen(gap); setSpace(Math.max(0, gap)); }
  const apply = () => { if (Math.abs(space - gap) > 0.01) void edit({ kind: 'gap', joint: id, gap: space }); };
  return (
    <div className="seam-edit">
      {flat && (
        <label>Missing height to add back: {mm(space)} mm
          <input type="range" min={0} max={5} step={0.1} value={space} disabled={busy} onChange={(e) => setSpace(+e.target.value)} onPointerUp={apply} onKeyUp={apply} />
        </label>
      )}
      <div className="row">
        {turns > 1 && <button className="small" disabled={busy} onClick={() => edit({ kind: 'turn', joint: id })}>Try next fit</button>}
        {flat && <button className="small" disabled={busy} onClick={() => edit({ kind: 'turn', joint: id, degrees: 90 })}>Turn 90°</button>}
        {how !== 'placed' && <button className="small danger" disabled={busy} onClick={() => edit({ kind: 'reject', joint: id })}>Not a joint</button>}
      </div>
    </div>
  );
}

function PieceColor({ slot, colors, disabled, onPick, name }: { slot: number | null; colors: string[]; disabled: boolean; onPick: (slot: number | null) => void; name: string }) {
  return (
    <span className="piece-color">
      <i style={{ background: slot === null ? 'transparent' : colors[slot] }} />
      <select value={slot ?? ''} disabled={disabled} aria-label={`Filament for ${name}`} onChange={(e) => onPick(e.target.value === '' ? null : +e.target.value)}>
        <option value="">As is</option>
        {colors.map((_, i) => <option key={i} value={i}>Filament {i + 1}</option>)}
      </select>
    </span>
  );
}

/** What rejoining did, and whether the result is safe to print. */
export function RejoinReport({ report: r }: { report: MergeReport }) {
  const solid = r.bodies === 1 && r.weakest > 0.95;
  const did = [
    r.gapsClosed > 0 && `Filled ${r.gapsClosed} gap${r.gapsClosed > 1 ? 's' : ''}, the widest ${mm(r.widestGap)} mm`,
    r.cavitiesFilled > 0 && `Filled ${r.cavitiesFilled} hidden hole${r.cavitiesFilled > 1 ? 's' : ''} left by connectors`,
    r.hollowsKept > 0 && 'Kept the hollow inside',
    r.crumbsRemoved > 0 && `Removed ${r.crumbsRemoved} loose crumb${r.crumbsRemoved > 1 ? 's' : ''}`,
    r.leftOut.length > 0 && `Left out: ${r.leftOut.join(', ')}`,
  ].filter((x): x is string => !!x);
  return (
    <div className="card">
      <div className="card-title">Rejoined</div>
      <div className={`badge ${solid ? 'ok' : 'warn'}`}>
        {solid ? '✓ One solid, sealed part' : r.bodies > 1 ? `! Still ${r.bodies} separate bodies. Some pieces do not touch.` : `! One seam is only ${Math.round(r.weakest * 100)}% joined. Check it before printing.`}
      </div>
      {did.length > 0 && <ul className="fixes">{did.map((d) => <li key={d}>{d}</li>)}</ul>}
    </div>
  );
}
