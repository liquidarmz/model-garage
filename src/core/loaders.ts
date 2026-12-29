import JSZip from 'jszip';
import { type TriMesh, weld, transformMesh } from './mesh';
import { expandPaint, parsePaintTree, mainState } from './paintTree';
import { invRigid, mulMat } from './mat';
import type { PlaceHints } from './puzzle';

export type ModelFormat = 'stl' | 'obj' | 'ply' | '3mf';

export function formatFromName(name: string): ModelFormat | null {
  const ext = name.toLowerCase().split('.').pop();
  if (ext === 'stl' || ext === 'obj' || ext === 'ply' || ext === '3mf') return ext;
  return null;
}

/** Load a model as its separate objects (3MF) so touching parts are not welded together. */
export async function loadModelParts(name: string, data: ArrayBuffer): Promise<TriMesh[]> {
  if (formatFromName(name) === '3mf') return parse3MFParts(data);
  return [await loadModel(name, data)];
}

export async function loadModel(name: string, data: ArrayBuffer): Promise<TriMesh> {
  const fmt = formatFromName(name);
  switch (fmt) {
    case 'stl': return parseSTL(data);
    case 'obj': return parseOBJ(new TextDecoder().decode(data));
    case 'ply': return parsePLY(data);
    case '3mf': return parse3MF(data);
    default: throw new Error(`Unsupported file type: ${name}. Use STL, OBJ, PLY or 3MF.`);
  }
}

// ---------- STL ----------

export function parseSTL(data: ArrayBuffer): TriMesh {
  const view = new DataView(data);
  if (data.byteLength >= 84) {
    const n = view.getUint32(80, true);
    if (84 + n * 50 === data.byteLength) return parseBinarySTL(view, n);
  }
  const text = new TextDecoder().decode(data);
  if (/^\s*solid/i.test(text) && /facet/i.test(text)) return parseAsciiSTL(text);
  // Some binary files start with "solid" in the header; try binary anyway.
  if (data.byteLength >= 84) return parseBinarySTL(view, Math.floor((data.byteLength - 84) / 50));
  throw new Error('Could not read STL file');
}

function parseBinarySTL(view: DataView, n: number): TriMesh {
  const pos = new Float32Array(n * 9);
  let o = 84;
  for (let i = 0; i < n; i++) {
    o += 12; // skip normal
    for (let k = 0; k < 9; k++) {
      pos[i * 9 + k] = view.getFloat32(o, true);
      o += 4;
    }
    o += 2;
  }
  return weld(pos);
}

function parseAsciiSTL(text: string): TriMesh {
  const re = /vertex\s+([-+\d.eE]+)\s+([-+\d.eE]+)\s+([-+\d.eE]+)/g;
  const pos: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) pos.push(+m[1], +m[2], +m[3]);
  return weld(pos);
}

// ---------- OBJ ----------

export function parseOBJ(text: string): TriMesh {
  const verts: number[] = [];
  const idx: number[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('v ')) {
      const [, x, y, z] = line.split(/\s+/);
      verts.push(+x, +y, +z);
    } else if (line.startsWith('f ')) {
      const parts = line.split(/\s+/).slice(1).map((s) => {
        const i = parseInt(s.split('/')[0], 10);
        return i < 0 ? verts.length / 3 + i : i - 1;
      });
      for (let k = 1; k + 1 < parts.length; k++) idx.push(parts[0], parts[k], parts[k + 1]);
    }
  }
  return weld(verts, idx);
}

// ---------- PLY ----------

