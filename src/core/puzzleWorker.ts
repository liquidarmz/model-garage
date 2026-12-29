/// <reference lib="webworker" />
import wasmUrl from 'manifold-3d/manifold.wasm?url';
import { getKernel, setWasmLocator } from './geometry';
import { type PuzzlePair, type PuzzlePiece, PuzzleSolver } from './puzzle';

setWasmLocator(() => wasmUrl);
let solver: Promise<PuzzleSolver> | null = null;

self.onmessage = async (e: MessageEvent<{ pieces: PuzzlePiece[] } | { pair: PuzzlePair; at: number }>) => {
  try {
    if ('pieces' in e.data) {
      const { pieces } = e.data;
      solver = getKernel().then((k) => new PuzzleSolver(k, pieces));
      await solver;
      postMessage({ ready: true });
    } else {
      const { pair, at } = e.data;
      postMessage({ at, mates: (await solver!).pair(...pair) });
    }
  } catch (err) {
    postMessage({ error: err instanceof Error ? err.message : String(err) });
  }
};
