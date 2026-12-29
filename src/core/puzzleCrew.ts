import type { Mate, PuzzleCrew } from './puzzle';

/** Shares the pairs out over a few workers, each with its own copy of the pieces. */
export const crew: PuzzleCrew = (pieces, pairs, found) => new Promise((resolve, reject) => {
  // Each helper keeps its own copy, so big models get fewer of them.
  const size = pieces.reduce((n, p) => n + p.mesh.indices.length / 3, 0);
  const count = Math.min(pairs.length, size > 2e6 ? 4 : 8, Math.max(1, (navigator.hardwareConcurrency || 4) - 1));
  const workers: Worker[] = [];
  let next = 0, left = pairs.length;
  const stop = (err?: unknown) => {
    for (const w of workers) w.terminate();
    if (err) reject(err); else resolve();
  };
  try {
    for (let i = 0; i < count; i++) {
      const w = new Worker(new URL('./puzzleWorker.ts', import.meta.url), { type: 'module' });
      workers.push(w);
      w.onmessage = (e: MessageEvent<{ at?: number; mates?: Mate[]; error?: string }>) => {
        if (e.data.error) return stop(new Error(e.data.error));
        if (e.data.mates) { found(e.data.at!, e.data.mates); if (!--left) return stop(); }
        if (next < pairs.length) { w.postMessage({ pair: pairs[next], at: next }); next++; }
      };
      w.onerror = (e) => stop(new Error(e.message || 'A helper could not start.'));
      w.postMessage({ pieces });
    }
    if (!pairs.length) stop();
  } catch (e) {
    stop(e);
  }
});

/** Null where workers do not exist, such as in tests. */
export const puzzleCrew: PuzzleCrew | null = typeof Worker === 'undefined' ? null : crew;
