/** Filament pushed out when a nozzle changes from one color to another, mm³. Follows the shape of the slicers' own formula. */
export function flushVolume(from: string, to: string, nozzleVolume: number): number {
  const a = rgb(from), b = rgb(to);
  const light = (c: number[]) => c[0] * 0.3 + c[1] * 0.59 + c[2] * 0.11;
  const la = light(a), lb = light(b);
  const [ha, sa] = hueSat(a), [hb, sb] = hueSat(b);
  const vb = Math.max(...b);
  let va = Math.max(...a);
  let bright: number;
  // Going lighter needs far more purging than going darker.
  if (lb >= la) bright = Math.pow(lb - la, 0.7) * 560;
  else { bright = (la - lb) * 80; va = 0.67 * vb + 0.33 * va; }
  const dx = Math.cos(ha) * sa * va - Math.cos(hb) * sb * vb, dy = Math.sin(ha) * sa * va - Math.sin(hb) * sb * vb;
  const tint = 230 * Math.min(1.2, Math.hypot(dx, dy));
  return Math.max(60, Math.sqrt(tint * tint + bright * bright + tint * bright)) + nozzleVolume;
}

function rgb(c: string): number[] {
  return [1, 3, 5].map((i) => (parseInt(c.slice(i, i + 2), 16) || 0) / 255);
}

function hueSat([r, g, b]: number[]): [number, number] {
  const hi = Math.max(r, g, b), d = hi - Math.min(r, g, b);
  if (d < 0.001) return [0, 0];
  const h = hi === r ? ((g - b) / d) % 6 : hi === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [(h * Math.PI) / 3, d / hi];
}
