import { nodeCrew } from '../../../../tmp/crewhook';
import { it } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import * as L from '../src/core/loaders';
import { getKernel } from '../src/core/geometry';
import { RejoinSession } from '../src/core/rejoin';
import { PuzzleSolver } from '../src/core/puzzle';
const TT: any = ((globalThis as any).TT = {});
for (const k of ['pegMates','ballMates','pair','ready','slide','refine']) { const f = (PuzzleSolver.prototype as any)[k]; if (f) (PuzzleSolver.prototype as any)[k] = function (...x: any[]) { const t = Date.now(); const r = f.apply(this, x); TT[k] = (TT[k] ?? 0) + Date.now() - t; return r; }; }
it('c', async () => { const T0=Date.now();
  const s: any = new RejoinSession(await getKernel()), b = readFileSync(process.env.P!);
  const st: any[] = []; s.crew = nodeCrew(st);
  if (process.env.CACHE) { const C = JSON.parse(readFileSync(`/root/w/dump/${process.env.CACHE}.json`, 'utf8')).mates; let n = 0; s.crew = async (_: any, pairs: any[], found: any) => { if (n++) return pairs.forEach((_p, k) => found(k, [])); pairs.forEach((p, k) => found(k, C.filter((m: any) => m.a === p[0] && m.b === p[1]).map((m: any) => { const v = s.solver ?? s.solve(); v.ready(m.a); v.ready(m.b); const c = { ...m }; if (m.held && !m.exact && m.keyed && m.contact > 900) void 0; if (!m.exact) v.judge(c); return c; }))); }; } await s.open(await L.loadModelItems('x.3mf', b.buffer.slice(b.byteOffset, b.byteOffset + b.length) as any));
  const main = s.mainCluster(); if (s.solver) console.log('sum', s.solver.mates.length); console.log(JSON.stringify(st));
  // 12k colored surface points per piece at most, by area
  const pieces = s.pieces.map((p: any, i: number) => {
    const { positions: P, indices: I, colors: C } = p.mesh, n = I.length / 3, cum = new Float64Array(n + 1), N: number[][] = [];
    for (let t = 0; t < n; t++) { const [a, b, c] = [0, 1, 2].map((k) => [0, 1, 2].map((x) => P[I[t * 3 + k] * 3 + x])); const u = b.map((v, k) => v - a[k]), v = c.map((w, k) => w - a[k]); const x = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]], l = Math.hypot(...x); cum[t + 1] = cum[t] + l / 2; }
    return { name: p.name, area: cum[n], on: main.has(i), matrix: p.matrix, cum, P, I, C };
  });
  const total = pieces.reduce((x: number, p: any) => x + p.area, 0);
  let seed = 1; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const out = pieces.map((p: any) => { const m = Math.max(300, Math.round((p.area / total) * 60000)), pts: number[] = []; let t = 0;
    for (let k = 0; k < m; k++) { const at = ((k + rnd()) / m) * p.area; while (p.cum[t + 1] < at) t++; let r = rnd(), q = rnd(); if (r + q > 1) { r = 1 - r; q = 1 - q; }
      const [a, b, c] = [0, 1, 2].map((k) => [0, 1, 2].map((x) => p.P[p.I[t * 3 + k] * 3 + x])); const u = b.map((v, k) => v - a[k]), v = c.map((w, k) => w - a[k]); const x = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]], l = Math.hypot(...x) || 1;
      pts.push(...a.map((A: number, k: number) => +(A + r * u[k] + q * v[k]).toFixed(3)), ...x.map((y) => +(y / l).toFixed(3)), p.C ? p.C[t] : 0); }
    return { name: p.name, on: p.on, matrix: p.matrix, pts }; });
  writeFileSync(`/root/w/dump/${process.env.N}.json`, JSON.stringify({ palette: s.palette, pieces: out, used: s.solver?.last ?? null, mates: (s.solver?.mates ?? []).map((m: any) => ({ a: m.a, b: m.b, matrix: m.matrix, contact: m.contact, hint: m.hint, exact: !!m.exact, firm: !!m.firm, ball: !!m.ball, keyed: m.keyed ?? 0, held: m.held ?? 0, snug: m.snug ?? 1 })), matches: s.matches.map((m: any) => ({ a: m.a, b: m.b, pick: m.pick, sure: m.sure, fits: m.fits.map((f: any) => f.matrix) })) }));
  console.log(process.env.N, s.pieces.length, main.size, 'sec', ((Date.now()-T0)/1000).toFixed(0));
}, 560000);
