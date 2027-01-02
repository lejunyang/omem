import type { App } from "../../../core/app.ts";
import { all, dbTurn, one, setKv } from "../../../core/db.ts";
import { json, sha256 } from "../../../core/util.ts";
import type { ReturnStamp } from "../../../kernel/agent/runs/source-receipts.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { catalog, chainOf, type Catalog } from "../../sources/catalog.ts";
import type { Source } from "../../sources/store.ts";

const scope = (user: string, wiki: string, space: string) => "wiki-open:" + sha256(JSON.stringify([user, wiki, space]));
const revision = (tree: Catalog, id: string, stamp: string) => sha256(JSON.stringify([stamp, chainOf(tree, id)]));

/**
 * One receipt per original, overwritten on each direct read. The host has already checked
 * access and rendered a nonempty passage. Neither a tool request nor a plan is a receipt.
 */
export async function recordPlanningRead(ctx: ToolContext, source: Source, stamp: ReturnStamp) {
  if (!ctx.runId || ctx.actor !== "agent" || ctx.role !== "wiki-planner" || ctx.view || ctx.shadow ||
      source.visibility === "private" || source.level?.level === "ignore" || source.deletedAt) return;
  const { app, runId, userId, spaceId } = ctx;
  await dbTurn(async () => {
    const plan = await one<{ input: string }>(app.db,
      `select input from runs where id=? and kind='wiki-plan' and status='running' and user_id=? and space_id=?`,
      runId, userId, spaceId);
    if (!plan) return;
    const { readSpaces } = json<{ readSpaces?: string[] }>(plan.input, {});
    if (!(readSpaces ?? [spaceId]).includes(source.spaceId)) return;
    const tree = await catalog(app, source.spaceId);
    if (tree.rows.get(source.id)?.hash !== source.hash || !tree.nodeOf.has(source.id)) return;
    const key = `${scope(userId, spaceId, source.spaceId)}:${source.id}`;
    await setKv(app.db, key, revision(tree, source.id, stamp.revision));
  });
}

/** Only the current user's receipts for this pair of spaces. Join on the current source
 * version so a warm catalog never makes a changed document count as opened. */
export async function planningReads(app: App, readers: readonly string[], wiki: string, tree: Catalog, allowed: Set<string>) {
  const reads = new Map<string, "opened" | "changed">();
  if (readers.length !== 1 || !allowed.size) return reads;
  const prefix = scope(readers[0], wiki, tree.spaceId);
  const rows = await all<{ id: string; hash: string; value: string }>(app.db,
    `select s.id,s.hash,k.value from kv k join sources s on s.id=substr(k.key,?)
      where k.key>=? and k.key<? and s.space_id=? and s.deleted_at is null`,
    prefix.length + 2, prefix + ":", prefix + ";", tree.spaceId);
  for (const row of rows) {
    if (!allowed.has(row.id) || !tree.nodeOf.has(row.id)) continue;
    // Same revision as returnedRange in kernel/agent/runs/source-receipts.ts.
    const stamp = sha256(JSON.stringify([row.id, row.hash]));
    reads.set(row.id, revision(tree, row.id, stamp) === row.value ? "opened" : "changed");
  }
  return reads;
}
