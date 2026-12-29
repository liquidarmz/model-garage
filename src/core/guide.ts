/** Use pictures of the finished model to choose between ways the pieces could go together. */
import { type Mat4, invRigid, mulMat } from './mat';
import type { PictureJudge, PictureMatch } from './picture';
import type { Mate } from './puzzle';

/** What moving a piece onto another joint has to answer to. */
export interface Rules {
  /** Share of the smaller piece that would end up inside another, 0 when they are clear of each other. */
  clash(a: number, b: number, from: Mat4): number;
  /** How convincing a joint is from its shape alone. */
  worth(m: Mate): number;
  /** Whether two joints put the pieces in all but the same place. */
  same?(m: Mate, o: Mate): boolean;
}

export interface Guided {
  places: (Mat4 | null)[];
  mates: Mate[];
  /** The best view of the final arrangement in each picture. */
  views: PictureMatch[];
  /** Pieces that ended up somewhere else because of the pictures. */
  moved: number[];
  /** Joints that could have gone another way, where the pictures clearly speak for the one chosen. */
  settled: Mate[];
  before: number;
  after: number;
}

/** Below this the pictures and the model have too little in common to change anything. */
export const CLEAR = 0.6;
/**
 * How clearly the picture must speak for a change where the two ways differ (1 = every spot), more for a joint
 * whose shape fits worse than the one it replaces, and more again when the shapes were sure.
 */
const SPEAKS = 0.2, DOUBT = 0.25, SURE = 0.12;
/** And more for leaving a joint whose surfaces were plainly made for each other. */
const TELLING = 0.25;
const telling = (m: Mate) => (m.ball ? 1 : Math.max(m.keyed ?? 0, m.held ?? 0) * (m.snug ?? 0));
const NOD = 0.004;
/** Only a picture this clear may move a piece whose shape left no doubt. */
const PLAIN = 0.75;
/** Fewer changed spots than this could be noise. */
const SPOTS = 30;
/** How much better the whole picture must agree before a large part is turned. */
const BIG = 0.02;

