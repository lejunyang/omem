import { seqFilter } from "../../core/seq.ts";
import { requirePerm } from "../../kernel/identity/permissions.ts";
import { hiddenSourceIds, sourceVisible } from "../../kernel/identity/visibility.ts";
import type { App } from "../../core/app.ts";
import { all } from "../../core/db.ts";
import { findSpace } from "../../core/spaces.ts";
import { HttpError } from "../../core/util.ts";
import { runReadScope, runUser } from "../../kernel/identity/run-subjects.ts";
import { spaceJobUser } from "../../kernel/identity/space-jobs.ts";
import type { RunContext } from "../../kernel/runs/handlers.ts";
import { refsVisible } from "../sources/findings.ts";
import { codeSpaces, refreshCodeIndexes } from "./checks.ts";

/** Refuse stale automatic jobs that used to default to the instance owner in somebody else's space. */
export async function wikiWriter(ctx: RunContext) {
  const spaceId = ctx.run.spaceId!;
  const userId = await runUser(ctx.app, ctx.run.id);
  if ((ctx.run.input.auto || ctx.run.input.nightly || ctx.run.input.distillEvidence) && await spaceJobUser(ctx.app, spaceId) !== userId)
    throw new HttpError(403, "这次自动维护不属于当前空间的主人");
  await requirePerm(ctx.app, userId, "wiki.write", spaceId);
  return userId;
}

/** Planning and writing can wait on a repository sync. Refresh grants before building either prompt. */
export async function prepareWikiReading(ctx: RunContext, requested: string[], sourceIds?: string[]) {
  const { app, run } = ctx;
  const userId = await wikiWriter(ctx);
  const spaceId = run.spaceId!;
  const before = await runReadScope(app, run.id, requested);
  const indexes = await refreshCodeIndexes(app, await codeSpaces(app, spaceId, before), text => ctx.event("status", { text }), undefined, userId);
  if (await wikiWriter(ctx) !== userId) throw new HttpError(403, "写作账号已变化");
  const readSpaces = await runReadScope(app, run.id, before);
  // Only the nominations' own spaces are a must; the others it may read along (distill/tasks.ts pageSpaces) drop out quietly.
  const evidence = Array.isArray(run.input.evidenceSpaces) ? run.input.evidenceSpaces as string[] : requested;
  if (run.input.distillEvidence && evidence.some(id => !readSpaces.includes(id)))
    throw new HttpError(403, "提名的原始材料已不可读");
  if (sourceIds?.length && !await refsVisible(app, userId, sourceIds.map(id => `src:${id}`), readSpaces))
    throw new HttpError(403, "所选材料已不可读");
  return { userId, readSpaces, indexes };
}

/** Compact directory map of a space (files per folder, a few names) to orient planners. */
export async function sourceMap(app: App, userId: string, spaceId: string, maxLines = 120) {
  const hidden = await hiddenSourceIds(app, userId, spaceId);
  const checkDocs = (await findSpace(app, spaceId))?.settings.larkAccess;
  const rows = await seqFilter(await all<{ id: string; kind: string; visibility: string; uri: string; lines: number }>(
    app.db,
    "select id,kind,visibility,uri, length(text) - length(replace(text, char(10), '')) + 1 lines from sources where space_id = ? and deleted_at is null order by uri",
    spaceId,
  ), async r => !hidden?.has(r.id) && (r.kind !== "doc" || (!checkDocs && r.visibility !== "lark-access") ||
    await sourceVisible(app, userId, r.id) === true));
  const dirs = new Map<string, { files: number; lines: number; names: string[] }>();
  for (const r of rows) {
    const dir = r.uri.includes("/") ? r.uri.slice(0, r.uri.lastIndexOf("/")) : ".";
    const d = dirs.get(dir) ?? { files: 0, lines: 0, names: [] };
    d.files++;
    d.lines += r.lines;
    if (d.names.length < 6) d.names.push(r.uri.split("/").pop()!);
    dirs.set(dir, d);
  }
  const out = [...dirs].map(([dir, d]) => `${dir}/  ${d.files} 个文件，${d.lines} 行：${d.names.join(", ")}${d.files > d.names.length ? "…" : ""}`);
  return `${rows.length} 个材料。目录概况：\n` + out.slice(0, maxLines).join("\n") + (out.length > maxLines ? `\n…另有 ${out.length - maxLines} 个目录` : "");
}
