/**
 * Lets Claude decide where a model should come apart. Claude is good at
 * seeing what a shape is ("that's a cape"), the engine is good at making
 * exact cuts. So the engine finds and measures possible cuts, Claude looks
 * at pictures of them and picks by number, and the engine checks the result.
 */
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import type { TriMesh, Vec3 } from '../core/mesh';
import { type Candidate, toCut, reasonsFor } from '../core/smartcut';
import type { CutSpec } from '../core/pipeline';
import { type PrinterProfile, fitsPrinterAnyOrientation } from '../core/printers';
import type { SampleFn } from './colorPlan';

const TILE = 760;
/** From in front, behind, each side, and two high corners. Z is up. */
const VIEWS: { name: string; dir: Vec3 }[] = [
  { name: 'Front', dir: [0, -1, 0.12] }, { name: 'Front corner', dir: [0.75, -0.75, 0.45] }, { name: 'Right side', dir: [1, 0, 0.12] },
  { name: 'Back', dir: [0, 1, 0.12] }, { name: 'Back corner', dir: [-0.75, 0.75, 0.45] }, { name: 'Left side', dir: [-1, 0, 0.12] },
];
const HUES = ['#e6194b', '#0a7d2c', '#1f4fe0', '#d35400', '#8e24aa', '#00838f', '#c2185b', '#5d4037', '#6a7b00', '#283593'];