export function followPictures(judges: PictureJudge[], size: number[], start: (Mat4 | null)[], used: (Mate & { sure?: boolean })[], all: Mate[], rules: Rules, tell: (label: string) => void = () => {}): Guided {
  const n = start.length, asked = judges;
  let places = start.slice(), mates: (Mate & { sure?: boolean })[] = used.slice();
  let views = judges.map((j) => j.tidy(places, j.search(places)));
  // One picture in which the model cannot be made out should not muddle what a clear one shows.
  const first = views, clear = judges.map((_, k) => (first[k][0]?.score ?? 0) >= CLEAR);
  if (clear.includes(true) && clear.includes(false)) { judges = judges.filter((_, k) => clear[k]); views = views.filter((_, k) => clear[k]); }
  const every = () => { let at = 0; return asked.map((_, k) => (judges.length === asked.length || clear[k] ? views[at++] : first[k])[0]); };
  /** Stays put, so the camera keeps its bearings; everything else moves around it. */
  const anchor = size.reduce((m, v, i) => (start[i] && (m < 0 || v > size[m]) ? i : m), -1);
  const whole = start.reduce((sum, m, i) => sum + (m ? size[i] : 0), 0);
  const mean = (list: number[]) => list.reduce((a, b) => a + b, 0) / Math.max(1, list.length);
  const best = (v: PictureMatch[][]) => mean(v.map((x) => x[0]?.score ?? 0));
  const before = best(views), moved = new Set<number>();
  let now = before;

  /** Pieces that hang on `f` once its link towards `from` is cut. */
  const branch = (f: number, from: number): { side: Set<number>; cut: (Mate & { sure?: boolean }) | null } => {
    const next = (i: number, not: Mate | null) => mates.filter((m) => m !== not && (m.a === i || m.b === i)).map((m) => ({ m, to: m.a === i ? m.b : m.a }));
    // Walk from the other piece until this one is reached; the last link is the one to cut.
    const came = new Map<number, (Mate & { sure?: boolean }) | null>([[from, null]]), queue = [from];
    while (queue.length && !came.has(f)) {
      const i = queue.shift()!;
      for (const { m, to } of next(i, null)) if (!came.has(to)) { came.set(to, m); queue.push(to); }
    }
    const cut = came.get(f) ?? null, side = new Set([f]), todo = [f];
    if (cut) while (todo.length) for (const { to } of next(todo.pop()!, cut)) if (!side.has(to)) { side.add(to); todo.push(to); }
    return { side, cut };
  };

  const fits = (next: (Mat4 | null)[], side: Set<number>) => {
    for (const i of side) for (let k = 0; k < n; k++) {
      if (side.has(k) || !next[k]) continue;
      const [a, b] = i < k ? [i, k] : [k, i];
      if (rules.clash(a, b, mulMat(invRigid(next[a]!), next[b]!)) > 0.05) return false;
    }
    return true;
  };
  const closer = (next: (Mat4 | null)[]) => judges.map((j, k) => views[k].slice(0, 3).map((q) => j.refine(next, q)).sort((x, y) => y.score - x.score));
  /** The arrangement with one joint swapped for another. */
  const swap = (from: number, f: number, m: Mate) => {
    const { side, cut } = branch(f, from), was = places[f], next = places.slice();
    const at = mulMat(places[from]!, f === m.b ? m.matrix : invRigid(m.matrix));
    if (was) { const by = mulMat(at, invRigid(was)); for (const i of side) next[i] = mulMat(by, places[i]!); } else next[f] = at;
    return { side, cut, next };
  };

  /** What the pictures say about a change, by the spots that look different. */
  const heard = (one: (Mat4 | null)[], two: (Mat4 | null)[], from: PictureMatch[][]) => {
    let gain = 0, spots = 0, wide = 0;
    judges.forEach((j, k) => { const v = j.versus(one, two, from[k][0].camera); gain += v.gain * v.spots; spots += v.spots; wide = Math.max(wide, v.spots / j.area); });
    return { gain: spots ? gain / spots : 0, spots, wide };
  };

  for (let round = 0; round < 2 * n; round++) {
    const tries: { places: (Mat4 | null)[]; mate: Mate; cut: (Mate & { sure?: boolean }) | null; side: Set<number>; need: number; quick: number }[] = [], big: typeof tries = [], unsure: typeof tries = [];
    for (const m of all) for (const [from, f] of [[m.a, m.b], [m.b, m.a]]) {
      if (!places[from] || mates.includes(m)) continue;
      const { side, cut, next } = swap(from, f, m), was = places[f];
      if (was && !cut) continue;
      if (side.has(from) || side.has(anchor)) continue;
      if (cut?.exact) continue;
      // Shapes that were made for each other outweigh any picture, and a busy picture cannot overrule a sure joint.
      if (cut?.sure && (before < PLAIN || telling(cut) > 0.6)) continue;
      // When the shapes prefer the other joint too, the picture only has to nod.
      const nod = !!cut && rules.worth(m) > rules.worth(cut) * 1.1;
      const doubt = cut ? Math.max(0, 1 - rules.worth(m) / Math.max(1e-6, rules.worth(cut))) : 0;
      // A head or a pair of legs changes the whole outline, and with it where the picture seems taken from.
      if (was && [...side].reduce((v, i) => v + size[i], 0) > whole * 0.12) { if (!round && (!cut || (cut.a === m.a && cut.b === m.b))) big.push({ places: next, mate: m, cut, side, need: nod ? NOD : BIG + BIG * doubt + (cut?.sure ? BIG / 2 : 0) + (cut ? BIG * 2 * telling(cut) : 0), quick: 0 }); continue; }
      const need = SPEAKS + DOUBT * doubt + (cut?.sure ? SURE : 0) + (cut ? TELLING * telling(cut) : 0), said = heard(places, next, views);
      // Even a small piece in the wrong place can fool the eye about where the picture was taken from.
      if (!round && was && cut && !cut.sure && cut.a === m.a && cut.b === m.b && doubt < 0.5) unsure.push({ places: next, mate: m, cut, side, need: nod ? NOD : BIG * 1.5 + BIG * doubt + BIG * 2 * telling(cut), quick: 0 });
      if (said.gain > need * 0.6 && said.spots >= SPOTS) tries.push({ places: next, mate: m, cut, side, need, quick: said.gain * Math.sqrt(said.spots) });
    }
    tries.sort((a, b) => b.quick - a.quick);
    big.push(...unsure.sort((a, b) => rules.worth(b.mate) - rules.worth(a.mate)).slice(0, 12));
    tell(`Comparing with your picture${round ? ` (${round} changed)` : ''}`);
    let turned: { t: (typeof tries)[number]; views: PictureMatch[][]; score: number; value: number } | null = null;
    for (const t of big) t.quick = mean(judges.map((j) => j.glance(t.places))) - t.need;
    const level = big.length ? mean(judges.map((j) => j.glance(places))) : 0;
    for (const t of big.filter((x) => x.quick + x.need > level).sort((a, b) => b.quick - a.quick).filter((x) => fits(x.places, x.side)).slice(0, 3)) {
      const v = judges.map((j) => j.search(t.places)), score = best(v);
      if (score - now > t.need && (!turned || score - t.need > turned.score - turned.t.need)) turned = { t, views: v, score, value: 0 };
    }
    let pick: { t: (typeof tries)[number]; views: PictureMatch[][]; score: number; value: number } | null = null;
    if (turned) pick = turned;
    let looks = 0;
    for (const t of tries) {
      if (looks >= 8 || turned) break;
      if (!fits(t.places, t.side)) continue;
      looks++;
      const v = closer(t.places), score = best(v);
      // From where the picture seems taken for the new arrangement, does it still win?
      const said = heard(places, t.places, v), old = heard(places, t.places, views), value = Math.min(said.gain, old.gain) * Math.sqrt(said.spots);
      if (Math.min(said.gain, old.gain) < t.need || said.spots < SPOTS || score - now < (said.wide > 0.2 ? 0.015 : -0.004)) continue;
      if (!pick || value > pick.value) pick = { t, views: v, score, value };
    }
    if (!pick) break;
    places = pick.t.places;
    mates = [...mates.filter((m) => m !== pick!.t.cut), pick.t.mate];
    views = pick.views;
    now = pick.score;
    for (const i of pick.t.side) moved.add(i);
  }
  // Nothing recognizable, nothing learned.
  if (now < CLEAR) return { settled: [], places: start, mates: used, views: every(), moved: [], before, after: now };
  const settled = mates.filter((m) => !m.sure && !m.exact && all.filter((o) => o !== m && o.a === m.a && o.b === m.b && !rules.same?.(o, m)).every((o) => {
    const f = !branch(m.b, m.a).side.has(anchor) ? m.b : m.a, { side, next } = swap(f === m.b ? m.a : m.b, f, o);
    const said = heard(next, places, views);
    return !fits(next, side) || (said.gain > SPEAKS && said.spots >= SPOTS);
  }));
  return { settled, places, mates, views: every(), moved: [...moved], before, after: now };
}