export function parsePLY(data: ArrayBuffer): TriMesh {
  const bytes = new Uint8Array(data);
  const headerEnd = findHeaderEnd(bytes);
  const header = new TextDecoder().decode(bytes.subarray(0, headerEnd));
  const lines = header.split(/\r?\n/);
  const format = lines.find((l) => l.startsWith('format'))?.split(/\s+/)[1] ?? 'ascii';
  type Elem = { name: string; count: number; props: { name: string; type: string; list?: [string, string] }[] };
  const elems: Elem[] = [];
  for (const l of lines) {
    const t = l.trim().split(/\s+/);
    if (t[0] === 'element') elems.push({ name: t[1], count: +t[2], props: [] });
    else if (t[0] === 'property' && elems.length) {
      const e = elems[elems.length - 1];
      if (t[1] === 'list') e.props.push({ name: t[4], type: 'list', list: [t[2], t[3]] });
      else e.props.push({ name: t[2], type: t[1] });
    }
  }
  const verts: number[] = [];
  const idx: number[] = [];
  if (format === 'ascii') {
    const body = new TextDecoder().decode(bytes.subarray(headerEnd)).trim().split(/\s+/).map(Number);
    let o = 0;
    for (const e of elems) {
      for (let i = 0; i < e.count; i++) {
        const vals: Record<string, number | number[]> = {};
        for (const p of e.props) {
          if (p.list) {
            const n = body[o++];
            vals[p.name] = body.slice(o, o + n);
            o += n;
          } else vals[p.name] = body[o++];
        }
        collect(e.name, vals);
      }
    }
  } else {
    const le = format === 'binary_little_endian';
    const view = new DataView(data, headerEnd);
    let o = 0;
    const read = (type: string): number => {
      let v: number;
      switch (type) {
        case 'char': case 'int8': v = view.getInt8(o); o += 1; break;
        case 'uchar': case 'uint8': v = view.getUint8(o); o += 1; break;
        case 'short': case 'int16': v = view.getInt16(o, le); o += 2; break;
        case 'ushort': case 'uint16': v = view.getUint16(o, le); o += 2; break;
        case 'int': case 'int32': v = view.getInt32(o, le); o += 4; break;
        case 'uint': case 'uint32': v = view.getUint32(o, le); o += 4; break;
        case 'float': case 'float32': v = view.getFloat32(o, le); o += 4; break;
        case 'double': case 'float64': v = view.getFloat64(o, le); o += 8; break;
        default: throw new Error(`PLY type ${type} not supported`);
      }
      return v;
    };
    for (const e of elems) {
      for (let i = 0; i < e.count; i++) {
        const vals: Record<string, number | number[]> = {};
        for (const p of e.props) {
          if (p.list) {
            const n = read(p.list[0]);
            const arr: number[] = [];
            for (let k = 0; k < n; k++) arr.push(read(p.list[1]));
            vals[p.name] = arr;
          } else vals[p.name] = read(p.type);
        }
        collect(e.name, vals);
      }
    }
  }
  function collect(name: string, vals: Record<string, number | number[]>) {
    if (name === 'vertex') verts.push(vals.x as number, vals.y as number, vals.z as number);
    else if (name === 'face') {
      const f = (vals.vertex_indices ?? vals.vertex_index) as number[];
      for (let k = 1; k + 1 < f.length; k++) idx.push(f[0], f[k], f[k + 1]);
    }
  }
  return weld(verts, idx);
}

function findHeaderEnd(bytes: Uint8Array): number {
  const marker = 'end_header';
  for (let i = 0; i < Math.min(bytes.length, 65536); i++) {
    let ok = true;
    for (let k = 0; k < marker.length; k++) if (bytes[i + k] !== marker.charCodeAt(k)) { ok = false; break; }
    if (ok) {
      let j = i + marker.length;
      while (bytes[j] === 13 || bytes[j] === 10) { j++; if (bytes[j - 1] === 10) break; }
      return j;
    }
  }
  throw new Error('Invalid PLY header');
}

// ---------- 3MF ----------

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** 3MF transform "m00 m01 m02 m10 m11 m12 m20 m21 m22 m30 m31 m32" -> column-major 4x4. */
function parse3mfTransform(s: string | undefined): number[] {
  if (!s) return IDENTITY;
  const v = s.trim().split(/\s+/).map(Number);
  if (v.length !== 12) return IDENTITY;
  // 3MF uses row vectors: p' = p * M, so the 3x4 rows are basis vectors.
  return [v[0], v[1], v[2], 0, v[3], v[4], v[5], 0, v[6], v[7], v[8], 0, v[9], v[10], v[11], 1];
}

