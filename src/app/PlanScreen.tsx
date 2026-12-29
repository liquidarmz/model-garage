import { useEffect, useMemo, useRef, useState } from 'react';
import { Canvas, useThree } from '@react-three/fiber';
import { Grid, OrbitControls } from '@react-three/drei';
import * as THREE from 'three';
import { AssemblePanel, AssembleView } from './Assemble';
import { PictureInset } from './Pictures';
import { usePlans } from './planStore';
import { isPicture } from './photos';
import { useStore } from './store';
import { useColoredGeometry } from './coloredGeometry';
import { PRINTERS, type PrinterProfile, plateOrigin } from '../core/printers';
import { towerSize } from '../core/pack';
import { GOALS, type PieceView, type PrintPlan, duration, rank } from '../core/planner';

const short = (p: PrinterProfile) => p.name.replace(/^(Bambu Lab|Snapmaker) /, '');
const about = (hours: number) => duration(hours >= 3 ? Math.round(hours * 4) / 4 : Math.round(hours * 12) / 12);

export function PlanScreen() {
  const summary = usePlans((s) => s.summary);
  const stage = usePlans((s) => s.stage);
  const busy = usePlans((s) => s.busy);
  const error = usePlans((s) => s.error);
  const dismiss = usePlans((s) => s.dismiss);
  const open = usePlans((s) => s.open);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const over = (e: DragEvent) => { e.preventDefault(); setDragging(true); };
    const leave = (e: DragEvent) => { if (!e.relatedTarget) setDragging(false); };
    const drop = (e: DragEvent) => {
      e.preventDefault();
      setDragging(false);
      const files = [...(e.dataTransfer?.files ?? [])];
      if (files.length) void open(files);
    };
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);
    // A copied picture, say a screenshot, can be pasted straight in.
    const paste = (e: ClipboardEvent) => {
      const files = [...(e.clipboardData?.files ?? [])].filter(isPicture);
      if (files.length) { e.preventDefault(); void open(files); }
    };
    window.addEventListener('paste', paste);
    return () => {
      window.removeEventListener('paste', paste);
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', drop);
    };
  }, [open]);

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand"><span className="logo">MG</span><span>Model Garage</span></div>
        <div className="top-right">
          {summary && <OpenButton className="small" label="Open another model" />}
          <button className="small" onClick={editByHand}>Edit by hand</button>
        </div>
      </header>
      <main className="main">
        <section className="view">
          {!summary ? <Welcome quiet={!!busy} /> : stage === 'puzzle' ? <><AssembleView /><PictureInset /></> : <PlanView />}
          {busy && <div className="busy" role="status"><span className="spinner" />{busy}…</div>}
          {error && <button className="toast err" onClick={dismiss}>{error}<small>Click to close</small></button>}
          {dragging && <div className="dropzone">Drop to open</div>}
        </section>
        {summary && <aside className="panel plan-panel">{stage === 'puzzle' ? <AssemblePanel /> : <PrintPanel />}</aside>}
      </main>
    </div>
  );
}

/** Take the same files over to the step-by-step tools. */
function editByHand() {
  const { files, setScreen, printer } = usePlans.getState();
  const s = useStore.getState();
  setScreen('edit');
  void s.setPrinter(printer);
  if (files.length && s.fileName !== files[0].name) void s.loadFiles(files);
}

function OpenButton({ className, label }: { className: string; label: string }) {
  const open = usePlans((s) => s.open);
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button className={className} onClick={() => input.current?.click()}>{label}</button>
      <input ref={input} type="file" multiple hidden accept=".stl,.obj,.ply,.3mf,image/*" onChange={(e) => { const f = [...(e.target.files ?? [])]; e.target.value = ''; if (f.length) void open(f); }} />
    </>
  );
}

function Welcome({ quiet }: { quiet: boolean }) {
  const sample = usePlans((s) => s.sample), photos = usePlans((s) => s.photos);
  return (
    <div className="welcome">
      <h1>Got a model in pieces? Print it whole.</h1>
      <p>Drop in a mask or figure that was split for printing. The pieces are matched up like a puzzle, joined into one solid model with its colors, and set up for your printer.</p>
      {!quiet && <div className="welcome-actions"><OpenButton className="primary big" label="Choose files" /><button className="ghost big" onClick={() => void sample()}>Try a sample</button></div>}
      {photos.length > 0 && !quiet && (
        <div className="waiting-picture">
          <img src={photos[0].url} alt={photos[0].name} />
          <span>Got the picture. Now add the model it shows, and the pieces are checked against it.</span>
        </div>
      )}
      <small>3MF, STL, OBJ or PLY. If the pieces are separate files, drop them all together. Have a photo of the finished model? Drop it in too.</small>
    </div>
  );
}

