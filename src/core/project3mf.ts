import JSZip from 'jszip';
import type { TriMesh } from './mesh';
import { export3mf, paintCode } from './export3mf';
import { type PrinterProfile, plateOrigin } from './printers';
import { flushVolume } from './flush';
import type { FileSettings, SupportGuide } from './loaders';

export interface ProjectObject {
  name: string;
  /** Turned the way it should print. Colors are filament slots per triangle. */
  mesh: TriMesh;
  /** Support blockers and enforcers, placed around the mesh. */
  guides?: SupportGuide[];
  /** Filament for the whole object when the mesh has no colors. */
  slot?: number;
  plate: number;
  /** Center of its footprint on the plate, mm from the plate corner. */
  x: number;
  y: number;
}

export interface LayerChange { z: number; slot: number }

export interface ProjectOptions {
  printer: PrinterProfile;
  palette: string[];
  /** Turn on supports, per plate object need. */
  supports: boolean;
  /** Settings kept from the file the model came in. */
  keep?: FileSettings;
  /** Where the prime tower stands on each plate. */
  towers?: ([number, number] | null)[];
  plateNames?: string[];
  /** Filament changes at set heights, per plate. */
  layerChanges?: (LayerChange[] | undefined)[];
  title?: string;
}

interface Template {
  /** Slicer the settings came from, written as the project's application so it opens as a full project. */
  app: string;
  /** Entries per filament for settings that vary by nozzle type. */
  variants: number;
  same: Record<string, string | string[]>;
  each: Record<string, string[]>;
}

const TEMPLATES: Record<string, () => Promise<{ default: unknown }>> = {
  'bambu-p2s': () => import('./templates/bambu-p2s.json'),
  'bambu-x2d': () => import('./templates/bambu-x2d.json'),
  'bambu-h2c': () => import('./templates/bambu-h2c.json'),
  'bambu-h3c': () => import('./templates/bambu-h3c.json'),
  'snapmaker-u1': () => import('./templates/snapmaker-u1.json'),
};

const hex = (c: string) => c.slice(0, 7).toUpperCase();
const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const num = (v: number) => String(Math.round(v * 1e4) / 1e4);
const many = (list: string[], n: number) => Array.from({ length: n }, () => list).flat();

/** The full settings file a slicer writes into its own projects. */
export function projectSettings(t: Template, o: ProjectOptions, plates: number): Record<string, unknown> {
  const n = Math.max(1, o.palette.length);
  const s: Record<string, unknown> = { ...t.same };
  for (const [k, v] of Object.entries(t.each)) s[k] = many(v, n);
  const extruders = (t.same.nozzle_diameter as string[]).length;
  // Toolchangers list one nozzle per tool, but keep a single table of flush volumes.
  const tables = o.printer.slicer === 'Bambu Studio' ? extruders : 1;
  const purge = parseFloat(([] as string[]).concat(t.same.nozzle_volume ?? '107')[0]);
  const table = o.palette.flatMap((a, i) => o.palette.map((b, j) => (i === j ? '0' : String(Math.round(flushVolume(a, b, purge))))));
  s.filament_colour = o.palette.map(hex);
  s.filament_multi_colour = o.palette.map(hex);
  s.filament_colour_type = o.palette.map(() => '1');
  s.filament_self_index = o.palette.flatMap((_, i) => many([String(i + 1)], t.variants));
  s.flush_volumes_matrix = many(table, tables);
  // Two-nozzle printers want one multiplier per nozzle; the slicer reads the table size from it.
  for (const k of ['flush_multiplier', 'flush_multiplier_fast']) if (Array.isArray(s[k])) s[k] = many([(s[k] as string[])[0]], tables);
  s.flush_volumes_vector = many(['140'], n * 2);
  s.filament_map = o.palette.map(() => '1');
  s.inherits_group = many([''], n + 2);
  const changed: string[] = [];
  const set = (key: string, value: string | undefined) => { if (value !== undefined && s[key] !== value) { s[key] = value; changed.push(key); } };
  if (o.supports) { set('enable_support', '1'); set('support_type', 'tree(auto)'); }
  // The slicer's own profile is tuned for its layer height, so only carry over heights a 0.4 mm nozzle can print.
  const keep = o.keep ?? {};
  if (keep.layerHeight && keep.layerHeight >= 0.08 && keep.layerHeight <= 0.28) set('layer_height', num(keep.layerHeight));
  // Colors that change by height only stay right when the layers fall exactly where the file had them.
  if (o.layerChanges?.some((l) => l?.length)) {
    if (keep.firstLayer && keep.firstLayer >= 0.08 && keep.firstLayer <= 0.32) set('initial_layer_print_height', num(keep.firstLayer));
    if (keep.top !== undefined) set('top_shell_layers', String(Math.round(keep.top)));
    if (keep.bottom !== undefined) set('bottom_shell_layers', String(Math.round(keep.bottom)));
  }
  if (keep.walls) set('wall_loops', String(Math.round(keep.walls)));
  if (keep.infill !== undefined) set('sparse_infill_density', `${num(keep.infill)}%`);
  // Slicers refuse grid and most other patterns at 100% infill.
  if ((keep.infill ?? 0) >= 100) set('sparse_infill_pattern', o.printer.slicer === 'Bambu Studio' ? 'zig-zag' : 'rectilinear');
  s.different_settings_to_system = [changed.sort().join(';'), ...many([''], n + 1)];
  const at = Array.from({ length: plates }, (_, i) => o.towers?.[i] ?? [15 + (o.printer.reach?.both[0] ?? 0), o.printer.volume[1] - 45]);
  s.wipe_tower_x = at.map((p) => num(p[0]));
  s.wipe_tower_y = at.map((p) => num(p[1]));
  return s;
}

