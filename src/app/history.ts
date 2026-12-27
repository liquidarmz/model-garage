import type { PartView, useStore } from './store';
import type { CutSpec } from '../core/pipeline';
import type { ConnectorSettings } from '../core/connectors';

export const HISTORY_LIMIT = 30;

/** Everything one undo step puts back. */
export interface Snapshot {
  cuts: CutSpec[];
  /** Cuts the parts below were built with. */
  builtCuts: CutSpec[];
  connector: ConnectorSettings;
  connectorsApplied: boolean;
  selectedPlanId: string | null;
  palette: string[];
  slotCount: number;
  warnings: string[];
  /** Part views, with their own copy of the paint (painting changes it in place). */
  parts: { view: PartView; colors: Uint8Array }[];
}

export function takeSnapshot(s: ReturnType<typeof useStore.getState>, builtCuts: CutSpec[]): Snapshot {
  return {
    cuts: s.cuts, builtCuts, connector: s.connector, connectorsApplied: s.connectorsApplied, selectedPlanId: s.selectedPlanId,
    palette: s.palette, slotCount: s.slotCount, warnings: s.warnings,
    parts: s.parts.map((view) => ({ view, colors: view.paint.colors.slice() })),
  };
}
