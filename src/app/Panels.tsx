import { useEffect, useRef, useState } from 'react';
import { useStore, STEPS } from './store';
import { usePlans } from './planStore';
import { getSampler } from './colorPlan';
import { RejoinReport } from './Rejoin';
import { PRINTERS } from '../core/printers';
import { CONNECTOR_INFO, type ConnectorType } from '../core/connectors';
import { planeBasis } from '../core/geometry';
import type { Vec3 } from '../core/mesh';

const fmt = (n: number) => (n >= 100 ? Math.round(n).toString() : n.toFixed(1));
const sizeStr = (s: Vec3) => `${fmt(s[0])} x ${fmt(s[1])} x ${fmt(s[2])} mm`;

export function TopBar() {
  const mode = useStore((s) => s.mode);
  const setMode = useStore((s) => s.setMode);
  const step = useStore((s) => s.step);
  const setStep = useStore((s) => s.setStep);
  const base = useStore((s) => s.base);
  const printer = useStore((s) => s.printer);
  const setPrinter = useStore((s) => s.setPrinter);
  const idx = STEPS.findIndex((s) => s.id === step);
  return (
    <header className="topbar">
      <div className="brand">
        <span className="logo">MG</span>
        <span>Model Garage</span>
        <button className="small" onClick={() => usePlans.getState().setScreen('plan')}>Back to plans</button>
      </div>
      <nav className="rail" aria-label="Steps">
        {STEPS.map((s, i) => (
          <button
            key={s.id}
            className={`rail-step ${s.id === step ? 'active' : ''} ${i < idx ? 'done' : ''}`}
            disabled={!base && s.id !== 'drop'}
            onClick={() => setStep(s.id)}
          >
            <span className="num">{i + 1}</span>
            {s.label}
          </button>
        ))}
      </nav>
      <div className="top-right">
        <HistoryButtons />
        <select value={printer.id} onChange={(e) => setPrinter(e.target.value)} aria-label="Printer">
          {PRINTERS.map((p) => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
        </select>
        <div className="mode-toggle" role="group" aria-label="Mode">
          <button className={mode === 'chop' ? 'on' : ''} onClick={() => setMode('chop')}>Chop Shop</button>
          <button className={mode === 'workshop' ? 'on' : ''} onClick={() => setMode('workshop')}>Workshop</button>
        </div>
      </div>
    </header>
  );
}

function HistoryButtons() {
  const undo = useStore((s) => s.undo);
  const redo = useStore((s) => s.redo);
  const canUndo = useStore((s) => s.past.length > 0 && !s.busy && !s.rejoin);
  const canRedo = useStore((s) => s.future.length > 0 && !s.busy && !s.rejoin);
  const base = useStore((s) => s.base);
  const save = useStore((s) => s.saveProject);
  return (
    <div className="history">
      <button className="small" disabled={!canUndo} onClick={() => void undo()} title="Undo (Ctrl or Cmd + Z)" aria-label="Undo">↶</button>
      <button className="small" disabled={!canRedo} onClick={() => void redo()} title="Redo (Ctrl or Cmd + Shift + Z)" aria-label="Redo">↷</button>
      <button className="small" disabled={!base} onClick={() => void save()} title="Save cuts, connectors and paint to a file you can reopen">Save project</button>
    </div>
  );
}

export function DropPanel() {
  const loadFiles = useStore((s) => s.loadFiles);
  const openRejoin = useStore((s) => s.openRejoin);
  const bodies = useStore((s) => s.bodies);
  const report = useStore((s) => s.rejoinReport);
  const loadSample = useStore((s) => s.loadSample);
  const health = useStore((s) => s.health);
  const fileName = useStore((s) => s.fileName);
  const repairs = useStore((s) => s.repairs);
  const printer = useStore((s) => s.printer);
  const parts = useStore((s) => s.parts);
  const items = useStore((s) => s.items);
  const item = useStore((s) => s.item);
  const pickItem = useStore((s) => s.pickItem);
  const setStep = useStore((s) => s.setStep);
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="panel-body">
      <h2>Drop a model</h2>
      <p className="muted">STL, OBJ, PLY, 3MF or a saved project. Drag it anywhere onto the window. If a model came in pieces, pick or drop all its files at once to rejoin them.</p>
      <button className="primary wide" onClick={() => input.current?.click()}>Choose a file</button>
      <input ref={input} type="file" accept=".stl,.obj,.ply,.3mf,.garage,.zip" multiple hidden onChange={(e) => { void loadFiles([...(e.target.files ?? [])]); e.target.value = ''; }} />
      <button className="ghost wide" onClick={loadSample}>Try the sample figure</button>
      {report && <RejoinReport report={report} />}
      {health && !report && (items.length > 1 || bodies > 1) && (
        <div className="card">
          <div className="card-title">Did this model arrive in pieces?</div>
          <p className="muted small">{items.length > 1 ? `The file holds ${items.length} objects.` : `This object is made of ${bodies} separate bodies.`} Rejoin works out how they fit, closes the gaps and makes one solid part.</p>
          <button className="primary wide" onClick={() => openRejoin(null)}>Rejoin the pieces</button>
        </div>
      )}
      {items.length > 1 && (
        <div className="card">
          <div className="card-title">This file has {items.length} objects</div>
          <p className="muted small">Pick the one to chop.</p>
          <ul className="item-list">
            {items.map((it, i) => (
              <li key={i}>
                <button className={i === item ? 'item active' : 'item'} onClick={() => i !== item && pickItem(i)}>
                  <span>{it.name}</span><small>{it.triangles.toLocaleString()} triangles</small>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {health && (
        <div className="card">
          <div className="card-title">{fileName}</div>
          <HealthBadge ok={health.watertight || repairs.length > 0} label={repairs.length ? 'Repaired and ready' : 'Healthy mesh'} />
          <dl className="kv">
            <dt>Size</dt><dd>{sizeStr(health.size)}</dd>
            <dt>Triangles</dt><dd>{health.triangles.toLocaleString()}</dd>
            <dt>Fits {printer.name}</dt><dd>{parts[0]?.fits ? 'Yes, in one piece' : 'No, it needs cutting'}</dd>
          </dl>
          {repairs.length > 0 && <ul className="fixes">{repairs.map((r) => <li key={r}>{r}</li>)}</ul>}
        </div>
      )}
      {health && report && (
        <>
          <button className="primary wide" onClick={() => setStep('paint')}>Next: paint</button>
          <button className="ghost wide" onClick={() => setStep('print')}>Go straight to print</button>
        </>
      )}
      {health && <button className={report ? 'ghost wide' : 'primary wide'} onClick={() => setStep('chop')}>{report ? 'Cut it again somewhere else' : 'Next: chop'}</button>}
    </div>
  );
}

function HealthBadge({ ok, label }: { ok: boolean; label: string }) {
  return <div className={`badge ${ok ? 'ok' : 'warn'}`}>{ok ? '✓' : '!'} {label}</div>;
}

function ScoreBar({ label, value }: { label: string; value: number }) {
  return (
    <div className="scorebar">
      <span>{label}</span>
      <div className="bar"><div style={{ width: `${value}%` }} /></div>
      <b>{value}</b>
    </div>
  );
}

export function ChopPanel() {
  const plans = useStore((s) => s.plans);
  const selectedPlanId = useStore((s) => s.selectedPlanId);
  const selectPlan = useStore((s) => s.selectPlan);
  const suggest = useStore((s) => s.suggest);
  const parts = useStore((s) => s.parts);
  const setStep = useStore((s) => s.setStep);
  const printer = useStore((s) => s.printer);
  const tooBig = parts.filter((p) => p.kind === 'part' && !p.fits).length;
  return (
    <div className="panel-body">
      <h2>Where to cut</h2>
      <p className="muted">Pick a plan. Click a seam in the 3D view to fine-tune it.</p>
      <AskClaude />
      {plans.map((p) => (
        <button key={p.id} className={`plan ${p.id === selectedPlanId ? 'selected' : ''}`} onClick={() => selectPlan(p.id)}>
          <div className="plan-head">
            <span className="plan-name">{p.preset.name}</span>
            <span className="plan-score">{p.scores.overall}</span>
          </div>
          <div className="plan-tag">{p.preset.tagline}</div>
          <div className="plan-sum">{p.summary}</div>
          {p.scores.hidden !== null && <ScoreBar label="Hidden seams" value={p.scores.hidden} />}
          <ScoreBar label="Printability" value={p.scores.printability} />
          <ScoreBar label="Simplicity" value={p.scores.simplicity} />
        </button>
      ))}
      {!plans.length && <button className="primary wide" onClick={suggest}>Suggest cuts</button>}
      <SeamEditor />
      <div className="card">
        <div className="card-title">{(n => `${n} part${n === 1 ? '' : 's'}`)(parts.filter((p) => p.kind === 'part').length)}</div>
        {tooBig > 0
          ? <HealthBadge ok={false} label={`${tooBig} part${tooBig > 1 ? 's' : ''} still too big for the ${printer.name}`} />
          : <HealthBadge ok label={`Every part fits the ${printer.name}`} />}
      </div>
      <ExplodeSlider />
      <button className="primary wide" disabled={!parts.length} onClick={() => setStep('connect')}>Next: connectors</button>
    </div>
  );
}

function AskClaude() {
  const note = useStore((s) => s.chopNote);
  const setNote = useStore((s) => s.setChopNote);
  const planning = useStore((s) => s.chopPlanning);
  const plan = useStore((s) => s.planChop);
  const cancel = useStore((s) => s.cancelChop);
  const again = useStore((s) => s.plans.some((p) => p.preset.kind === 'claude'));
  const busy = useStore((s) => !!s.busy);
  const [can, setCan] = useState(false);
  useEffect(() => { let live = true; void getSampler().then((s) => { if (live) setCan(!!s); }); return () => { live = false; }; }, []);
  if (!can) return null;
  return (
    <div className="card ask">
      <div className="card-title">{again ? 'Change the plan' : 'Let Claude plan it'}</div>
      <p className="muted small">Claude looks at the model, names its parts and picks seams that are hard to notice.</p>
      <textarea rows={2} maxLength={600} value={note} disabled={planning} onChange={(e) => setNote(e.target.value)}
        placeholder={again ? 'Leave the arms on' : 'Optional: keep the face in one piece'} aria-label="Instructions for Claude" />
      {planning
        ? <div className="plan-wait"><span className="spinner" /> Claude is looking at the model. This can take a minute.<button className="ghost small" onClick={cancel}>Stop</button></div>
        : <button className="primary wide" disabled={busy} onClick={() => void plan()}>{again ? 'Ask again' : 'Plan the cuts'}</button>}
    </div>
  );
}

function SeamEditor() {
  const cuts = useStore((s) => s.cuts);
  const selectedCutId = useStore((s) => s.selectedCutId);
  const selectCut = useStore((s) => s.selectCut);
  const moveCut = useStore((s) => s.moveCut);
  const tiltCutBy = useStore((s) => s.tiltCutBy);
  const removeCut = useStore((s) => s.removeCut);
  const commitCuts = useStore((s) => s.commitCuts);
  const setAcross = useStore((s) => s.setCutAcross);
  const base = useStore((s) => s.base);
  if (!cuts.length || !base) return null;
  const b = base.bounds;
  return (
    <div className="card">
      <div className="card-title">Seams</div>
      <ol className="seams">
        {cuts.map((c, i) => {
          const sel = c.id === selectedCutId;
          const n = c.plane.normal;
          // Offset range: project the bounding box onto the normal.
          let lo = 0, hi = 0;
          for (let k = 0; k < 3; k++) {
            lo += n[k] * (n[k] >= 0 ? b.min[k] : b.max[k]);
            hi += n[k] * (n[k] >= 0 ? b.max[k] : b.min[k]);
          }
          const { u } = planeBasis(n);
          return (
            <li key={c.id} className={sel ? 'sel' : ''}>
              <button className="seam-title" onClick={() => selectCut(sel ? null : c.id)}>
                <span>{c.frees ?? `Seam ${i + 1}`}</span>
                <small>{c.reasons[0]}</small>
              </button>
              {sel && (
                <div className="seam-edit">
                  <ul className="reasons">{c.reasons.slice(1).map((r) => <li key={r}>{r}</li>)}</ul>
                  <label>Slide
                    <input type="range" min={lo + 1} max={hi - 1} step={0.5} value={c.plane.offset}
                      onChange={(e) => moveCut(c.id, +e.target.value)} onPointerUp={() => commitCuts()} onKeyUp={() => commitCuts()} />
                  </label>
                  <label className="check"><input type="checkbox" checked={!c.across} onChange={(e) => setAcross(c.id, !e.target.checked)} /> Cut only this spot, not everything in line with it</label>
                  <div className="row">
                    <button className="small" onClick={() => { tiltCutBy(c.id, u, -5); void commitCuts(); }}>Tilt -5°</button>
                    <button className="small" onClick={() => { tiltCutBy(c.id, u, 5); void commitCuts(); }}>Tilt +5°</button>
                    <button className="small danger" onClick={() => removeCut(c.id)}>Remove</button>
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function ExplodeSlider() {
  const explode = useStore((s) => s.explode);
  const setExplode = useStore((s) => s.setExplode);
  return (
    <label className="slider">Spread parts
      <input type="range" min={0} max={1} step={0.01} value={explode} onChange={(e) => setExplode(+e.target.value)} />
    </label>
  );
}

const TYPES: ConnectorType[] = ['dowel', 'pin', 'socket', 'dovetail', 'snap', 'magnet', 'none'];

function ConnectorIcon({ type }: { type: ConnectorType }) {
  const common = { fill: 'none', stroke: 'currentColor', strokeWidth: 2 } as const;
  return (
    <svg viewBox="0 0 32 32" width="28" height="28" aria-hidden>
      {type === 'dowel' && <><rect x="12" y="4" width="8" height="24" rx="2" {...common} /><line x1="6" y1="16" x2="26" y2="16" {...common} strokeDasharray="3 2" /></>}
      {type === 'pin' && <><rect x="12" y="6" width="8" height="12" rx="2" {...common} /><rect x="4" y="18" width="24" height="8" {...common} /></>}
      {type === 'socket' && <><rect x="7" y="12" width="18" height="6" rx="2" {...common} /><rect x="4" y="18" width="24" height="8" {...common} /></>}
      {type === 'dovetail' && <><path d="M11 18 L8 8 L24 8 L21 18 Z" {...common} /><rect x="4" y="18" width="24" height="8" {...common} /></>}
      {type === 'snap' && <><path d="M12 18 V9 L10 7 M20 18 V9 L22 7" {...common} /><line x1="16" y1="18" x2="16" y2="9" {...common} /><rect x="4" y="18" width="24" height="8" {...common} /></>}
      {type === 'magnet' && <><path d="M9 6 V16 a7 7 0 0 0 14 0 V6" {...common} /><line x1="9" y1="10" x2="13" y2="10" {...common} /><line x1="19" y1="10" x2="23" y2="10" {...common} /></>}
      {type === 'none' && <><rect x="4" y="12" width="24" height="8" {...common} /></>}
    </svg>
  );
}

export function ConnectPanel() {
  const connector = useStore((s) => s.connector);
  const setConnector = useStore((s) => s.setConnector);
  const apply = useStore((s) => s.applyConnectors);
  const applied = useStore((s) => s.connectorsApplied);
  const cuts = useStore((s) => s.cuts);
  const setCutConnector = useStore((s) => s.setCutConnector);
  const warnings = useStore((s) => s.warnings);
  const parts = useStore((s) => s.parts);
  const setStep = useStore((s) => s.setStep);
  const pins = parts.filter((p) => p.kind === 'pin').length;
  return (
    <div className="panel-body">
      <h2>Connectors</h2>
      <p className="muted">One style for every seam. Change single seams below.</p>
      <div className="conn-grid">
        {TYPES.map((t) => (
          <button key={t} className={`conn ${connector.type === t ? 'on' : ''}`} onClick={() => setConnector({ type: t })} title={CONNECTOR_INFO[t].blurb}>
            <ConnectorIcon type={t} />
            <span>{CONNECTOR_INFO[t].label}</span>
          </button>
        ))}
      </div>
      <p className="hint">{CONNECTOR_INFO[connector.type].blurb}</p>
      {connector.type !== 'none' && (
        <>
          {connector.type !== 'magnet' ? (
            <label className="slider">Size {connector.diameter ? `${connector.diameter} mm` : '(auto)'}
              <input type="range" min={0} max={12} step={0.5} value={connector.diameter} onChange={(e) => setConnector({ diameter: +e.target.value })} />
            </label>
          ) : (
            <div className="row">
              <label className="num-in">Magnet Ø<input type="number" min={2} max={20} step={0.5} value={connector.magnet.diameter} onChange={(e) => setConnector({ magnet: { ...connector.magnet, diameter: +e.target.value } })} /></label>
              <label className="num-in">Height<input type="number" min={1} max={10} step={0.5} value={connector.magnet.height} onChange={(e) => setConnector({ magnet: { ...connector.magnet, height: +e.target.value } })} /></label>
            </div>
          )}
          <label className="slider">Fit clearance {connector.clearance.toFixed(2)} mm
            <input type="range" min={0} max={0.5} step={0.05} value={connector.clearance} onChange={(e) => setConnector({ clearance: +e.target.value })} />
          </label>
          <label className="slider">Per seam {connector.count || '(auto)'}
            <input type="range" min={0} max={4} step={1} value={connector.count} onChange={(e) => setConnector({ count: +e.target.value })} />
          </label>
        </>
      )}
      {cuts.length > 1 && (
        <div className="card">
          <div className="card-title">Per seam</div>
          {cuts.map((c, i) => (
            <div key={c.id} className="row seam-row">
              <span>{c.frees ?? `Seam ${i + 1}`}</span>
              <select value={c.connector?.type ?? ''} onChange={(e) => setCutConnector(c.id, e.target.value ? { type: e.target.value as ConnectorType } : null)}>
                <option value="">Same as all</option>
                {TYPES.map((t) => <option key={t} value={t}>{CONNECTOR_INFO[t].label}</option>)}
              </select>
            </div>
          ))}
        </div>
      )}
      <button className="primary wide" onClick={apply}>{applied ? 'Rebuild connectors' : 'Add connectors'}</button>
      {applied && (
        <div className="card">
          <HealthBadge ok label={`Connectors added${pins ? `, plus ${pins} loose pin${pins > 1 ? 's' : ''} to print` : ''}`} />
          {warnings.map((w) => <div key={w} className="badge warn">! {w}</div>)}
        </div>
      )}
      <ExplodeSlider />
      <button className="primary wide" onClick={() => setStep('paint')}>Next: paint</button>
    </div>
  );
}

export function PaintPanel() {
  const palette = useStore((s) => s.palette);
  const slotCount = useStore((s) => s.slotCount);
  const activeSlot = useStore((s) => s.activeSlot);
  const tool = useStore((s) => s.paintTool);
  const brush = useStore((s) => s.brushRadius);
  const angle = useStore((s) => s.smartAngle);
  const setPaint = useStore((s) => s.setPaint);
  const setColor = useStore((s) => s.setPaletteColor);
  const fillByPart = useStore((s) => s.fillPartsByIndex);
  const printer = useStore((s) => s.printer);
  const setStep = useStore((s) => s.setStep);
  const cleanup = useStore((s) => s.cleanupPaint);
  return (
    <div className="panel-body">
      <h2>Paint</h2>
      <p className="muted">Left-click paints. Right-drag turns the view.</p>
      <div className="card">
        <div className="card-title">Filaments ({slotCount} of {printer.maxColors} on the {printer.name})</div>
        <div className="swatches">
          {palette.slice(0, slotCount).map((c, i) => (
            <div key={i} className={`swatch ${i === activeSlot ? 'on' : ''}`} onClick={() => setPaint({ activeSlot: i })}>
              <span style={{ background: c }} />
              <input type="color" value={c} onChange={(e) => setColor(i, e.target.value)} aria-label={`Filament ${i + 1} color`} />
              <small>{i + 1}</small>
            </div>
          ))}
          {slotCount < Math.min(printer.maxColors, palette.length) && <button className="swatch add" onClick={() => setPaint({ slotCount: slotCount + 1 })}>+</button>}
        </div>
      </div>
      <div className="seg">
        {(['part', 'smart', 'brush'] as const).map((t) => (
          <button key={t} className={tool === t ? 'on' : ''} onClick={() => setPaint({ paintTool: t })}>
            {t === 'part' ? 'Whole part' : t === 'smart' ? 'Smart fill' : 'Brush'}
          </button>
        ))}
      </div>
      {tool === 'brush' && (
        <label className="slider">Brush size {brush} mm
          <input type="range" min={1} max={40} step={1} value={brush} onChange={(e) => setPaint({ brushRadius: +e.target.value })} />
        </label>
      )}
      {tool === 'smart' && (
        <label className="slider">Stop at edges sharper than {angle}°
          <input type="range" min={5} max={80} step={1} value={angle} onChange={(e) => setPaint({ smartAngle: +e.target.value })} />
        </label>
      )}
      <button className="ghost wide" onClick={fillByPart}>Color each part differently</button>
      <button className="ghost wide" onClick={cleanup}>Clean up specks and jagged edges</button>
      <PicturePaint />
      <ExplodeSlider />
      <button className="primary wide" onClick={() => setStep('print')}>Next: print</button>
    </div>
  );
}

function PicturePaint() {
  const picture = useStore((s) => s.picture);
  const opacity = useStore((s) => s.pictureOpacity);
  const scale = useStore((s) => s.pictureScale);
  const offset = useStore((s) => s.pictureOffset);
  const colors = useStore((s) => s.pictureColors);
  const back = useStore((s) => s.picturePaintBack);
  const setPicture = useStore((s) => s.setPicture);
  const setOpt = useStore((s) => s.setPictureOptions);
  const apply = useStore((s) => s.applyPicture);
  const plan = useStore((s) => s.picturePlan);
  const planning = useStore((s) => s.planning);
  const showPlan = useStore((s) => s.showPlan);
  const makePlan = useStore((s) => s.makePlan);
  const cancelPlan = useStore((s) => s.cancelPlan);
  const clearPlan = useStore((s) => s.clearPlan);
  const setPlanColor = useStore((s) => s.setPlanColor);
  const seg = useStore((s) => s.pictureSeg);
  const [canAsk, setCanAsk] = useState(false);
  useEffect(() => { let live = true; void getSampler().then((s) => { if (live) setCanAsk(!!s); }); return () => { live = false; }; }, []);
  const input = useRef<HTMLInputElement>(null);
  // Share of the subject each plan color covers.
  const share = (k: number) => {
    if (!plan || !seg) return 0;
    const total = seg.regions.reduce((n, r) => n + r.area, 0) || 1;
    return Math.round((seg.regions.reduce((n, r) => n + (plan.assign[r.id] === k ? r.area : 0), 0) / total) * 100);
  };
  return (
    <div className="card">
      <div className="card-title">Paint from a picture</div>
      <input ref={input} type="file" accept="image/*" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void setPicture(f); e.target.value = ''; }} />
      {!picture ? (
        <>
          <p className="muted small">Load a photo or render of the character. Line the model up with it, and the colors get painted on and matched to your filaments.</p>
          <button className="ghost wide" onClick={() => input.current?.click()}>Choose a picture</button>
        </>
      ) : (
        <>
          <p className="muted small">Turn and zoom the model (right-drag, scroll) until it lines up with <b>{picture.name}</b>, then apply.</p>
          <label className="slider">See-through {Math.round(opacity * 100)}%
            <input type="range" min={0.1} max={0.9} step={0.05} value={opacity} onChange={(e) => setOpt({ pictureOpacity: +e.target.value })} />
          </label>
          <label className="slider">Picture size {Math.round(scale * 100)}%
            <input type="range" min={0.3} max={3} step={0.01} value={scale} onChange={(e) => setOpt({ pictureScale: +e.target.value })} />
          </label>
          <label className="slider">Move left / right
            <input type="range" min={-0.5} max={0.5} step={0.005} value={offset[0]} onChange={(e) => setOpt({ pictureOffset: [+e.target.value, offset[1]] })} />
          </label>
          <label className="slider">Move up / down
            <input type="range" min={-0.5} max={0.5} step={0.005} value={offset[1]} onChange={(e) => setOpt({ pictureOffset: [offset[0], +e.target.value] })} />
          </label>
          <div className="seg">
            <button className={colors === 'picture' ? 'on' : ''} onClick={() => setOpt({ pictureColors: 'picture' })}>Colors from picture</button>
            <button className={colors === 'mine' ? 'on' : ''} onClick={() => setOpt({ pictureColors: 'mine' })}>My filaments</button>
          </div>
          <label className="check"><input type="checkbox" checked={back} onChange={(e) => setOpt({ picturePaintBack: e.target.checked })} /> Paint the back the same (for symmetric models)</label>
          {planning ? (
            <div className="plan-wait">
              <span className="spinner" /> {canAsk ? 'Claude is looking at the picture. This can take a minute.' : 'Finding the color regions…'}
              <button className="ghost small" onClick={cancelPlan}>Stop</button>
            </div>
          ) : !plan ? (
            <>
              <p className="muted small">{canAsk
                ? 'Claude can look at the picture, name each part and pick its filament, ignoring shadows, glare and logos. You check the plan before anything is painted.'
                : 'Make a color plan to get clean edges between colors. You check it before anything is painted.'}</p>
              {canAsk && <button className="primary wide" onClick={() => makePlan(true)}>Plan colors with Claude</button>}
              <div className="row">
                <button className={canAsk ? 'ghost' : 'primary'} onClick={() => makePlan(false)}>Quick plan{canAsk ? ' (no AI)' : ''}</button>
                <button className="ghost" onClick={apply}>Paint without a plan</button>
              </div>
            </>
          ) : (
            <div className="plan">
              <div className="card-title small">{plan.source === 'claude' ? "Claude's color plan" : 'Color plan'}</div>
              <ul className="plan-colors">
                {plan.colors.map((c, k) => {
                  const pct = share(k);
                  if (colors === 'mine' && !pct) return null;
                  return (
                    <li key={k}>
                      <input type="color" value={c.hex} disabled={colors === 'mine'} onChange={(e) => setPlanColor(k, { hex: e.target.value })} title="Change this color" />
                      <input className="plan-name" value={c.name} onChange={(e) => setPlanColor(k, { name: e.target.value })} />
                      <small>{pct}%</small>
                    </li>
                  );
                })}
              </ul>
              {plan.notes && <p className="muted small">{plan.notes}</p>}
              {plan.assign.some((a) => a < 0) && <p className="muted small">Areas that aren't part of the model (background, logos) are left alone.</p>}
              <label className="check"><input type="checkbox" checked={showPlan} onChange={(e) => useStore.setState({ showPlan: e.target.checked })} /> Show the plan over the model</label>
              <button className="primary wide" onClick={apply}>Paint with this plan</button>
              <div className="row">
                {plan.source === 'claude' && <button className="ghost" onClick={() => makePlan(true)}>Ask Claude again</button>}
                <button className="ghost" onClick={clearPlan}>Start over</button>
              </div>
            </div>
          )}
          <div className="row">
            <button className="ghost" onClick={() => input.current?.click()}>Other picture</button>
            <button className="ghost" onClick={() => setPicture(null)}>Remove</button>
          </div>
        </>
      )}
    </div>
  );
}

export function PrintPanel() {
  const placed = useStore((s) => s.placed);
  const parts = useStore((s) => s.parts);
  const printer = useStore((s) => s.printer);
  const exportProject = useStore((s) => s.exportProject);
  const plates = placed.length ? Math.max(...placed.map((p) => p.plate)) + 1 : 0;
  const tooBig = parts.filter((p) => p.kind === 'part' && !p.fits);
  return (
    <div className="panel-body">
      <h2>Print</h2>
      <p className="muted">Each part sits on its flat cut face, laid out for the {printer.name}.</p>
      <div className="card">
        <div className="card-title">{placed.length} piece{placed.length === 1 ? '' : 's'} on {plates} plate{plates === 1 ? '' : 's'}</div>
        <ul className="part-list">
          {parts.map((p) => (
            <li key={p.id}><span>{p.name}</span><small>{sizeStr(p.size)}</small>{p.kind === 'part' && !p.fits && <em>too big</em>}</li>
          ))}
        </ul>
        {tooBig.length > 0 && <div className="badge warn">! Go back to Chop to split the parts marked too big.</div>}
      </div>
      {plates > 1 ? (
        <>
          <div className="plate-buttons">
            {Array.from({ length: plates }, (_, i) => (
              <button key={i} className="primary wide" onClick={() => exportProject(i)}>
                Download plate {i + 1} ({placed.filter((p) => p.plate === i).length} pieces)
              </button>
            ))}
          </div>
          <button className="ghost wide" onClick={() => exportProject()}>All plates in one file</button>
          <p className="hint">{printer.slicer} puts every part of an outside 3MF on one bed, so one file per plate keeps them apart. Colors come through as painted filaments. If the prime tower crowds a part, press Arrange in the slicer.</p>
        </>
      ) : (
        <>
          <button className="primary wide big" onClick={() => exportProject()}>Download 3MF</button>
          <p className="hint">Open the file in {printer.slicer}. Colors come through as painted filaments. If the prime tower crowds a part, press Arrange in the slicer.</p>
        </>
      )}
    </div>
  );
}

export function WorkshopPanel() {
  const base = useStore((s) => s.base);
  const addManualCut = useStore((s) => s.addManualCut);
  const scaleModel = useStore((s) => s.scaleModel);
  const mirrorModel = useStore((s) => s.mirrorModel);
  const turnModel = useStore((s) => s.turnModel);
  const cuts = useStore((s) => s.cuts);
  const [axis, setAxis] = useState<0 | 1 | 2>(2);
  const [pos, setPos] = useState(50);
  const [height, setHeight] = useState('');
  if (!base) return <div className="panel-body"><h2>Workshop</h2><p className="muted">Drop a model first.</p></div>;
  const b = base.bounds;
  const lo = b.min[axis], hi = b.max[axis];
  const offset = lo + ((hi - lo) * pos) / 100;
  const curH = b.max[2] - b.min[2];
  return (
    <div className="panel-body">
      <h2>Workshop</h2>
      <p className="muted">Hands-on tools. Changes show up in Chop Shop too.</p>
      <div className="card">
        <div className="card-title">Manual cut</div>
        <div className="seg">
          {(['X', 'Y', 'Z'] as const).map((a, i) => (
            <button key={a} className={axis === i ? 'on' : ''} onClick={() => setAxis(i as 0 | 1 | 2)}>{a}</button>
          ))}
        </div>
        <label className="slider">Position {fmt(offset)} mm
          <input type="range" min={2} max={98} step={0.5} value={pos} onChange={(e) => setPos(+e.target.value)} />
        </label>
        <button className="primary wide" onClick={() => { const n: Vec3 = [0, 0, 0]; n[axis] = 1; addManualCut(n, offset); }}>Add cut</button>
        <p className="hint">{cuts.length} cut{cuts.length === 1 ? '' : 's'} in this project. Fine-tune them in Chop.</p>
      </div>
      <div className="card">
        <div className="card-title">Size</div>
        <div className="row">
          <label className="num-in">Height (mm)<input type="number" placeholder={fmt(curH)} value={height} onChange={(e) => setHeight(e.target.value)} /></label>
          <button className="small" disabled={!+height} onClick={() => { void scaleModel(+height / curH); setHeight(''); }}>Scale</button>
        </div>
        <div className="row">
          <button className="small" onClick={() => scaleModel(0.5)}>50%</button>
          <button className="small" onClick={() => scaleModel(2)}>200%</button>
          <button className="small" onClick={() => mirrorModel(0)}>Mirror X</button>
        </div>
        <div className="row">
          {(['X', 'Y', 'Z'] as const).map((a, i) => <button key={a} className="small" onClick={() => turnModel(i as 0 | 1 | 2)}>Turn 90° {a}</button>)}
        </div>
      </div>
      <div className="card coming">
        <div className="card-title">Coming next</div>
        <ul className="fixes">
          <li>Curved and outline cuts</li><li>Hollow and wall thickness</li><li>Articulated joints</li>
          <li>Booleans (add, subtract)</li><li>Text and logo emboss</li><li>Sculpt brushes</li>
        </ul>
      </div>
    </div>
  );
}