function mul(a: number[], b: number[]): number[] {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++)
    for (let r = 0; r < 4; r++)
      for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}

function attr(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return m?.[1];
}

interface Obj3mf {
  mesh?: TriMesh;
  components: { objectId: string; path?: string; transform: number[] }[];
}

/**
 * Reads every object in a 3MF, following components (Bambu/Orca store meshes
 * in separate model files) and build-item transforms, and returns one merged
 * mesh in plate coordinates.
 */
/**
 * Read three numeric attributes from every <tag .../> element. Uses a fast
 * regex for the usual attribute order and falls back to a general one.
 */
function readTriples(xml: string, tag: string, a: string, b: string, c: string): number[] {
  // Hand-rolled scan: much faster than regex on 100+ MB model files.
  const out: number[] = [];
  const open = `<${tag}`;
  const keys = [` ${a}="`, ` ${b}="`, ` ${c}="`];
  let i = xml.indexOf(open);
  while (i >= 0) {
    const close = xml.indexOf('>', i);
    if (close < 0) break;
    // "<triangles>" is the list, not a triangle. Counting it would shift every painted color by one.
    if (xml.charCodeAt(i + open.length) > 32) { i = xml.indexOf(open, close); continue; }
    for (const k of keys) {
      let at = xml.indexOf(k, i);
      if (at < 0 || at > close) {
        // Attribute separated by a tab/newline: fall back to the regex helper.
        const v = attr(xml.slice(i, close), k.trim().slice(0, -2));
        out.push(v === undefined ? NaN : +v);
        continue;
      }
      at += k.length;
      out.push(+xml.slice(at, xml.indexOf('"', at)));
    }
    i = xml.indexOf(open, close);
  }
  return out;
}