/** Pictures of the model: plain, then with every possible cut drawn and numbered. */
export function drawChoices(mesh: TriMesh, choices: Candidate[]): HTMLCanvasElement[] {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(mesh.positions, 3));
  g.setIndex(new THREE.BufferAttribute(mesh.indices.slice(), 1));
  const bvh = new MeshBVH(g);
  const flat = g.toNonIndexed();
  flat.computeVertexNormals();
  flat.computeBoundingSphere();
  const { center, radius } = flat.boundingSphere!;
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setSize(TILE, TILE, false);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#ffffff');
  scene.add(new THREE.HemisphereLight(0xffffff, 0x777777, 1.6));
  const sun = new THREE.DirectionalLight(0xffffff, 2);
  scene.add(sun);
  scene.add(new THREE.Mesh(flat, new THREE.MeshStandardMaterial({ color: '#c3c9d1', roughness: 0.8, polygonOffset: true, polygonOffsetFactor: 2, polygonOffsetUnits: 2 })));
  // Seams as thin tubes, so they show at any size.
  const seams = new THREE.Group();
  const tube = radius * 0.007;
  choices.forEach((c, i) => {
    const mat = new THREE.MeshBasicMaterial({ color: HUES[i % HUES.length] });
    for (const loop of c.outline) {
      if (loop.length < 3) continue;
      const step = Math.max(1, Math.floor(loop.length / 160));
      const pts = loop.filter((_, k) => k % step === 0).map((p) => new THREE.Vector3(...p));
      if (pts.length < 3) continue;
      const path = new THREE.CurvePath<THREE.Vector3>();
      pts.forEach((p, k) => path.add(new THREE.LineCurve3(p, pts[(k + 1) % pts.length])));
      seams.add(new THREE.Mesh(new THREE.TubeGeometry(path, pts.length * 2, tube, 5, true), mat));
    }
  });
  scene.add(seams);
  const sheet = () => {
    const c = document.createElement('canvas');
    c.width = TILE * 3; c.height = TILE;
    return c;
  };
  const plain = [sheet(), sheet()], marked = [sheet(), sheet()];
  VIEWS.forEach((v, i) => {
    const dir = new THREE.Vector3(...v.dir).normalize();
    const cam = new THREE.OrthographicCamera(-radius * 1.04, radius * 1.04, radius * 1.04, -radius * 1.04, 0.1, radius * 6);
    cam.up.set(0, 0, 1);
    cam.position.copy(center).addScaledVector(dir, radius * 3);
    cam.lookAt(center);
    cam.updateMatrixWorld();
    sun.position.copy(cam.position).add(new THREE.Vector3(-dir.y, dir.x, 1).multiplyScalar(radius * 1.5));
    const x = (i % 3) * TILE;
    for (const [on, sheets] of [[false, plain], [true, marked]] as const) {
      seams.visible = on;
      renderer.render(scene, cam);
      const ctx = sheets[Math.floor(i / 3)].getContext('2d')!;
      ctx.drawImage(renderer.domElement, x, 0);
      ctx.font = '600 22px sans-serif';
      ctx.fillStyle = '#333';
      ctx.textAlign = 'left';
      ctx.fillText(v.name, x + 14, 30);
      if (on) label(ctx, x, cam, dir);
    }
  });

  function label(ctx: CanvasRenderingContext2D, x0: number, cam: THREE.Camera, dir: THREE.Vector3) {
    const ray = new THREE.Ray();
    const taken: [number, number][] = [];
    ctx.font = 'bold 22px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    choices.forEach((c, i) => {
      const pts = c.outline.flat();
      const step = Math.max(1, Math.floor(pts.length / 40));
      const seen: [number, number][] = [];
      let tried = 0;
      for (let k = 0; k < pts.length; k += step) {
        tried++;
        ray.set(new THREE.Vector3(...pts[k]).addScaledVector(dir, tube * 3), dir);
        if (bvh.raycastFirst(ray, THREE.DoubleSide)) continue;
        const s = new THREE.Vector3(...pts[k]).project(cam);
        seen.push([(s.x * 0.5 + 0.5) * TILE, (0.5 - s.y * 0.5) * TILE]);
      }
      if (seen.length < Math.max(2, tried * 0.12)) return; // barely visible from here
      // Put the number on the seam, wherever it is clearest of the others.
      const gap = (p: [number, number]) => Math.min(60, ...taken.map((t) => Math.hypot(t[0] - p[0], t[1] - p[1])));
      const [px, py] = seen.reduce((b, p) => (gap(p) > gap(b) + 1 ? p : b), seen[Math.floor(seen.length / 2)]);
      taken.push([px, py]);
      ctx.beginPath();
      ctx.arc(x0 + px, py, 17, 0, Math.PI * 2);
      ctx.fillStyle = HUES[i % HUES.length];
      ctx.fill();
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = '#fff';
      ctx.stroke();
      ctx.fillStyle = '#fff';
      ctx.fillText(String(i + 1), x0 + px, py + 1);
    });
    ctx.textBaseline = 'alphabetic';
  }
  renderer.dispose();
  renderer.forceContextLoss();
  g.dispose();
  flat.dispose();
  return [...marked, ...plain];
}

export interface ChopAsk {
  printer: PrinterProfile;
  size: Vec3;
  note: string;
  /** Pieces from Claude's last plan, when the user is asking for changes. */
  previous?: string;
  signal?: AbortSignal;
}

