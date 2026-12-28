/**
 * Printer profiles. Build volumes come from the manufacturers' published specs
 * (see README "Printer data" for sources). For multi-nozzle machines we use the
 * single-nozzle volume, which is the safe envelope for "does this part fit".
 */
export interface PrinterProfile {
  id: string;
  name: string;
  /** Usable build volume in mm: [x, y, z]. */
  volume: [number, number, number];
  /** Whole plate as the slicer draws it, when it is wider than what one nozzle can reach. */
  bed?: [number, number];
  /** Left and right limits on the plate, mm: for one filament, and when both nozzles are needed. */
  reach?: { one: [number, number]; both: [number, number] };
  /** Filaments that can stay loaded in their own nozzle: up to this many, color changes need no purging. */
  nozzles: number;
  /** Nozzles mounted at once. Any beyond these wait in a rack: slower to change, still no purging. */
  heads: number;
  /** How many filaments it can print in one job without manual swaps. */
  maxColors: number;
  slicer: 'Bambu Studio' | 'Snapmaker Orca';
  note?: string;
}

export const PRINTERS: PrinterProfile[] = [
  { id: 'bambu-p2s', name: 'Bambu Lab P2S', nozzles: 1, heads: 1, volume: [256, 256, 256], maxColors: 4, slicer: 'Bambu Studio', note: '4 colors per AMS unit' },
  { id: 'bambu-x2d', name: 'Bambu Lab X2D', nozzles: 2, heads: 2, volume: [256, 256, 260], reach: { one: [0, 256], both: [20.5, 256] }, maxColors: 8, slicer: 'Bambu Studio', note: 'Dual-nozzle overlap is 235.5 mm wide' },
  { id: 'bambu-h2c', name: 'Bambu Lab H2C', nozzles: 7, heads: 2, volume: [305, 320, 325], bed: [330, 320], reach: { one: [25, 330], both: [25, 325] }, maxColors: 8, slicer: 'Bambu Studio', note: 'Single-nozzle volume; dual is 300 mm wide' },
  { id: 'bambu-h3c', name: 'Bambu Lab H3C', nozzles: 9, heads: 9, volume: [330, 320, 325], maxColors: 9, slicer: 'Bambu Studio', note: '9 toolheads' },
  { id: 'snapmaker-u1', name: 'Snapmaker U1', nozzles: 4, heads: 4, volume: [270, 270, 270], maxColors: 4, slicer: 'Snapmaker Orca', note: '4 toolheads' },
];

export const DEFAULT_PRINTER = PRINTERS[0];

/** Edge clearance we keep from the plate border when checking fit. */
export const PLATE_MARGIN = 5;

/**
 * True if a box of the given size fits the printer, allowing a 90 degree turn
 * on the plate (swap x/y). Z is the printed height.
 */
export function fitsPrinter(size: [number, number, number], p: PrinterProfile): boolean {
  const [px, py, pz] = p.volume.map((v) => v - PLATE_MARGIN * 2) as [number, number, number];
  const [x, y, z] = size;
  if (z > pz + PLATE_MARGIN * 2) return false;
  return (x <= px && y <= py) || (y <= px && x <= py);
}

/** True if the box fits in any of the 6 axis-aligned orientations. */
export function fitsPrinterAnyOrientation(size: [number, number, number], p: PrinterProfile): boolean {
  const [a, b, c] = size;
  const perms: [number, number, number][] = [
    [a, b, c], [a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a],
  ];
  return perms.some((s) => fitsPrinter(s, p));
}

/**
 * Where plate `i` of `count` starts, matching how Bambu Studio and Orca lay
 * out multiple plates: a grid ceil(sqrt(count)) wide, each plate 1.2x its
 * size apart, extra rows going toward -Y.
 */
export function plateOrigin(i: number, count: number, p: PrinterProfile): [number, number] {
  const cols = Math.max(1, Math.ceil(Math.sqrt(count)));
  const [w, d] = p.bed ?? p.volume;
  return [(i % cols) * w * 1.2, -Math.floor(i / cols) * d * 1.2];
}