function unescapeXml(s: string): string {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

/** Slicer paint per triangle (-1 = unpainted), with split-up triangles listed by their code; undefined when nothing is painted. */
function readPaint(xml: string, count: number): { slots: Int16Array; split: Map<number, string> } | undefined {
  if (!xml.includes(' paint_color="') && !xml.includes('mmu_segmentation="')) return undefined;
  const slots = new Int16Array(count).fill(-1);
  const split = new Map<number, string>();
  const known = new Map<string, number>();
  let i = xml.indexOf('<triangle '), t = 0;
  while (i >= 0 && t < count) {
    const close = xml.indexOf('>', i);
    if (close < 0) break;
    const tag = xml.slice(i, close);
    const code = attr(tag, 'paint_color') ?? attr(tag, 'slic3rpe:mmu_segmentation');
    if (code) {
      let slot = known.get(code);
      if (slot === undefined) known.set(code, (slot = mainState(parsePaintTree(code)) - 1));
      slots[t] = slot;
      if (parseInt(code[code.length - 1], 16) & 3) split.set(t, code);
    }
    t++;
    i = xml.indexOf('<triangle ', close);
  }
  return { slots, split };
}

/** Finest painted detail worth keeping, mm (a 0.4 mm nozzle can't print less), and how many triangles it may add. */
const PAINT_DETAIL = 0.35;
const PAINT_BUDGET = 1_200_000;

/** Turn brush-split triangles into real ones, coarser if a file has an extreme amount of them. */
function detailPaint(o: Obj3mf & { paint?: Int16Array }, split: Map<number, string>) {
  if (!split.size || !o.mesh || !o.paint) return;
  for (let edge = PAINT_DETAIL; edge < 3; edge *= 1.7) {
    const r = expandPaint(o.mesh, split, o.paint, edge);
    if (r.slots.length - o.paint.length > PAINT_BUDGET) continue;
    o.mesh = { positions: r.positions, indices: r.indices };
    o.paint = r.slots;
    return;
  }
}

export async function parse3MF(data: ArrayBuffer): Promise<TriMesh> {
  return mergeMeshes(await parse3MFParts(data));
}

/** One printable object in a file (a 3MF build item), made of solid and cut-away parts. */
export interface ModelItem {
  name: string;
  parts: TriMesh[];
  /** Parts the slicer subtracts (negative volumes); modifiers are ignored. */
  negatives: TriMesh[];
  /** Volumes that tell the slicer where supports may or must go. */
  guides?: SupportGuide[];
  /** Clues about where this item belongs in the finished model. */
  hints?: PlaceHints;
  /** Name of each entry in `parts`, when the file gives one. */
  partNames?: string[];
  /** Filament colors stored with the file. */
  palette?: string[];
  /** Plate the item sits on in a slicer project (0-based). */
  plate?: number;
  /** Slicer settings stored with the project. */
  settings?: FileSettings;
  /** Filament changes the file makes at set heights on this item's plate, lowest first. `slot` is the filament it starts with. */
  bands?: { z: number; slot: number }[];
}

export interface SupportGuide { role: 'support_blocker' | 'support_enforcer'; mesh: TriMesh }

/** Print settings worth carrying over from the project a model came in. */
export interface FileSettings {
  printer?: string;
  layerHeight?: number;
  /** Height of the first layer; it sets where every later layer, and so every color change by height, lands. */
  firstLayer?: number;
  /** Solid layers at the top and bottom. */
  top?: number;
  bottom?: number;
  walls?: number;
  infill?: number;
}

export async function parse3MFParts(data: ArrayBuffer): Promise<TriMesh[]> {
  return (await parse3MFItems(data)).flatMap((i) => i.parts);
}

/**
 * Read a 3MF as its build items. Model files are parsed one at a time so
 * very large projects (hundreds of MB of XML) don't sit in memory at once.
 */
export async function parse3MFItems(data: ArrayBuffer): Promise<ModelItem[]> {
  const zip = await JSZip.loadAsync(data);
  const modelFiles = Object.keys(zip.files).filter((f) => f.toLowerCase().endsWith('.model'));
  if (!modelFiles.length) throw new Error('No 3D model found in this 3MF');
  const objects = new Map<string, Obj3mf & { other: boolean; name?: string; paint?: Int16Array }>(); // key: path#id
  const rootFile = modelFiles.find((f) => /(^|\/)3D\/3dmodel\.model$/i.test(f)) ?? modelFiles[0];
  let rootXml = '';
  for (const f of modelFiles) {
    const path = '/' + f.replace(/^\//, '');
    const xml = await zip.files[f].async('string');
    if (f === rootFile) rootXml = xml;
    const objRe = /<object\b([^>]*)>([\s\S]*?)<\/object>/g;
    let om: RegExpExecArray | null;
    while ((om = objRe.exec(xml))) {
      const id = attr(om[1], 'id')!;
      const body = om[2];
      const o: Obj3mf & { other: boolean; name?: string; paint?: Int16Array } = { components: [], other: attr(om[1], 'type') === 'other', name: attr(om[1], 'name') };
      const meshM = /<mesh>([\s\S]*?)<\/mesh>/.exec(body);
      if (meshM) {
        o.mesh = { positions: new Float32Array(readTriples(meshM[1], 'vertex', 'x', 'y', 'z')), indices: new Uint32Array(readTriples(meshM[1], 'triangle', 'v1', 'v2', 'v3')) };
        const paint = readPaint(meshM[1], o.mesh.indices.length / 3);
        if (paint) { o.paint = paint.slots; detailPaint(o, paint.split); }
      }
      const cRe = /<component\b([^>]*)\/>/g;
      let cm: RegExpExecArray | null;
      while ((cm = cRe.exec(body))) {
        o.components.push({
          objectId: attr(cm[1], 'objectid')!,
          path: attr(cm[1], 'p:path'),
          transform: parse3mfTransform(attr(cm[1], 'transform')),
        });
      }
      objects.set(`${path}#${id}`, o);
    }
  }
  // Bambu/Orca keep object names and part roles in model_settings.config.
  const names = new Map<string, string>();
  const negativeParts = new Set<string>();
  const guideParts = new Map<string, SupportGuide['role']>();
  const partNames = new Map<string, string>();
  const extruders = new Map<string, number>(); // object or part id -> 0-based filament slot
  const settings = Object.keys(zip.files).find((f) => /model_settings\.config$/i.test(f));
  if (settings) {
    const cfg = await zip.files[settings].async('string');
    const objRe = /<object id="(\d+)">([\s\S]*?)<\/object>/g;
    let m: RegExpExecArray | null;
    while ((m = objRe.exec(cfg))) {
      const name = /<metadata key="name" value="([^"]*)"\/>/.exec(m[2].split('<part')[0]);
      if (name) names.set(m[1], unescapeXml(name[1]));
      const extruder = (xml: string) => { const e = /<metadata key="extruder" value="(\d+)"\/>/.exec(xml); return e && +e[1] > 0 ? +e[1] - 1 : undefined; };
      const own = extruder(m[2].split('<part')[0]);
      if (own !== undefined) extruders.set(m[1], own);
      const partBlock = /<part id="(\d+)"[^>]*>([\s\S]*?)<\/part>/g;
      let pb: RegExpExecArray | null;
      while ((pb = partBlock.exec(m[2]))) {
        const pn = /<metadata key="name" value="([^"]*)"\/>/.exec(pb[2]);
        if (pn) partNames.set(pb[1], unescapeXml(pn[1]));
        const pe = extruder(pb[2]);
        if (pe !== undefined) extruders.set(pb[1], pe);
      }
      const partRe = /<part id="(\d+)" subtype="(\w+)"/g;
      let pm: RegExpExecArray | null;
      while ((pm = partRe.exec(m[2]))) {
        if (pm[2] === 'negative_part') negativeParts.add(pm[1]);
        else if (pm[2] === 'support_blocker' || pm[2] === 'support_enforcer') guideParts.set(pm[1], pm[2]);
      }
    }
  }
  // Which plate each object sits on (an object used twice keeps one entry per copy).
  const plates = new Map<string, number>();
  if (settings) {
    const cfg = await zip.files[settings].async('string');
    let n = 0;
    for (const p of cfg.matchAll(/<plate>([\s\S]*?)<\/plate>/g)) {
      for (const inst of p[1].matchAll(/<model_instance>([\s\S]*?)<\/model_instance>/g)) {
        const id = /key="object_id" value="(\d+)"/.exec(inst[1]), copy = /key="instance_id" value="(\d+)"/.exec(inst[1]);
        if (id) plates.set(`${id[1]}:${copy?.[1] ?? 0}`, n);
      }
      n++;
    }
  }
  const changes = new Map<number, { z: number; slot: number }[]>();
  const custom = Object.keys(zip.files).find((f) => /custom_gcode_per_layer\.xml$/i.test(f));
  if (custom) for (const p of (await zip.files[custom].async('string')).matchAll(/<plate>([\s\S]*?)<\/plate>/g)) {
    const id = /<plate_info id="(\d+)"/.exec(p[1]);
    const list = [...p[1].matchAll(/<layer\b([^>]*)\/>/g)].filter((l) => attr(l[1], 'gcode') === 'tool_change')
      .map((l) => ({ z: Number(attr(l[1], 'top_z')), slot: Number(attr(l[1], 'extruder')) - 1 })).filter((l) => l.z > 0 && l.slot >= 0);
    if (id && list.length) changes.set(+id[1] - 1, list.sort((a, b) => a.z - b.z));
  }
  // The assembly view keeps how the pieces of a split model belong together.
  const assembled = new Map<string, number[]>();
  if (settings) for (const m of (await zip.files[settings].async('string')).matchAll(/<assemble_item\b([^>]*)\/>/g)) {
    assembled.set(`${attr(m[1], 'object_id')}:${attr(m[1], 'instance_id') ?? 0}`, parse3mfTransform(attr(m[1], 'transform')));
  }
  let palette: string[] | undefined;
  let fileSettings: FileSettings | undefined;
  const project = Object.keys(zip.files).find((f) => /project_settings\.config$/i.test(f));
  if (project) {
    const text = await zip.files[project].async('string');
    fileSettings = readSettings(text);
    const list = /"filament_colou?r"\s*:\s*\[([^\]]*)\]/.exec(text);
    const found = list?.[1].match(/#[0-9a-f]{6}/gi);
    if (found?.length) palette = found.map((c) => c.toUpperCase());
  }
  // Colors only matter when the file uses more than one filament or is painted.
  const colorful = new Set(extruders.values()).size > 1 || [...objects.values()].some((o) => o.paint);
  const rootPath = '/' + rootFile.replace(/^\//, '');
  const items: ModelItem[] = [];
  const emit = (item: ModelItem, path: string, id: string, mat: number[], depth: number, slot: number) => {
    const o = objects.get(`${path}#${id}`);
    if (!o || depth > 16) return;
    if (o.mesh && o.mesh.indices.length) {
      const m = transformMesh(o.mesh, mat);
      if (colorful) m.colors = o.paint ? Uint8Array.from(o.paint, (c) => (c < 0 ? slot : c)) : new Uint8Array(m.indices.length / 3).fill(slot);
      if (!o.other) { item.parts.push(m); item.partNames!.push(partNames.get(id) ?? o.name ?? item.name); }
      // Without a settings file the role is unknown, and a cut-out is the likeliest. Support guides and modifiers are never part of the shape.
      else if (negativeParts.has(id) || !settings) item.negatives.push(m);
      else if (guideParts.has(id)) (item.guides ??= []).push({ role: guideParts.get(id)!, mesh: m });
    }
    for (const c of o.components) emit(item, c.path ?? path, c.objectId, mul(mat, c.transform), depth + 1, extruders.get(c.objectId) ?? slot);
  };
  const buildRe = /<item\b([^>]*)\/>/g;
  let bm: RegExpExecArray | null;
  const copies = new Map<string, number>();
  while ((bm = buildRe.exec(rootXml))) {
    const id = attr(bm[1], 'objectid')!;
    const copy = copies.get(id) ?? 0;
    copies.set(id, copy + 1);
    if (attr(bm[1], 'printable') === '0') continue;
    const path = attr(bm[1], 'p:path') ?? rootPath;
    const item: ModelItem = { name: names.get(id) ?? objects.get(`${path}#${id}`)?.name ?? `Object ${items.length + 1}`, parts: [], negatives: [], partNames: [], palette, plate: plates.get(`${id}:${copy}`), settings: fileSettings };
    emit(item, path, id, parse3mfTransform(attr(bm[1], 'transform')), 0, extruders.get(id) ?? 0);
    if (item.plate !== undefined && changes.has(item.plate)) item.bands = [{ z: 0, slot: extruders.get(id) ?? 0 }, ...changes.get(item.plate)!];
    item.hints = placeHints(parse3mfTransform(attr(bm[1], 'transform')), assembled.get(`${id}:${copy}`));
    if (item.parts.length) items.push(item);
  }
  if (!items.length) {
    const item: ModelItem = { name: 'Model', parts: [], negatives: [], partNames: [], palette };
    for (const key of objects.keys()) { const [p, id] = key.split('#'); emit(item, p, id, IDENTITY, 0, 0); }
    if (item.parts.length) items.push(item);
  }
  if (!items.length) throw new Error('This 3MF has no mesh data');
  dropUnusedFilaments(items);
  return items;
}