function objectModel(meshes: { mesh: TriMesh; id: number; role?: string }[], base: number, center: [number, number, number]): string {
  const out: string[] = ['<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:BambuStudio="http://schemas.bambulab.com/package/2021" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" requiredextensions="p">\n <metadata name="BambuStudio:3mfVersion">1</metadata>\n <resources>\n'];
  // Joining in blocks keeps million-triangle files from making a million tiny strings at once.
  let block: string[] = [];
  const flush = () => { out.push(block.join('')); block = []; };
  for (const { mesh, id, role } of meshes) {
    const p = mesh.positions, idx = mesh.indices, c = mesh.colors;
    block.push(`  <object id="${id}" type="${role ? 'other' : 'model'}">\n   <mesh>\n    <vertices>\n`);
    for (let v = 0; v < p.length; v += 3) {
      block.push(`     <vertex x="${num(p[v] - center[0])}" y="${num(p[v + 1] - center[1])}" z="${num(p[v + 2] - center[2])}"/>\n`);
      if (block.length > 20000) flush();
    }
    block.push('    </vertices>\n    <triangles>\n');
    for (let t = 0; t < idx.length; t += 3) {
      const slot = c ? c[t / 3] : base;
      block.push(`     <triangle v1="${idx[t]}" v2="${idx[t + 1]}" v3="${idx[t + 2]}"${slot === base ? '' : ` paint_color="${paintCode(slot)}"`}/>\n`);
      if (block.length > 20000) flush();
    }
    block.push('    </triangles>\n   </mesh>\n  </object>\n');
  }
  block.push(' </resources>\n <build/>\n</model>\n');
  flush();
  return out.join('');
}

function mainSlot(o: ProjectObject): number {
  if (!o.mesh.colors) return o.slot ?? 0;
  const n = new Uint32Array(256);
  for (const c of o.mesh.colors) n[c]++;
  return n.indexOf(Math.max(...n));
}

const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const MODEL_REL = 'http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel';

/**
 * Write a slicer project: every plate, the printer, filament colors, supports
 * and prime tower are already set, so it opens ready to slice.
 */
