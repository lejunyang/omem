import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { json } from "../../../core/util.ts";
import { textIndex } from "../text-index.ts";

/** Upgrade old text rows without scanning the library in a migration or blocking startup. */
export function rebuildAsksIndexBatch(app: App, batch = 100): number {
  const state = one<{ value: string }>(app.db, "select value from kv where key='asks_fts_cursor'");
  if (!state) return 0;
  const { kind, after } = json<{ kind: "page" | "memory"; after: string }>(state.value, { kind: "page", after: "" });
  const result = textIndex(app).reindex(kind, { job: "asks-upgrade", after, limit: batch });
  return result.scanned || (kind === "page" ? 1 : 0);
}
