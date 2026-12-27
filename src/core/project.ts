import JSZip from 'jszip';
import type { TriMesh } from './mesh';
import type { CutSpec } from './pipeline';
import type { ConnectorSettings } from './connectors';
import type { PaintSource } from './paintTransfer';

const VERSION = 1;

export interface ProjectInfo {
  fileName: string;
  repairs: string[];
  printer: string;
  cuts: CutSpec[];
  connector: ConnectorSettings;
  connectorsApplied: boolean;
  palette: string[];
  slotCount: number;
}

const bytesOf = (a: Float32Array | Uint32Array) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);

/** A project is a zip: project.json, the whole model, and each part's painted surface. */
export async function packProject(whole: TriMesh, info: ProjectInfo, paint: PaintSource[]): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file('project.json', JSON.stringify({ version: VERSION, paint: paint.length, ...info }));
  const put = (name: string, m: TriMesh) => { zip.file(`${name}.xyz`, bytesOf(m.positions)); zip.file(`${name}.tri`, bytesOf(m.indices)); };
  put('model', whole);
  paint.forEach((p, i) => { put(`paint${i}`, p.mesh); zip.file(`paint${i}.slot`, p.colors); });
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 3 } });
}

/** The opened zip when this file is a saved project (also when a browser wrapped it in another zip). */
export async function isProject(data: ArrayBuffer): Promise<JSZip | null> {
  const head = new Uint8Array(data, 0, Math.min(2, data.byteLength));
  if (head[0] !== 0x50 || head[1] !== 0x4b) return null;
  const zip = await JSZip.loadAsync(data);
  if (zip.file('project.json') && zip.file('model.xyz')) return zip;
  const inner = Object.keys(zip.files).filter((f) => f.endsWith('.garage'));
  return inner.length === 1 ? isProject(await zip.files[inner[0]].async('arraybuffer')) : null;
}

export async function unpackProject(zip: JSZip): Promise<{ whole: TriMesh; info: ProjectInfo; paint: PaintSource[] }> {
  const info = JSON.parse(await zip.file('project.json')!.async('string')) as ProjectInfo & { version: number; paint: number };
  if (info.version > VERSION) throw new Error('This project was saved by a newer Model Garage. Reload the page to update.');
  const raw = async (name: string) => {
    const f = zip.file(name);
    if (!f) throw new Error('This project file is incomplete.');
    return f.async('arraybuffer');
  };
  const get = async (name: string): Promise<TriMesh> => ({ positions: new Float32Array(await raw(`${name}.xyz`)), indices: new Uint32Array(await raw(`${name}.tri`)) });
  const paint: PaintSource[] = [];
  for (let i = 0; i < info.paint; i++) paint.push({ mesh: await get(`paint${i}`), colors: new Uint8Array(await raw(`paint${i}.slot`)) });
  return { whole: await get('model'), info, paint };
}