/** Undo the plate layout: back to design coordinates, and on to the assembly view if the file has one. */
function placeHints(onPlate: number[], assembly?: number[]): PlaceHints | undefined {
  const plate = rigid(onPlate), home = rigid(assembly);
  if (!plate) return undefined;
  const design = invRigid(plate);
  // An assembly view nobody arranged just repeats the plate.
  const turned = home && [0, 1, 2, 4, 5, 6, 8, 9, 10].some((i) => Math.abs(home[i] - plate[i]) > 0.02);
  return { design, assembly: turned ? mulMat(home, design) : undefined };
}

/** The turn and move in a transform, without its scale; undefined when it mirrors or squashes. */
function rigid(m?: number[]): number[] | undefined {
  if (!m) return undefined;
  const len = [0, 4, 8].map((c) => Math.hypot(m[c], m[c + 1], m[c + 2]));
  if (Math.min(...len) < 1e-6 || Math.max(...len) / Math.min(...len) > 1.02) return undefined;
  const r = m.map((v, i) => (i < 12 && i % 4 < 3 ? v / len[i >> 2] : v));
  const det = r[0] * (r[5] * r[10] - r[6] * r[9]) - r[4] * (r[1] * r[10] - r[2] * r[9]) + r[8] * (r[1] * r[6] - r[2] * r[5]);
  return det > 0.98 ? r : undefined;
}

