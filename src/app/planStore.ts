import { create } from 'zustand';
import { createEngine } from './engineClient';
import { saveFile } from './saveFile';
import { type Photo, MOST, isPicture, readPhoto } from './photos';
import type { RejoinView } from './store';
import { PRINTERS, type PrinterProfile } from '../core/printers';
import type { Crop } from '../core/picture';
import type { Vec3 } from '../core/mesh';
import type { MergeReport, RejoinEdit, RejoinState } from '../core/rejoin';
import { type Goal, type ModelSummary, type PieceView, type PrintPlan, rank } from '../core/planner';

interface PlanState {
  /** The front page; the hand tools are one click away. */
  screen: 'plan' | 'edit';
  summary: ModelSummary | null;
  files: File[];
  /** The pieces as they go together, until they are fused. */
  puzzle: RejoinView | null;
  /** Filaments, which grow when a piece is given a new color. */
  palette: string[];
  stage: 'puzzle' | 'print';
  report: MergeReport | null;
  /** Printing the pieces apart although they fit together. */
  apart: boolean;
  goal: Goal;
  printer: string;
  /** The fused model on each printer; null when it can't go there in one piece. */
  whole: Record<string, PrintPlan | null>;
  /** Print the pieces that were left out next to the fused model. */
  beside: boolean;
  setBeside(on: boolean): Promise<void>;
  /** Every other way, worked out only when asked for. */
  plans: Record<string, PrintPlan[]>;
  picked: string | null;
  view: { plan: PrintPlan; pieces: PieceView[] } | null;
  busy: string | null;
  error: string | null;
  saved: string | null;
  setScreen(s: 'plan' | 'edit'): void;
  open(files: File[]): Promise<void>;
  sample(): Promise<void>;
  /** Put the pieces together even though they do not look like one model. */
  forcePuzzle(): Promise<void>;
  /** Pictures of the finished model to check against, and ones that came inside the file. */
  photos: Photo[];
  packed: Photo[];
  /** The picture on show. */
  shownPhoto: number | null;
  addPhotos(files: Blob[]): Promise<void>;
  /** Check against a picture that came with the file. */
  takePacked(id: number): Promise<void>;
  removePhoto(id: number): Promise<void>;
  /** Say where in a picture the model is. */
  cropPhoto(id: number, crop: Crop | undefined): Promise<void>;
  showPhoto(id: number): void;
  /** Where the shown picture was taken from; a new object turns the 3D view there. */
  aim: { toward: Vec3 } | null;
  aimLikePhoto(): void;
  undoLook(): Promise<void>;
  setPuzzle(patch: Partial<RejoinView>): void;
  edit(e: RejoinEdit): Promise<void>;
  pickFace(piece: number, at: Vec3): void;
  colorPiece(piece: number, color: string): Promise<void>;
  fuse(): Promise<void>;
  keepApart(): Promise<void>;
  back(): void;
  setGoal(g: Goal): void;
  setPrinter(id: string): Promise<void>;
  /** Work out the other ways to print it. */
  compare(): Promise<void>;
  pick(plan: PrintPlan): void;
  download(): Promise<void>;
  dismiss(): void;
}

const engine = createEngine();
const KEY = 'model-garage-printing';

function remembered(): { printer: string; goal: Goal } {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    return { printer: PRINTERS.some((p) => p.id === v.printer) ? v.printer : PRINTERS[0].id, goal: v.goal ?? 'balanced' };
  } catch { return { printer: PRINTERS[0].id, goal: 'balanced' }; }
}

