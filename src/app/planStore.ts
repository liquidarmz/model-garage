import { create } from 'zustand';
import { createEngine } from './engineClient';
import { saveFile } from './saveFile';
import { PRINTERS, type PrinterProfile } from '../core/printers';
import { type Goal, type ModelSummary, type PieceView, type PrintPlan, rank } from '../core/planner';

interface PlanState {
  /** The planner is the front page; the hand tools are one click away. */
  screen: 'plan' | 'edit';
  summary: ModelSummary | null;
  files: File[];
  /** Printers the person has; others are skipped. */
  owned: string[];
  goal: Goal;
  printer: string;
  plans: Record<string, PrintPlan[]>;
  picked: string | null;
  view: { plan: PrintPlan; pieces: PieceView[] } | null;
  busy: string | null;
  /** Still working through the other printers. */
  comparing: string | null;
  error: string | null;
  saved: string | null;
  setScreen(s: 'plan' | 'edit'): void;
  open(files: File[]): Promise<void>;
  sample(): Promise<void>;
  setGoal(g: Goal): void;
  setPrinter(id: string): void;
  toggleOwned(id: string): void;
  pick(plan: PrintPlan): void;
  download(): Promise<void>;
  dismiss(): void;
}

const engine = createEngine();
const KEY = 'model-garage-printing';

function remembered(): { owned: string[]; goal: Goal } {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    const owned = PRINTERS.map((p) => p.id).filter((id) => v.owned?.includes(id));
    return { owned: owned.length ? owned : PRINTERS.map((p) => p.id), goal: v.goal ?? 'balanced' };
  } catch { return { owned: PRINTERS.map((p) => p.id), goal: 'balanced' }; }
}

const profile = (id: string): PrinterProfile => PRINTERS.find((p) => p.id === id)!;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export const usePlans = create<PlanState>((set, get) => {
  const start = remembered();
  /** Bumped for every new model so late answers about the last one are dropped. */
  let run = 0;
  let shown = 0;
  engine.onProgress = (label) => { if (get().busy) set({ busy: label }); else if (get().comparing) set({ comparing: label }); };

  const keep = () => { try { localStorage.setItem(KEY, JSON.stringify({ owned: get().owned, goal: get().goal })); } catch { /* private browsing */ } };

  const best = () => rank(get().plans[get().printer] ?? [], get().goal)[0];

  const show = async (plan: PrintPlan | undefined) => {
    if (!plan) { set({ picked: null, view: null }); return; }
    const n = ++shown;
    set({ picked: plan.id, saved: null });
    try {
      const pieces = await engine.planView(plan);
      if (n === shown) set({ view: { plan, pieces } });
    } catch (e) { set({ error: message(e) }); }
  };

  /** Plan the chosen printer first, then fill in the others for comparison. */
  const work = async (n: number) => {
    const first = get().printer;
    if (!get().plans[first]) {
      set({ busy: 'Working out the best way to print it' });
      const found = await engine.planFor(profile(first));
      if (n !== run) return;
      set({ plans: { ...get().plans, [first]: found }, busy: null });
    }
    if (get().printer === first) await show(best());
    for (;;) {
      // Whatever the person is waiting on goes first.
      const next = get().plans[get().printer] ? get().owned.find((id) => !get().plans[id]) : get().printer;
      if (!next || n !== run) break;
      set({ comparing: `Checking the ${profile(next).name}` });
      const found = await engine.planFor(profile(next));
      if (n !== run) return;
      const waiting = get().printer === next;
      set({ plans: { ...get().plans, [next]: found }, ...(waiting ? { busy: null } : {}) });
      if (waiting) await show(best());
    }
    if (n === run) set({ comparing: null });
  };

  const begin = async (files: File[], read: () => Promise<ModelSummary>) => {
    const n = ++run;
    set({ files, summary: null, plans: {}, picked: null, view: null, error: null, saved: null, comparing: null, busy: 'Reading the model', screen: 'plan' });
    try {
      const summary = await read();
      if (n !== run) return;
      set({ summary });
      await work(n);
    } catch (e) {
      if (n === run) set({ error: message(e), busy: null, comparing: null });
    }
  };

  return {
    screen: 'plan', summary: null, files: [], owned: start.owned, goal: start.goal, printer: start.owned[0], plans: {}, picked: null, view: null,
    busy: null, comparing: null, error: null, saved: null,
    setScreen: (screen) => set({ screen }),
    open: (files) => begin(files, async () => engine.planOpen(await Promise.all(files.map(async (f) => ({ name: f.name, buffer: await f.arrayBuffer() }))))),
    sample: () => begin([], () => engine.planSample()),
    setGoal: (goal) => { set({ goal }); keep(); void show(best()); },
    setPrinter: (printer) => {
      if (printer === get().printer) return;
      set({ printer, view: null, picked: null });
      if (get().plans[printer]) void show(best());
      else if (get().summary) set({ busy: `Checking the ${profile(printer).name}` });
    },
    toggleOwned: (id) => {
      const owned = PRINTERS.map((p) => p.id).filter((p) => (p === id ? !get().owned.includes(id) : get().owned.includes(p)));
      if (!owned.length) return;
      const idle = !get().busy && !get().comparing;
      set({ owned }); keep();
      if (!owned.includes(get().printer)) get().setPrinter(owned.find((p) => get().plans[p]) ?? owned[0]);
      if (idle && get().summary) work(run).catch((e) => set({ error: message(e), busy: null, comparing: null }));
    },
    pick: (plan) => { if (plan.id !== get().picked) void show(plan); },
    download: async () => {
      const { picked, plans, printer, summary } = get();
      const plan = plans[printer]?.find((p) => p.id === picked);
      if (!plan || !summary) return;
      const p = profile(printer);
      set({ busy: 'Writing the slicer project', error: null });
      try {
        const bytes = await engine.planExport(plan, p);
        const file = `${summary.name} - ${plan.title} - ${p.name.replace(/^(Bambu Lab|Snapmaker) /, '')}.3mf`.replace(/[\\/:*?"<>|%]+/g, '');
        set({ busy: null, saved: await saveFile(file, bytes) });
      } catch (e) { set({ busy: null, error: message(e) }); }
    },
    dismiss: () => set({ error: null }),
  };
});