function readSettings(json: string): FileSettings {
  const value = (key: string) => new RegExp(`"${key}"\\s*:\\s*"([^"]*)"`).exec(json)?.[1];
  const num = (key: string) => { const v = parseFloat(value(key) ?? ''); return Number.isFinite(v) ? v : undefined; };
  return { printer: value('printer_model'), layerHeight: num('layer_height'), firstLayer: num('initial_layer_print_height'), top: num('top_shell_layers'), bottom: num('bottom_shell_layers'), walls: num('wall_loops'), infill: num('sparse_infill_density') };
}

/** Projects often list filaments no part uses; renumber so only the used ones take up slots. */
function dropUnusedFilaments(items: ModelItem[]) {
  const meshes = items.flatMap((i) => i.parts).filter((m) => m.colors);
  const used = new Set<number>();
  for (const m of meshes) for (const c of m.colors!) used.add(c);
  for (const i of items) for (const b of i.bands ?? []) used.add(b.slot);
  if (!used.size) return;
  const order = [...used].sort((a, b) => a - b);
  const slot = new Uint8Array(256);
  order.forEach((c, i) => { slot[c] = i; });
  for (const m of meshes) m.colors = m.colors!.map((c) => slot[c]);
  for (const i of items) if (i.bands) i.bands = i.bands.map((b) => ({ z: b.z, slot: slot[b.slot] }));
  for (const i of items) if (i.palette) i.palette = order.map((c) => i.palette![c] ?? '#CCCCCC');
}

