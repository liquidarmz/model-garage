import { useRef, useState } from 'react';
import type { Crop } from '../core/picture';
import { MOST, type Photo } from './photos';
import { usePlans } from './planStore';

/** Add pictures of the finished model, and see what they changed. */
export function PictureCard() {
  const { photos, packed, shownPhoto, busy, showPhoto, removePhoto, takePacked, undoLook, puzzle } = usePlans();
  const shown = photos.find((p) => p.id === shownPhoto);
  return (
    <div className="card pictures">
      <div className="card-title">Picture of the finished model</div>
      {!photos.length && <p className="muted small">Add a photo or screenshot of how it should look. The pieces are checked against it. One is enough.</p>}
      {photos.length > 0 && (
        <ul className="thumbs">
          {photos.map((p) => (
            <li key={p.id}>
              <button className={p.id === shownPhoto ? 'thumb on' : 'thumb'} aria-pressed={p.id === shownPhoto} title={p.name} onClick={() => showPhoto(p.id)}><img src={p.url} alt={p.name} /></button>
              <button className="thumb-x" disabled={!!busy} aria-label={`Remove ${p.name}`} title="Remove" onClick={() => void removePhoto(p.id)}>×</button>
            </li>
          ))}
        </ul>
      )}
      {shown?.report && !busy && <Verdict photo={shown} />}
      {puzzle?.guided && !busy && <button className="linkish" onClick={() => void undoLook()}>Put the pieces back as they were</button>}
      {photos.length < MOST && <PictureButton label={photos.length ? 'Add another picture' : 'Add a picture'} />}
      {packed.length > 0 && (
        <>
          <p className="muted small">{packed.length === 1 ? 'This picture came with the file. Click it to use it.' : 'These pictures came with the file. Click the one that shows the model.'}</p>
          <ul className="thumbs">
            {packed.map((p) => <li key={p.id}><button className="thumb" disabled={!!busy} title={p.name} onClick={() => void takePacked(p.id)}><img src={p.url} alt={p.name} /></button></li>)}
          </ul>
        </>
      )}
    </div>
  );
}

function Verdict({ photo }: { photo: Photo }) {
  const { clear, moved, settled } = photo.report!;
  if (!clear) return <p className="badge warn">The model could not be made out in this picture, so nothing was moved. Drag a box around it in the picture, or try another one.</p>;
  const n = moved.length;
  return <p className="badge ok">{n ? `Moved ${n === 1 ? 'one piece' : `${n} pieces`} to match your picture.` : 'The pieces agree with your picture.'}{settled ? ` It also cleared up ${settled === 1 ? 'one guess' : `${settled} guesses`}.` : ''}</p>;
}

function PictureButton({ label }: { label: string }) {
  const add = usePlans((s) => s.addPhotos), busy = usePlans((s) => s.busy);
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button className="ghost wide" disabled={!!busy} onClick={() => input.current?.click()}>{label}</button>
      <input ref={input} type="file" multiple hidden accept="image/*" onChange={(e) => { const f = [...(e.target.files ?? [])]; e.target.value = ''; if (f.length) void add(f); }} />
    </>
  );
}

const share = (v: number) => `${(v * 100).toFixed(2)}%`;

/** The picture next to the model in 3D. A box dragged on it says where the model is. */
export function PictureInset() {
  const { photos, shownPhoto, busy, cropPhoto, aimLikePhoto } = usePlans();
  const [small, setSmall] = useState(false);
  const [drag, setDrag] = useState<{ x: number; y: number; to: [number, number] } | null>(null);
  const photo = photos.find((p) => p.id === shownPhoto);
  if (!photo) return null;
  if (small) return <button className="picture-inset closed small" onClick={() => setSmall(false)}>Show the picture</button>;
  const spot = (e: React.PointerEvent): [number, number] => {
    const r = e.currentTarget.getBoundingClientRect(), hold = (v: number) => Math.min(1, Math.max(0, v));
    return [hold((e.clientX - r.left) / r.width), hold((e.clientY - r.top) / r.height)];
  };
  const drawn: Crop | null = drag && { x: Math.min(drag.x, drag.to[0]), y: Math.min(drag.y, drag.to[1]), w: Math.abs(drag.to[0] - drag.x), h: Math.abs(drag.to[1] - drag.y) };
  const box = drawn ?? photo.crop ?? null;
  return (
    <figure className="picture-inset">
      <div
        className="picture-frame"
        onPointerDown={(e) => { if (busy) return; e.currentTarget.setPointerCapture(e.pointerId); const [x, y] = spot(e); setDrag({ x, y, to: [x, y] }); }}
        onPointerMove={(e) => { if (drag) setDrag({ ...drag, to: spot(e) }); }}
        onPointerCancel={() => setDrag(null)}
        onPointerUp={() => {
          setDrag(null);
          // A plain click is not a box.
          if (drawn && drawn.w > 0.08 && drawn.h > 0.08) void cropPhoto(photo.id, drawn);
        }}
      >
        <img src={photo.url} alt={`${photo.name}: the finished model`} draggable={false} />
        {box && <i style={{ left: share(box.x), top: share(box.y), width: share(box.w), height: share(box.h) }} />}
      </div>
      <figcaption>
        {photo.report?.clear && <button className="small" onClick={aimLikePhoto}>Same angle</button>}
        {photo.crop && <button className="small" disabled={!!busy} onClick={() => void cropPhoto(photo.id, undefined)}>Clear the box</button>}
        <button className="small" onClick={() => setSmall(true)}>Hide</button>
      </figcaption>
    </figure>
  );
}
