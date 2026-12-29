import type { RGBImage } from '../core/imagePaint';
import type { Crop } from '../core/picture';
import type { PictureReport } from '../core/rejoin';

/** A picture of the finished model to check the assembly against. */
export interface Photo {
  id: number;
  name: string;
  url: string;
  blob: Blob;
  image: RGBImage;
  /** Where the model is, when drawn by hand. */
  crop?: Crop;
  report?: PictureReport;
}

export const isPicture = (f: { name?: string; type: string }) => /^image\//.test(f.type) || /\.(png|jpe?g|webp|gif|avif|heic)$/i.test(f.name ?? '');
/** More pictures than this take longer without telling much more. */
export const MOST = 6;

let next = 1;

/** Read a picture small enough to compare with. */
export async function readPhoto(blob: Blob, name: string): Promise<Photo> {
  let bitmap;
  try { bitmap = await createImageBitmap(blob); } catch { throw new Error(`${name} could not be read as a picture. Try a JPG, PNG or WebP.`); }
  const k = Math.min(1, 640 / Math.max(bitmap.width, bitmap.height)), w = Math.max(1, Math.round(bitmap.width * k)), h = Math.max(1, Math.round(bitmap.height * k));
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  return { id: next++, name, blob, url: URL.createObjectURL(blob), image: { width: w, height: h, data: ctx.getImageData(0, 0, w, h).data } };
}
