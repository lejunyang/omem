import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import { foldChildContexts, syncRootContext } from "../../loops/intake/listen-items.ts";
import { sharedLine } from "./members/people.ts";
import { joinLine } from "./members/shared-lines.ts";
import { closedClassRules, requireOpenClass } from "../../kernel/modules/context-classes.ts";
import { getItem } from "./store.ts";
import { rootOf, writeParent } from "./tree.ts";

/**
 * Hang an item under another, or take it out (`parent` null), checked as items/tree.ts checkParent
 * says. The item's own 关注 folds into its top-level one, and the groups of the line it went to and of
 * the one it left follow (channels/listen-items.ts).
 *
 * Onto a shared line (items/people.ts) the item of someone else, or one kept in another space than the
 * line, goes the way items/shared-lines.ts joinLine says: hung, moved into the line's space and hung, or
 * only noted on the line as theirs too (then it stays where it is, and is returned so).
 */
export async function setParent(app: App, id: string, parent: string | null, actor: "agent" | "user" = "user", runId?: string) {
  // A line's tree is the lines kind's (src/context/items/classes.ts): while it is off nothing is hung under one, and no line is moved.
  if (closedClassRules("items").length) for (const [itemId, what] of [[id, "移动工作线"], [parent, "把事项挂到工作线下"]] as const) {
    const row = itemId ? await one<{ kind: string }>(app.db, "select kind from items where id = ?", itemId) : undefined;
    if (row) requireOpenClass("items", row, what);
  }
  const line = parent ? await sharedLine(app, parent) : null;
  if (line) {
    const item = await getItem(app, id);
    if (item.parentId !== line.id && (item.userId !== line.userId || item.spaceId !== line.spaceId)) {
      // A 整理 putting someone's item on a line is the host's own choice (自动并入): they are told and may undo it.
      const auto = actor === "agent" && !!runId && (await one<{ kind: string }>(app.db, "select kind from runs where id = ?", runId))?.kind === "ingest";
      return (await joinLine(app, line.id, id, { basis: auto ? "整理时判断是同一件事" : "", actor, auto, runId })).item;
    }
  }
  return hang(app, id, parent, actor, runId);
}

/** setParent without the shared line's way: write the parent and fold the 关注 (items/shared-lines.ts uses it once it decided). */
export async function hang(app: App, id: string, parent: string | null, actor: "agent" | "user" = "user", runId?: string) {
  const { item, before, changed } = await writeParent(app, id, parent, actor, runId);
  if (!changed) return item;
  try {
    await foldChildContexts(app);
    for (const x of new Set([await rootOf(app, id), ...(before ? [await rootOf(app, before)] : [])])) await syncRootContext(app, x);
  } catch (e) {
    console.warn(`[omem] 事项归到上层后关注没有并好：${(e as Error).message}`);
  }
  return item;
}