export async function writeProject(objects: ProjectObject[], o: ProjectOptions): Promise<Uint8Array> {
  const load = TEMPLATES[o.printer.id];
  if (!load) return export3mf(objects.map((x) => ({ name: x.name, mesh: x.mesh, colors: x.mesh.colors, slot: x.slot })), o.palette);
  const t = (await load()).default as Template;
  const plates = Math.max(1, ...objects.map((x) => x.plate + 1));
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>\n <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>\n <Default Extension="png" ContentType="image/png"/>\n</Types>');
  zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="${REL}">\n <Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="${MODEL_REL}"/>\n</Relationships>`);
  const resources: string[] = [], items: string[] = [], rels: string[] = [], config: string[] = [];
  let spare = objects.length * 2;
  const onPlate: string[][] = Array.from({ length: plates }, () => []);
  // Mesh ids must differ across the files too: Bambu Studio otherwise gives every object the first one's shape.
  objects.forEach((x, i) => {
    const id = (i + 1) * 2, part = i + 1, own = id - 1, base = mainSlot(x), file = `/3D/Objects/object_${part}.model`;
    const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    const p = x.mesh.positions;
    for (let v = 0; v < p.length; v++) { const k = v % 3; if (p[v] < b[k]) b[k] = p[v]; if (p[v] > b[k + 3]) b[k + 3] = p[v]; }
    const center: [number, number, number] = [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2];
    const guides = (x.guides ?? []).map((g) => ({ ...g, id: ++spare }));
    zip.file(file.slice(1), objectModel([{ mesh: x.mesh, id: own }, ...guides], base, center));
    rels.push(` <Relationship Target="${file}" Id="rel-${part}" Type="${MODEL_REL}"/>`);
    const component = (n: number) => `    <component p:path="${file}" objectid="${n}" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>\n`;
    resources.push(`  <object id="${id}" type="model">\n   <components>\n${[own, ...guides.map((g) => g.id)].map(component).join('')}   </components>\n  </object>`);
    const [ox, oy] = plateOrigin(x.plate, plates, o.printer);
    items.push(`  <item objectid="${id}" transform="1 0 0 0 1 0 0 0 1 ${num(ox + x.x)} ${num(oy + x.y)} ${num(center[2] - b[2])}" printable="1"/>`);
    const faces = x.mesh.indices.length / 3;
    const partConfig = (n: number, role: string, name: string, count: number) => `    <part id="${n}" subtype="${role}">\n      <metadata key="name" value="${xml(name)}"/>\n      <metadata key="matrix" value="1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1"/>\n      <mesh_stat face_count="${count}" edges_fixed="0" degenerate_facets="0" facets_removed="0" facets_reversed="0" backwards_edges="0"/>\n    </part>\n`;
    config.push(`  <object id="${id}">\n    <metadata key="name" value="${xml(x.name)}"/>\n    <metadata key="extruder" value="${base + 1}"/>\n    <metadata face_count="${faces}"/>\n${partConfig(own, 'normal_part', x.name, faces)}${guides.map((g) => partConfig(g.id, g.role, g.role.replace('_', ' '), g.mesh.indices.length / 3)).join('')}  </object>`);
    onPlate[x.plate].push(`    <model_instance>\n      <metadata key="object_id" value="${id}"/>\n      <metadata key="instance_id" value="0"/>\n      <metadata key="identify_id" value="${100 + i}"/>\n    </model_instance>`);
  });
  zip.file('3D/3dmodel.model', `<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:BambuStudio="http://schemas.bambulab.com/package/2021" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" requiredextensions="p">\n <metadata name="Application">${t.app}</metadata>\n <metadata name="BambuStudio:3mfVersion">1</metadata>\n <metadata name="Title">${xml(o.title ?? 'Model Garage plan')}</metadata>\n <metadata name="Description">Planned with Model Garage</metadata>\n <resources>\n${resources.join('\n')}\n </resources>\n <build>\n${items.join('\n')}\n </build>\n</model>\n`);
  zip.file('3D/_rels/3dmodel.model.rels', `<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="${REL}">\n${rels.join('\n')}\n</Relationships>`);
  const maps = o.palette.map(() => '1').join(' ');
  zip.file('Metadata/model_settings.config', `<?xml version="1.0" encoding="UTF-8"?>\n<config>\n${config.join('\n')}\n${onPlate.map((list, i) => `  <plate>\n    <metadata key="plater_id" value="${i + 1}"/>\n    <metadata key="plater_name" value="${xml(o.plateNames?.[i] ?? '')}"/>\n    <metadata key="locked" value="false"/>\n    <metadata key="filament_map_mode" value="Auto For Flush"/>\n    <metadata key="filament_maps" value="${maps}"/>\n${list.join('\n')}\n  </plate>`).join('\n')}\n  <assemble>\n  </assemble>\n</config>\n`);
  zip.file('Metadata/project_settings.config', JSON.stringify(projectSettings(t, o, plates), null, 1));
  if (o.layerChanges?.some((l) => l?.length)) {
    zip.file('Metadata/custom_gcode_per_layer.xml', `<?xml version="1.0" encoding="utf-8"?>\n<custom_gcodes_per_layer>\n${o.layerChanges.map((l, i) => (l?.length ? `<plate>\n<plate_info id="${i + 1}"/>\n${l.map((c) => `<layer top_z="${c.z}" type="2" extruder="${c.slot + 1}" color="${hex(o.palette[c.slot] ?? '#FFFFFF')}" extra="" gcode="tool_change"/>`).join('\n')}\n<mode value="MultiAsSingle"/>\n</plate>` : '')).filter(Boolean).join('\n')}\n</custom_gcodes_per_layer>\n`);
  }
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 3 } });
}