const profile = (id: string): PrinterProfile => PRINTERS.find((p) => p.id === id)!;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export const usePlans = create<PlanState>((set, get) => {
  const start = remembered();
  /** Bumped for every new model so late answers about the last one are dropped. */
  let run = 0;
  let shown = 0;
  engine.onProgress = (label) => { if (get().busy) set({ busy: label }); };

  const keep = () => { try { localStorage.setItem(KEY, JSON.stringify({ printer: get().printer, goal: get().goal })); } catch { /* private browsing */ } };

  /** Do something slow, showing what is going on and any trouble. */
  const work = async (label: string, job: (fresh: () => boolean) => Promise<void>) => {
    const n = run, fresh = () => n === run;
    set({ busy: label, error: null });
    try { await job(fresh); } catch (e) { if (fresh()) set({ error: message(e) }); }
    if (fresh()) set({ busy: null });
  };

  const show = async (plan: PrintPlan | null | undefined) => {
    const n = ++shown;
    if (!plan) { set({ picked: null, view: null }); return; }
    set({ picked: plan.id, saved: null });
    const pieces = await engine.planView(plan);
    if (n === shown) set({ view: { plan, pieces } });
  };

  /** Fit the model on the chosen printer: whole when it was fused, otherwise the best of every way. */
  const fit = async (fresh: () => boolean) => {
    const id = get().printer;
    if (get().report && !get().apart) {
      if (!(id in get().whole)) {
        const plan = await engine.planWhole(profile(id), get().beside);
        if (!fresh()) return;
        set({ whole: { ...get().whole, [id]: plan } });
      }
      if (get().printer === id) await show(get().whole[id]);
      if (get().whole[id]) return;
    }
    await others(fresh, true);
  };

  const others = async (fresh: () => boolean, pickBest: boolean) => {
    const id = get().printer;
    if (!get().plans[id]) {
      const found = await engine.planFor(profile(id));
      if (!fresh()) return;
      set({ plans: { ...get().plans, [id]: found } });
    }
    if (pickBest && get().printer === id) await show(rank(get().plans[id], get().goal)[0]);
  };

  const showPuzzle = (state: RejoinState & { meshes: PieceView['mesh'][] }, summary: ModelSummary) => {
    const still = typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    set({
      summary, stage: 'puzzle', palette: summary.palette,
      puzzle: { name: summary.name, pieces: state.pieces.map((p, i) => ({ ...p, mesh: state.meshes[i] })), joints: state.joints, reach: 0.4, spread: still ? 0 : 1, selected: null, picking: null },
    });
    if (still) return;
    // Show the pieces apart for a moment, then slide them home.
    const n = run, began = performance.now() + 500;
    const step = (now: number) => {
      const p = get().puzzle;
      if (n !== run || !p) return;
      const t = Math.min(1, Math.max(0, (now - began) / 1300)), spread = (1 - t) ** 3;
      set({ puzzle: { ...p, spread } });
      if (t < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  };

  /** Compare the assembly with the pictures and take over what they show. */
  const look = async (fresh: () => boolean) => {
    const { photos, puzzle } = get();
    if (!photos.length || !puzzle) return;
    set({ busy: photos.length > 1 ? 'Comparing with your pictures' : 'Comparing with your picture' });
    const { state, reports } = await engine.puzzleLook(photos.map((p) => ({ image: p.image, crop: p.crop })));
    if (!fresh()) return;
    change(state);
    const list = get().photos.map((p) => { const k = photos.findIndex((q) => q.id === p.id); return k < 0 ? p : { ...p, report: reports[k] }; });
    // Show the one that agrees best, so the 3D view can take the same angle.
    const best = reports.reduce((m, r, i) => (r.score > reports[m].score ? i : m), 0);
    const shownPhoto = photos.some((p) => p.id === get().shownPhoto) && reports.length > 1 && reports[photos.findIndex((p) => p.id === get().shownPhoto)].clear ? get().shownPhoto : photos[best].id;
    set({ photos: list, shownPhoto });
    if (reports[photos.findIndex((p) => p.id === shownPhoto)].clear) get().aimLikePhoto();
  };

  const keepPhotos = async (files: Blob[]) => {
    const read = await Promise.all(files.map((f) => readPhoto(f, (f as File).name || 'Pasted picture')));
    const photos = [...get().photos, ...read].slice(-MOST);
    forget(get().photos.filter((p) => !photos.includes(p)));
    set({ photos, shownPhoto: read[0].id });
  };

  const forget = (list: Photo[]) => { for (const p of list) URL.revokeObjectURL(p.url); };

  const begin = async (files: File[], pictures: Blob[] | null, read: () => Promise<ModelSummary>) => {
    run++;
    // Pictures dropped before the model wait for it; ones of the last model go with it.
    const waiting = !get().summary || pictures?.length ? get().photos : [];
    if (get().summary) { forget(get().photos); forget(get().packed); }
    set({ photos: get().summary ? [] : waiting, packed: [], shownPhoto: get().summary ? null : get().shownPhoto });
    set({ files, summary: null, puzzle: null, report: null, apart: false, whole: {}, plans: {}, picked: null, view: null, saved: null, screen: 'plan', aim: null });
    await work('Reading the model', async (fresh) => {
      if (pictures?.length) await keepPhotos(pictures);
      const summary = await read();
      if (!fresh()) return;
      set({ palette: summary.palette });
      if (summary.pieces.length > 1 && !summary.locked) {
        set({ busy: 'Looking at how the pieces fit' });
        const { state, summary: next } = await engine.puzzleSolve();
        if (!fresh()) return;
        if (state) {
          showPuzzle(state, next);
          const packed = await Promise.all((await engine.planPictures()).map((p) => readPhoto(new Blob([p.bytes as BlobPart], { type: p.type }), p.name).catch(() => null)));
          if (!fresh()) return;
          set({ packed: packed.filter((p) => !!p) });
          await look(fresh);
          return;
        }
        set({ summary: next, stage: 'print' });
      } else set({ summary, stage: 'print' });
      await fit(fresh);
    });
  };

  const change = (state: RejoinState) => {
    const p = get().puzzle;
    if (p) set({ puzzle: { ...p, guided: state.guided, joints: state.joints, pieces: p.pieces.map((x, i) => ({ ...x, ...state.pieces[i] })) } });
  };

  return {
    screen: 'plan', summary: null, files: [], puzzle: null, palette: ['#D0D0D0'], stage: 'print', report: null, apart: false,
    goal: start.goal, printer: start.printer, whole: {}, beside: true, plans: {}, picked: null, view: null, busy: null, error: null, saved: null,
    setScreen: (screen) => set({ screen }),
    open: async (all) => {
      const files = all.filter((f) => !isPicture(f)), pictures = all.filter(isPicture);
      if (!files.length) { await get().addPhotos(pictures); return; }
      await begin(files, pictures, async () => engine.planOpen(await Promise.all(files.map(async (f) => ({ name: f.name, buffer: await f.arrayBuffer() })))));
    },
    sample: () => begin([], null, () => engine.planSample()),
    forcePuzzle: () => work('Looking at how the pieces fit', async (fresh) => {
      const { state, summary } = await engine.puzzleSolve(true);
      if (!fresh()) return;
      if (state) { showPuzzle(state, summary); await look(fresh); } else set({ error: summary.rejoin.note });
    }),
    photos: [], packed: [], shownPhoto: null,
    addPhotos: async (files) => {
      if (!files.length) return;
      if (!get().summary) {
        await work('Reading the picture', async () => { await keepPhotos(files); });
        return;
      }
      await work('Comparing with your picture', async (fresh) => { await keepPhotos(files); if (fresh()) await look(fresh); });
    },
    takePacked: async (id) => {
      const p = get().packed.find((x) => x.id === id);
      if (!p) return;
      set({ packed: get().packed.filter((x) => x !== p), photos: [...get().photos, p].slice(-MOST), shownPhoto: id });
      await work('Comparing with the picture', look);
    },
    removePhoto: async (id) => {
      const photos = get().photos.filter((p) => p.id !== id);
      forget(get().photos.filter((p) => p.id === id));
      set({ photos, shownPhoto: photos[0]?.id ?? null });
    },
    cropPhoto: async (id, crop) => {
      set({ photos: get().photos.map((p) => (p.id === id ? { ...p, crop } : p)), shownPhoto: id });
      await work('Comparing with your picture', look);
    },
    showPhoto: (id) => { set({ shownPhoto: id }); get().aimLikePhoto(); },
    aim: null,
    aimLikePhoto: () => {
      const r = get().photos.find((p) => p.id === get().shownPhoto)?.report;
      if (r?.clear) set({ aim: { toward: r.camera.toward } });
    },
    undoLook: () => work('Putting the pieces back', async (fresh) => {
      const state = await engine.puzzleUnlook();
      if (!fresh()) return;
      change(state);
      set({ photos: get().photos.map((p) => ({ ...p, report: undefined })) });
    }),
    setPuzzle: (patch) => { const p = get().puzzle; if (p) set({ puzzle: { ...p, ...patch } }); },
    edit: (e) => work('Moving the pieces', async (fresh) => { const s = await engine.puzzleEdit(e); if (fresh()) change(s); }),
    pickFace: (piece, point) => {
      const p = get().puzzle;
      if (!p?.picking) return;
      const first = p.picking[0];
      if (!first || first.piece === piece) { set({ puzzle: { ...p, picking: [{ piece, point }] } }); return; }
      set({ puzzle: { ...p, picking: null } });
      void get().edit({ kind: 'mate', a: first.piece, pa: first.point, b: piece, pb: point });
    },
    colorPiece: async (piece, color) => {
      const p = get().puzzle;
      if (!p) return;
      const palette = [...get().palette], hex = color.toUpperCase(), { slot } = p.pieces[piece];
      let to = palette.findIndex((c) => c.toUpperCase().slice(0, 7) === hex);
      // Dragging through a color picker should not leave a trail of filaments behind.
      const own = slot !== null && slot >= get().summary!.palette.length && !p.pieces.some((x, i) => i !== piece && x.slot === slot);
      if (to < 0 && own) { to = slot; palette[slot] = hex; }
      if (to < 0) {
        if (palette.length >= 16) { set({ error: 'That is 16 filaments already. Pick one of the colors in use.' }); return; }
        to = palette.push(hex) - 1;
      }
      set({ palette });
      if (to !== slot) change(await engine.puzzleEdit({ kind: 'slot', piece, slot: to }));
    },
    fuse: () => work('Making it one piece', async (fresh) => {
      const { report, summary } = await engine.puzzleFuse(get().palette, get().puzzle?.reach ?? 0.4);
      if (!fresh()) return;
      set({ report, summary, apart: false, stage: 'print', whole: {}, plans: {}, view: null, picked: null });
      await fit(fresh);
    }),
    keepApart: () => work('Laying out the pieces', async (fresh) => { set({ stage: 'print', apart: true, view: null, picked: null }); await fit(fresh); }),
    back: () => set({ stage: 'puzzle', saved: null }),
    setGoal: (goal) => { set({ goal }); keep(); },
    setPrinter: async (printer) => {
      if (printer === get().printer) return;
      set({ printer, view: null, picked: null, saved: null }); keep();
      if (get().summary && get().stage === 'print') await work(`Checking the ${profile(printer).name}`, fit);
    },
    setBeside: async (beside) => {
      set({ beside, whole: {}, view: null, picked: null, saved: null });
      await work('Laying it out again', fit);
    },
    compare: () => work('Trying the other ways to print it', (fresh) => others(fresh, false)),
    pick: (plan) => { if (plan.id !== get().picked) show(plan).catch((e) => set({ error: message(e) })); },
    download: async () => {
      const { view, printer, summary } = get();
      if (!view || !summary) return;
      const p = profile(printer);
      await work('Writing the slicer project', async () => {
        const bytes = await engine.planExport(view.plan, p);
        const how = view.plan.set.startsWith('whole') ? (view.plan.scale < 1 ? `whole ${Math.round(view.plan.scale * 100)}%` : 'whole') : view.plan.title;
        const file = `${summary.name} - ${how} - ${p.name.replace(/^(Bambu Lab|Snapmaker) /, '')}.3mf`.replace(/[\\/:*?"<>|%]+/g, '');
        set({ saved: await saveFile(file, bytes) });
      });
    },
    dismiss: () => set({ error: null }),
  };
});
