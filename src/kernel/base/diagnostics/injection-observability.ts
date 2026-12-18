// Process-local aggregates. Never record a prompt, reference, run, user, or space identifier.
import type { App } from "../../../core/app.ts";
import type { Slot } from "../../modules/context-types.ts";

const MAX_RENDER_BUCKETS = 64;
type RenderTotals = {
  injection: string;
  slot: Slot;
  blocks: number;
  utf16Units: number;
  knownItems: number;
  blocksWithUnknownItems: number;
};
type RecallSignal = { checks: number; markedRows: number };
type State = { rendered: Map<string, RenderTotals>; unbucketedBlocks: number; memoryRecallIdSignal: RecallSignal | null };
const states = new WeakMap<App, State>();

function stateOf(app: App): State {
  let state = states.get(app);
  if (!state) {
    state = { rendered: new Map(), unbucketedBlocks: 0, memoryRecallIdSignal: null };
    states.set(app, state);
  }
  return state;
}

/** Only the declared render outlet calls this; its category is a code identifier, not runtime data. */
export function observeInjectionRender(app: App, injection: string, slot: Slot, utf16Units: number, items?: number) {
  if (!Number.isSafeInteger(utf16Units) || utf16Units < 1) return;
  const state = stateOf(app);
  const key = JSON.stringify([slot, injection]);
  let row = state.rendered.get(key);
  if (!row) {
    if (state.rendered.size >= MAX_RENDER_BUCKETS) { state.unbucketedBlocks++; return; }
    row = { injection, slot, blocks: 0, utf16Units: 0, knownItems: 0, blocksWithUnknownItems: 0 };
    state.rendered.set(key, row);
  }
  row.blocks++;
  row.utf16Units += utf16Units;
  if (items !== undefined && Number.isSafeInteger(items) && items >= 0) row.knownItems += items;
  else row.blocksWithUnknownItems++;
}

/** This counts the existing recall-accounting check, not a trustworthy per-injection usefulness signal. */
export function observeMemoryRecallIdCheck(app: App, markedRows: number) {
  if (!Number.isSafeInteger(markedRows) || markedRows < 0) return;
  const state = stateOf(app);
  const signal = state.memoryRecallIdSignal ??= { checks: 0, markedRows: 0 };
  signal.checks++;
  signal.markedRows += markedRows;
}

/** Internal snapshot, by process lifetime. Not an account/space API or a physical-send counter. */
export function injectionObservability(app: App) {
  const state = states.get(app);
  const recall = state?.memoryRecallIdSignal;
  return {
    rendered: state ? [...state.rendered.values()].map(row => ({
      ...row, itemsTotal: row.blocksWithUnknownItems ? null : row.knownItems,
    })) : [],
    unbucketedBlocks: state?.unbucketedBlocks ?? 0,
    memoryRecallIdSignal: recall ? { ...recall } : null,
  };
}