function PrintPanel() {
  const { summary, puzzle, report, apart, printer, whole, plans, goal, setGoal, picked, view, busy, saved, setPrinter, compare, back, download, forcePuzzle, beside, setBeside } = usePlans();
  const list = useMemo(() => rank(plans[printer] ?? [], goal), [plans, printer, goal]);
  if (!summary) return null;
  const p = PRINTERS.find((x) => x.id === printer)!;
  const plan = view?.plan, one = !!plan && plan.set.startsWith('whole'), loose = report && !apart ? report.leftOut.length : 0;
  const size = plan?.pieces[0]?.size.map((v) => Math.round(v));
  const state = summary.rejoin.state, tooBig = !!report && !apart && whole[printer] === null;
  return (
    <div className="panel-body">
      <div>
        <h2>{summary.name}</h2>
        <p className="muted">{summary.rejoin.note}</p>
      </div>
      {puzzle && <button className="linkish" disabled={!!busy} onClick={back}>Back to the pieces</button>}
      {!puzzle && (state === 'none' || state === 'kit') && <button className="ghost" disabled={!!busy} onClick={() => void forcePuzzle()}>Try to put it together anyway</button>}

      <label className="field">Printer
        <select value={printer} disabled={!!busy} onChange={(e) => void setPrinter(e.target.value)}>
          {PRINTERS.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
        </select>
      </label>

      {loose > 0 && (
        <label className="check"><input type="checkbox" checked={beside} disabled={!!busy} onChange={(e) => void setBeside(e.target.checked)} />
          Also print the {loose === 1 ? 'piece that was' : `${loose} pieces that were`} left out, next to it
        </label>
      )}

      {plan && (
        <div className="card">
          <div className="card-title">{one ? (plan.scale < 1 ? `One piece at ${Math.round(plan.scale * 100)}% size` : 'One piece, full size') : plan.title}</div>
          <p className="muted">{one && plan.scale < 1 ? `Full size does not fit the ${short(p)} in one piece, so it is shrunk to fit.` : one ? (loose ? 'The joints are solid.' : 'Nothing to glue.') : plan.summary}</p>
          <Facts plan={plan} />
          {one && size && <p className="hint">{size[2]} mm tall as it stands on the plate.</p>}
          <Notes plan={plan} />
        </div>
      )}
      {tooBig && <p className="badge warn">It does not fit the {short(p)} in one piece, even scaled down.</p>}
      {!plan && !busy && plans[printer] && !list.length && <p className="badge warn">Nothing worked on the {p.name}. Try another printer.</p>}

      {plan && <button className="primary big wide" disabled={!!busy} onClick={() => void download()}>Download for {p.slicer}</button>}
      {saved && <p className="badge ok">Saved {saved}. Open it in {p.slicer} as a project, look it over and slice.</p>}
      {plan && <p className="hint">Time and grams are estimates. The slicer has the final word.</p>}

      {plans[printer] ? (
        <details className="other-ways">
          <summary>Other ways to print it ({list.length})</summary>
          <div className="goal-chips" role="group" aria-label="What matters most">
            {GOALS.map((g) => <button key={g.id} title={g.blurb} aria-pressed={goal === g.id} className={goal === g.id ? 'on' : ''} onClick={() => setGoal(g.id)}>{g.label}</button>)}
          </div>
          {list.map((x, i) => <PlanCard key={x.id} plan={x} best={i === 0} open={x.id === picked} />)}
        </details>
      ) : <button className="linkish" disabled={!!busy} onClick={() => void compare()}>Other ways to print it</button>}
    </div>
  );
}

function Facts({ plan }: { plan: PrintPlan }) {
  const t = plan.totals, extra = t.waste + t.support, colors = new Set(plan.plates.flatMap((x) => x.slots)).size;
  return (
    <span className="way-facts">
      <b>{about(t.hours)}</b>
      <span>{Math.round(t.model + extra)} g{extra >= 3 ? `, ${Math.round(extra)} g wasted` : ''}</span>
      <span>{t.plates === 1 ? '1 plate' : `${t.plates} plates`}</span>
      <span>{colors === 1 ? '1 color' : `${colors} colors`}</span>
      {t.swaps > 0 && <span>{t.swaps.toLocaleString('en-US')} color changes</span>}
      {t.seams > 0 && <span>{t.seams === 1 ? '1 seam' : `${t.seams} seams`}</span>}
    </span>
  );
}

function Notes({ plan }: { plan: PrintPlan }) {
  if (!plan.why.length && !plan.cautions.length) return null;
  return (
    <ul className="way-notes">
      {plan.why.map((w) => <li key={w}>{w}</li>)}
      {plan.cautions.map((w) => <li key={w} className="care">{w}</li>)}
    </ul>
  );
}

function PlanCard({ plan, best, open }: { plan: PrintPlan; best: boolean; open: boolean }) {
  const pick = usePlans((s) => s.pick);
  return (
    <article className={`way ${open ? 'on' : ''}`}>
      <button className="way-head" aria-pressed={open} onClick={() => pick(plan)}>
        <span className="way-title">{plan.title}{best && <em>Best</em>}</span>
        <span className="way-sum">{plan.summary}</span>
        <Facts plan={plan} />
      </button>
    </article>
  );
}

function PlanView() {
  const view = usePlans((s) => s.view);
  const palette = usePlans((s) => s.summary?.palette) ?? ['#D0D0D0'];
  const printer = PRINTERS.find((p) => p.id === (view?.plan.printer ?? usePlans.getState().printer))!;
  const plates = view?.plan.plates.length ?? 1;
  const [w, d] = printer.bed ?? printer.volume;
  return (
    <Canvas shadows camera={{ fov: 40, position: [400, 300, 500] }} style={{ background: 'radial-gradient(circle at 50% 35%, #1f2530 0%, #12151b 70%)' }}>
      <hemisphereLight args={['#dfe8ff', '#1b1e24', 0.7]} />
      <directionalLight position={[300, 600, 400]} intensity={1.6} />
      <directionalLight position={[-400, 200, -300]} intensity={0.5} />
      <group rotation={[-Math.PI / 2, 0, 0]}>
        {Array.from({ length: plates }, (_, i) => {
          const [ox, oy] = plateOrigin(i, plates, printer), tower = view?.plan.towers[i], plan = view?.plan.plates[i];
          const [tw, td] = plan ? towerSize(printer, plan.colors) : [0, 0];
          return (
            <group key={i} position={[ox, oy, 0]}>
              <mesh position={[w / 2, d / 2, -0.6]}><boxGeometry args={[w, d, 1.2]} /><meshStandardMaterial color="#2a2f38" roughness={0.9} /></mesh>
              <Grid position={[w / 2, d / 2, 0.05]} rotation={[Math.PI / 2, 0, 0]} args={[w, d]} cellSize={10} sectionSize={50} cellColor="#3d4552" sectionColor="#56627a" fadeDistance={4000} infiniteGrid={false} />
              {tower && <mesh position={[tower[0] + tw / 2 - 4, tower[1] + td / 2 - 4, 6]}><boxGeometry args={[tw - 8, td - 8, 12]} /><meshStandardMaterial color="#8b94a5" transparent opacity={0.45} /></mesh>}
            </group>
          );
        })}
        {view?.pieces.map((p, i) => <Piece key={`${view.plan.id}:${view.plan.printer}:${i}`} p={p} palette={palette} at={plateOrigin(p.plate, plates, printer)} />)}
      </group>
      <OrbitControls makeDefault enableDamping dampingFactor={0.12} />
      <Frame plates={plates} printer={printer} tall={view ? Math.max(...view.plan.pieces.map((q) => q.size[2])) : 0} />
    </Canvas>
  );
}

function Piece({ p, palette, at }: { p: PieceView; palette: string[]; at: [number, number] }) {
  const colors = useMemo(() => p.mesh.colors ?? new Uint8Array(p.mesh.indices.length / 3).fill(p.slot), [p]);
  const geom = useColoredGeometry(p.mesh, colors, palette, 0);
  return <mesh geometry={geom} position={[at[0] + p.x, at[1] + p.y, 0]}><meshStandardMaterial vertexColors roughness={0.55} metalness={0.05} /></mesh>;
}

/** Aim the camera so every plate shows. */
function Frame({ plates, printer, tall }: { plates: number; printer: PrinterProfile; tall: number }) {
  const { camera, controls, size } = useThree() as unknown as { camera: THREE.PerspectiveCamera; size: { width: number; height: number }; controls: { target: THREE.Vector3; update(): void } | null };
  const [w, d] = printer.bed ?? printer.volume;
  const wide = size.width / Math.max(1, size.height);
  useEffect(() => {
    const cols = Math.ceil(Math.sqrt(plates)), rows = Math.ceil(plates / cols);
    const W = (cols - 1) * w * 1.2 + w, D = (rows - 1) * d * 1.2 + d;
    const reach = Math.max(W / Math.min(1.6, wide), D, tall * 1.3);
    const target = new THREE.Vector3(W / 2, tall / 3, -(d - D / 2));
    camera.position.set(target.x + reach * 0.35, target.y + reach * 1.05, target.z + reach * 1.35);
    camera.near = reach / 100; camera.far = reach * 40;
    camera.updateProjectionMatrix();
    if (controls) { controls.target.copy(target); controls.update(); }
  }, [plates, w, d, tall, wide, camera, controls]);
  return null;
}
