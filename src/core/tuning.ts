/**
 * Rates behind the time and filament estimates. Fitted to 37 plates sliced in
 * Bambu Studio 2.9.2 (P2S, X2D, H2C, H3C) and OrcaSlicer 2.4.2 (U1) with the
 * printers' own 0.2 mm standard profiles and plain PLA. Against those plates:
 * color-heavy prints land within about 10%, single-color ones within about 25%.
 */
export interface Tuning {
  /** Heating, leveling and first purge, s. */
  start: number;
  /** Speed of ordinary printing against the P2S; higher is slower. */
  pace: number;
  /** Extra slowness when more than one filament prints. */
  both: number;
  /** Seconds per change to a nozzle that already holds the color. */
  cross: number;
  /** Seconds per change that makes a nozzle take on another filament, plus seconds per cm³ purged. */
  own: number;
  purge: number;
  /** Seconds per prime tower layer. */
  tower: number;
  /** Grams per prime tower layer, and more for each color past the second. */
  towerG: number;
  towerMore: number;
  /** Filament left in the nozzle at a change, mm³. */
  nozzleVolume: number;
}

/** Seconds on a P2S per unit of `Features`. */
export const RATE = { wall: 23.9, layer: 0.5, painted: 57.4, border: 184, inside: 0.22, solid: 1.8, hang: 105, sides: 6.5 };
/** Grams of PLA per unit of `Features`: one wall loop, one solid layer, and fitted extras. */
export const GRAMS = { wall: 0.104, painted: 0.32, border: 0.185, inside: 0.025, hang: 0.374, sides: 0.017 };

export const TUNING: Record<string, Tuning> = {
  'bambu-p2s': { start: 400, pace: 1, both: 1, cross: 60, own: 67, purge: 71.5, tower: 6.5, towerG: 0.037, towerMore: 0.007, nozzleVolume: 110 },
  'bambu-x2d': { start: 284, pace: 0.97, both: 1.45, cross: 18, own: 40, purge: 180, tower: 0, towerG: 0.07, towerMore: 0.01, nozzleVolume: 92 },
  'bambu-h2c': { start: 298, pace: 1, both: 1.1, cross: 17, own: 43, purge: 80, tower: 0, towerG: 0.06, towerMore: 0.04, nozzleVolume: 133 },
  'bambu-h3c': { start: 421, pace: 0.83, both: 1, cross: 9, own: 60, purge: 80, tower: 0.5, towerG: 0.05, towerMore: 0.026, nozzleVolume: 126 },
  'snapmaker-u1': { start: 300, pace: 1.16, both: 1, cross: 9.8, own: 60, purge: 80, tower: 2.9, towerG: 0.05, towerMore: 0.017, nozzleVolume: 110 },
};