/** Load a model file as its printable items (one item for STL/OBJ/PLY). */
export async function loadModelItems(name: string, data: ArrayBuffer): Promise<ModelItem[]> {
  if (formatFromName(name) === '3mf') return parse3MFItems(data);
  return [{ name: name.replace(/\.[^.]+$/, ''), parts: [await loadModel(name, data)], negatives: [] }];
}

export function mergeMeshes(parts: TriMesh[]): TriMesh {
  let nv = 0, ni = 0;
  for (const p of parts) { nv += p.positions.length; ni += p.indices.length; }
  const pos = new Float32Array(nv);
  const idx = new Uint32Array(ni);
  let vo = 0, io = 0;
  for (const p of parts) {
    pos.set(p.positions, vo);
    const base = vo / 3;
    for (let i = 0; i < p.indices.length; i++) idx[io + i] = p.indices[i] + base;
    vo += p.positions.length;
    io += p.indices.length;
  }
  return weld(pos, idx, 1e-5);
}

/** A picture that came inside a file. */
export interface PackedPicture { name: string; type: string; bytes: Uint8Array }

/** Pictures the maker packed into a Bambu project, usually photos of the finished model. */
export async function packedPictures(data: ArrayBuffer, most = 8): Promise<PackedPicture[]> {
  if (new DataView(data).getUint16(0) !== 0x504b) return [];
  const zip = await JSZip.loadAsync(data), out: PackedPicture[] = [];
  const found = Object.keys(zip.files).filter((f) => /^Auxiliaries\/(Model|Profile) Pictures\/[^/]+\.(webp|png|jpe?g)$/i.test(f) && !/\/\._/.test(f));
  // Pictures of the model first; the ones of a print profile often show plates.
  found.sort((a, b) => +/Profile/.test(a) - +/Profile/.test(b));
  for (const f of found) {
    if (out.length >= most) break;
    const bytes = await zip.files[f].async('uint8array');
    if (bytes.length > 12e6 || out.some((o) => o.bytes.length === bytes.length)) continue;
    out.push({ name: f.split('/').pop()!, type: /png$/i.test(f) ? 'image/png' : /webp$/i.test(f) ? 'image/webp' : 'image/jpeg', bytes });
  }
  return out;
}
