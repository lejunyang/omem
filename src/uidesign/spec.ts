import type { App } from "../core/app.ts";
import type { Spec } from "./types.ts";

/**
 * Design specs (docs/v2/ui-design.md §4): one directory per spec under `library/_uidesign/<name>/`,
 * picked for a space by its setting `uidesign.spec` (a repository space without one follows the
 * space it belongs to).
 *
 * The spec a space uses, with what it extends merged in; null when the space has none. Callers treat
 * null as “nothing to check against”. Reading and inheritance are not written yet: this is the entry
 * the checkers and tools call.
 */
export function loadSpec(_app: App, _spaceId: string): Spec | null {
  return null;
}
