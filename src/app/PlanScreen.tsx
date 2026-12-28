import { useEffect, useMemo, useRef, useState } from 'react';
import { Canvas, useThree } from '@react-three/fiber';
import { Grid, OrbitControls } from '@react-three/drei';
import * as THREE from 'three';
import { usePlans } from './planStore';
import { useStore } from './store';
import { useColoredGeometry } from './coloredGeometry';
import { PRINTERS, type PrinterProfile, plateOrigin } from '../core/printers';
import { towerSize } from '../core/pack';
import { GOALS, type PieceView, type PrintPlan, duration, rank } from '../core/planner';

const short = (p: PrinterProfile) => p.name.replace(/^(Bambu Lab|Snapmaker) /, '');
const about = (hours: number) => duration(hours >= 3 ? Math.round(hours * 4) / 4 : Math.round(hours * 12) / 12);

export function PlanScreen() {
  const summary = usePlans((s) => s.summary);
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
    return () => {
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
          {summary ? <PlanView /> : <Welcome quiet={!!busy} />}
          {busy && <div className="busy" role="status"><span className="spinner" />{busy}…</div>}
          {error && <button className="toast err" onClick={dismiss}>{error}<small>Click to close</small></button>}
          {dragging && <div className="dropzone">Drop to plan the print</div>}
        </section>
        {summary && <aside className="panel plan-panel"><PlanPanel /></aside>}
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
      <input ref={input} type="file" multiple hidden accept=".stl,.obj,.ply,.3mf" onChange={(e) => { const f = [...(e.target.files ?? [])]; e.target.value = ''; if (f.length) void open(f); }} />
    </>
  );
}

function Welcome({ quiet }: { quiet: boolean }) {
  const sample = usePlans((s) => s.sample);
  return (
    <div className="welcome">
      <h1>Drop in a model. Get the best way to print it.</h1>
      <p>Whole or in pieces, painted or plain. It tries rejoining, turning, nesting, resizing and cutting on each of your printers, then hands you a project that is ready to slice.</p>
      {!quiet && (
        <div className="welcome-actions">
          <OpenButton className="primary big" label="Choose files" />
          <button className="ghost big" onClick={() => void sample()}>Try a sample</button>
        </div>
      )}
      <small>STL, OBJ, PLY or 3MF. Drop all the files of a split model together.</small>
      <PrinterPicker />
    </div>
  );
}

function PrinterPicker() {
  const owned = usePlans((s) => s.owned);
  const toggle = usePlans((s) => s.toggleOwned);
  return (
    <fieldset className="owned">
      <legend>Your printers</legend>
      {PRINTERS.map((p) => (
        <label key={p.id}><input type="checkbox" checked={owned.includes(p.id)} onChange={() => toggle(p.id)} />{short(p)}</label>
      ))}
    </fieldset>
  );
}

function PlanPanel() {
  const { summary, goal, setGoal, printer, plans, picked, comparing, download, saved, busy, owned, setPrinter } = usePlans();
  const [choosing, setChoosing] = useState(false);
  const list = useMemo(() => rank(plans[printer] ?? [], goal), [plans, printer, goal]);
  if (!summary) return null;
  const p = PRINTERS.find((x) => x.id === printer)!;
  const n = summary.pieces.length, colors = new Set(summary.pieces.flatMap((x) => x.colors)).size;
  const done = !!plans[printer];
  return (
    <div className="panel-body">
      <div>
        <h2>{summary.name}</h2>
        <p className="muted">{n === 1 ? 'One piece' : `${n} pieces`}, {colors === 1 ? 'one color' : `${colors} colors`}{summary.madeFor ? `. Made for the ${summary.madeFor}.` : '.'}</p>
        <p className="muted">{summary.rejoin.note}</p>
      </div>

      <div className="printer-tabs" role="tablist" aria-label="Printer">
        {PRINTERS.filter((x) => owned.includes(x.id)).map((x) => {
          const top = plans[x.id] && rank(plans[x.id], goal)[0];
          return (
            <button key={x.id} role="tab" aria-selected={x.id === printer} className={x.id === printer ? 'on' : ''} onClick={() => setPrinter(x.id)}>
              <b>{short(x)}</b>
              <small>{top ? about(top.totals.hours) : plans[x.id] ? 'No fit' : '…'}</small>
            </button>
          );
        })}
      </div>
      <button className="linkish" onClick={() => setChoosing(!choosing)}>{choosing ? 'Done' : 'Choose your printers'}</button>
      {choosing && <PrinterPicker />}

      <div className="goal-chips" role="group" aria-label="What matters most">
        {GOALS.map((g) => <button key={g.id} title={g.blurb} aria-pressed={goal === g.id} className={goal === g.id ? 'on' : ''} onClick={() => setGoal(g.id)}>{g.label}</button>)}
      </div>

      {done && !list.length && <p className="badge warn">Nothing worked on the {p.name}, even cut or scaled down. Try another printer.</p>}
      {list.map((plan, i) => <PlanCard key={plan.id} plan={plan} best={i === 0} open={plan.id === picked} />)}

      {picked && (
        <>
          <button className="primary big wide" disabled={!!busy} onClick={() => void download()}>Download for {p.slicer}</button>
          {saved && <p className="badge ok">Saved {saved}. Open it in {p.slicer} as a project, check the plates and slice.</p>}
          <p className="hint">Times and grams are estimates for plain PLA with the printer's standard profile. The slicer has the final word.</p>
        </>
      )}
      {comparing && <p className="hint" role="status">{comparing}…</p>}
    </div>
  );
}

function PlanCard({ plan, best, open }: { plan: PrintPlan; best: boolean; open: boolean }) {
  const pick = usePlans((s) => s.pick);
  const t = plan.totals, extra = t.waste + t.support;
  return (
    <article className={`way ${open ? 'on' : ''}`}>
      <button className="way-head" aria-pressed={open} onClick={() => pick(plan)}>
        <span className="way-title">{plan.title}{best && <em>Best</em>}</span>
        <span className="way-sum">{plan.summary}</span>
        <span className="way-facts">
          <b>{about(t.hours)}</b>
          <span>{Math.round(t.model + extra)} g{extra >= 3 ? `, ${Math.round(extra)} g wasted` : ''}</span>
          <span>{t.plates === 1 ? '1 plate' : `${t.plates} plates`}</span>
          {t.swaps > 0 && <span>{t.swaps.toLocaleString('en-US')} color changes</span>}
          {t.seams > 0 && <span>{t.seams === 1 ? '1 seam' : `${t.seams} seams`}</span>}
        </span>
      </button>
      {open && (plan.why.length > 0 || plan.cautions.length > 0) && (
        <ul className="way-notes">
          {plan.why.map((w) => <li key={w}>{w}</li>)}
          {plan.cautions.map((w) => <li key={w} className="care">{w}</li>)}
        </ul>
      )}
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
