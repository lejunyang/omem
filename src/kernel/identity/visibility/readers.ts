import type { App } from "../../../core/app.ts";
import { seqEvery, seqMap } from "../../../core/seq.ts";
import { spacesWithCapability, type Capability } from "../capabilities.ts";
import { hitFilter, visibleHits, type EntryOf } from "../visibility.ts";
import { hiddenPrivate, privateFilter, type PrivateKind } from "./private.ts";

export {
  readableSourceIds as readableSourceIdsFor, hiddenSourceIds as hiddenSourceIdsFor,
  sourceReadable as sourceReadableFor, requireReadable as requireReadableFor,
} from "../visibility.ts";

/** Each reader from readersFor(ctx) must have the capability. Null represents unrestricted access. */
export async function spacesWithCapabilityFor(app: App, readers: readonly string[], cap: Capability) {
  if (!readers.length) return [];
  let common: string[] | null = null;
  for (const reader of readers) {
    const allowed = await spacesWithCapability(app, reader, cap);
    if (allowed === null) continue;
    if (common === null) common = allowed;
    else {
      const within = new Set(allowed);
      common = common.filter(id => within.has(id));
    }
  }
  return common;
}

// A private row has only one owner. The empty reader is the same as when answering a group.
export const hiddenPrivateFor = (app: App, readers: readonly string[], kind: PrivateKind, ids?: string[]) =>
  hiddenPrivate(app, readers.length === 1 ? readers[0] : "", kind, ids);
export const privateFilterFor = (app: App, readers: readonly string[], alias: string) =>
  privateFilter(app, readers.length === 1 ? readers[0] : "", alias);

/** Filter before ranking and again before presenting hits, including those reached through share entries. */
export async function hitFilterFor(app: App, readers: readonly string[], entryOf?: EntryOf) {
  if (readers.length === 1) return hitFilter(app, readers[0], entryOf);
  const filters = await seqMap(readers, reader => hitFilter(app, reader, entryOf, true));
  return async (id: string) => !!filters.length && seqEvery(filters, filter => !filter || filter(id));
}

export async function visibleHitsFor<H extends { id?: string; sourceId?: string; snippet: string; type?: string; spaceId?: string }>(
  app: App, readers: readonly string[], hits: H[], entryOf?: EntryOf,
): Promise<H[]> {
  if (!readers.length) return [];
  for (const reader of readers) hits = await visibleHits(app, reader, hits, entryOf, readers.length > 1);
  return hits;
}