export function chopPrompt(choices: Candidate[], o: ChopAsk, pictures: number): string {
  const list = choices.map((c, i) => `${i + 1}: seam ${Math.round(c.perimeter)} mm, seen from ${Math.round(c.seen * 100)}% of angles, frees ${(c.balance * 100).toFixed(c.balance < 0.1 ? 1 : 0)}% of the model, narrows ${Math.round(c.neck * 100)}%${c.joint > 0.45 ? ', where a smaller shape joins a bigger one' : ''}${c.room ? '' : ', too thin for a connector'}`).join('\n');
  const fits = fitsPrinterAnyOrientation(o.size, o.printer);
  const note = o.note.trim();
  return [
    'You are helping someone cut a 3D model into parts for 3D printing, so the seams are hard to notice, each part prints well, and the parts make sense as things to paint or print in one color.',
    `The first two images show the model from six sides with every possible cut drawn as a colored ring and numbered.${pictures > 2 ? ' The last two show the same views without the rings, so you can see what the model is.' : ''} A number is missing from a view when that seam is hidden there.`,
    '',
    `The model is ${o.size.map((v) => Math.round(v)).join(' x ')} mm (width x depth x height). The printer is a ${o.printer.name} with room for ${o.printer.volume.join(' x ')} mm. The whole model ${fits ? 'already fits, so cut only where it helps' : 'does NOT fit, so it has to be cut; the app adds cuts if yours are not enough'}.`,
    '',
    'Possible cuts:',
    list,
    '',
    'First work out what the model is and what its real parts are (head, cape, sword, base and so on). Then choose the fewest cuts that separate it along those parts.',
    'Prefer seams that follow a natural border or a crease, or that sit behind or under something. Avoid cutting across a face, open smooth surfaces or fine detail. When several rings sit close together, choose only the best one. A cut only affects the spot its ring goes around.',
    ...(o.previous ? [`Your last plan freed these pieces: ${o.previous}. The person wants something different, so change it to follow their words.`] : []),
    ...(note ? ['', 'What the person asked for, which comes first:', JSON.stringify(note)] : []),
    '',
    'Reply with only JSON in this shape:',
    '{"model":"A knight with a shield","body":"Torso and legs","cuts":[{"number":3,"piece":"Shield arm","why":"Hidden under the shoulder plate"}],"summary":"One or two plain sentences on the plan, and anything they asked for that none of these cuts can do."}',
    '"piece" is a short name for the smaller part that cut frees. "body" names what is left. "why" is under 15 words. Use an empty "cuts" list if it should stay in one piece.',
  ].join('\n');
}

export interface ChopAnswer { cuts: CutSpec[]; summary: string }

/** Check Claude's reply and turn it into cuts, biggest piece first. */
export function readChop(reply: unknown, choices: Candidate[]): ChopAnswer {
  const r = (reply && typeof reply === 'object' ? reply : {}) as { model?: unknown; body?: unknown; cuts?: unknown; summary?: unknown };
  const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  if (!Array.isArray(r.cuts)) throw new Error("Claude's answer could not be read. Try again.");
  const used = new Set<number>();
  const picks: { c: Candidate; cut: CutSpec }[] = [];
  for (const x of r.cuts as { number?: unknown; piece?: unknown; why?: unknown }[]) {
    const n = Number(x?.number);
    if (!Number.isInteger(n) || n < 1 || n > choices.length || used.has(n)) continue;
    used.add(n);
    const c = choices[n - 1];
    const why = text(x.why, 140);
    picks.push({ c, cut: { ...toCut(c, [...(why ? [why] : []), ...reasonsFor(c)]), frees: text(x.piece, 40) || undefined, from: text(r.body, 40) || undefined } });
  }
  if (r.cuts.length && !picks.length) throw new Error('Claude picked cuts that do not exist. Try again.');
  picks.sort((a, b) => b.c.balance - a.c.balance);
  return { cuts: picks.map((p) => p.cut), summary: text(r.summary, 400) || text(r.model, 120) || 'Cuts chosen by looking at the model.' };
}

export async function askForChop(sample: SampleFn, mesh: TriMesh, choices: Candidate[], o: ChopAsk): Promise<ChopAnswer> {
  const max = (await sample.limits().catch(() => null))?.images?.maxCount ?? 2;
  if (max < 2) throw new Error('Claude cannot look at enough pictures here.');
  const sheets = drawChoices(mesh, choices).slice(0, max >= 4 ? 4 : 2);
  const images = await Promise.all(sheets.map((c) => new Promise<Blob>((ok, no) => c.toBlob((b) => (b ? ok(b) : no(new Error('Could not draw the model for Claude.'))), 'image/jpeg', 0.9))));
  const reply = await sample.json(chopPrompt(choices, o, images.length), { images, signal: o.signal, cache: false, modelTier: 'complex' });
  return readChop(reply, choices);
}
