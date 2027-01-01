import { all, dbTurn, one } from "../../../core/db.ts";
import { seqMap, seqSome } from "../../../core/seq.ts";
import { HttpError, json } from "../../../core/util.ts";
import { canAccessRun, runAudienceFor } from "../../../kernel/identity/permissions.ts";
import { runKeptFrom } from "../../../kernel/agent/run/run-writes.ts";
import { readersFor } from "../../../kernel/identity/run-subjects.ts";
import { materialReadScope } from "../../../kernel/tools/turn.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { getSource, type Source } from "../store.ts";
import { workRevision, type WorkMeta } from "../work.ts";
import { allowed, expired, inspect, type Audience } from "./links.ts";
import type { Manifest } from "./manifest.ts";
import { productOf } from "./store.ts";

export const workAudience = (ctx: ToolContext): Audience | undefined =>
  ctx.view || ctx.shadow || ctx.boardAccess || ctx.incomingWork || ctx.role === "guest" || ctx.role === "front-desk" ||
    ctx.commandHomeUser === null ? undefined : { app: ctx.app, readers: readersFor(ctx),
      spaces: materialReadScope(ctx) };

async function runLink(a: Audience, id: string | null | undefined) {
  if (!id || !a.readers.length) return;
  const r = await one<{ space_id: string | null }>(a.app.db, "select space_id from runs where id=?", id);
  if (!r || r.space_id && a.spaces && !a.spaces.includes(r.space_id)) return;
  if (!await canAccessRun(a.app, a.readers.at(-1)!, id, "runs.view", await runAudienceFor(a.app, a.readers, "runs.view", a.spaces)) ||
      await seqSome(a.readers, reader => runKeptFrom(a.app, reader, id))) return;
  return "run:" + id;
}

async function checked(a: Audience, report: Source, data: Manifest) {
  const local = { ...a, spaces: [report.spaceId], evidenceSpaces: a.spaces };
  const definitions = await seqMap(data.definitions ?? [], ref => inspect(local, ref, "definition"));
  const previous = data.previous && await inspect(local, data.previous, "previous");
  const batches = await seqMap(data.batches, async b => {
    if (b.state !== "done") return { id: b.id, state: b.state };
    const file = b.file ? await inspect(local, b.file, "batch") : undefined;
    // Rows are a reported measure of a successful batch, never an estimate of a failed one.
    return { id: b.id, state: b.state, rows: b.rows, file: file ?? { state: "summary" as const } };
  });
  const done = batches.filter(b => b.state === "done");
  return {
    question: data.question, scope: data.scope, as_of: data.as_of, definitions, previous,
    planned: batches.length, done: done.length, missing: batches.filter(b => b.state !== "done").map(b => b.id),
    currentFiles: done.filter(b => b.file?.state === "current").length,
    complete: done.length === batches.length,
    definitionsChanged: definitions.some(d => d.state !== "current"),
    batches,
  };
}

export async function readProduct(a: Audience, file: Source, includeRuns: boolean) {
  return dbTurn(async () => {
    const s = await getSource(a.app, file.id);
    if (!await allowed(a, s)) throw new HttpError(404, "找不到可核对的工作文件");
    if (workRevision(s) !== workRevision(file)) throw new HttpError(409, "原工作文件已变化，请重读");
    const origin = await productOf(a.app, s);
    const last = origin ? origin.last_run : (s.meta as WorkMeta).runId;
    const outOfDate = await expired(a.app, s);
    return {
      source: "src:" + s.id, revision: workRevision(s), expired: outOfDate,
      firstAt: origin?.first_at ?? null, lastAt: origin?.last_at ?? s.updatedAt,
      firstRun: includeRuns ? await runLink(a, origin?.first_run) : undefined,
      lastRun: includeRuns ? await runLink(a, last) : undefined,
      result: !outOfDate && origin?.manifest ? await checked(a, s, origin.manifest) : undefined,
    };
  });
}

export function productSummary(p: Awaited<ReturnType<typeof readProduct>>) {
  if (p.expired) return "\n工作文件已过留存期，先核对原运行和当前可用产物。";
  const lines: string[] = [];
  if (p.firstRun && p.firstRun !== p.lastRun) lines.push("首次产出 " + p.firstRun);
  if (p.lastRun) lines.push(`最近写入：${p.lastRun}，用 read_run 核对当时的结果和临时文件。`);
  const r = p.result;
  if (r) {
    lines.push(`报告截至 ${r.as_of}，记录完成 ${r.done}/${r.planned} 批，可回读原版明细 ${r.currentFiles} 批。` +
      (r.complete ? "" : "还有未完成的批次，不能按零计。") +
      (r.definitionsChanged ? "原口径已变或需核对。" : "") + "用 read_source 加 product=true 核对范围、逐批状态和可复用的原件。");
  }
  return lines.length ? "\n" + lines.join("\n") : "";
}

/** This is a reverse lookup, only after the caller has authorized the run. Recheck every live work file separately. */
export async function filesForRun(a: Audience, runId: string) {
  if (!await runLink(a, runId)) return [];
  const rows = await all<{ id: string; meta: string }>(a.app.db, `select s.id,s.meta from sources s
    left join work_products p on p.source_id=s.id
    where s.kind='work' and s.deleted_at is null and (p.first_run=? or p.last_run=? or (p.source_id is null and s.meta like ?))
    order by s.updated_at desc,s.id`, runId, runId, '%"' + runId + '"%');
  const files = [];
  for (const row of rows) {
    const s = await getSource(a.app, row.id);
    if (s.id !== row.id || !await allowed(a, s)) continue;
    const p = await productOf(a.app, s);
    if (p ? p.first_run !== runId && p.last_run !== runId : json<WorkMeta>(row.meta, {}).runId !== runId) continue;
    const status = await expired(a.app, s) ? "expired" : s.meta.process ? "process" : "available";
    files.push({ source: "src:" + s.id, path: s.uri.slice(5), status, original: p?.first_run === runId, result: !!p?.manifest });
  }
  return files;
}

export async function produced(ctx: ToolContext, runId: string, offset = 0) {
  const audience = workAudience(ctx);
  if (!audience || ctx.tools && !ctx.tools.has("read_source")) return "";
  const files = await filesForRun(audience, runId);
  if (!files.length) return "";
  if (offset >= files.length) return "已到工作文件清单末尾。";
  const lines = files.slice(offset, offset + 8).map(f => {
    const state = f.status === "expired" ? "已过期" : f.status === "process" ? "过程记录" : f.result ? "有批次清单" : "成果";
    return `- ${f.source} ${f.path}（${state}${f.original ? "，首次产出" : ""}）`;
  });
  return `工作文件 ${files.length} 份${files.length > offset + lines.length ? "，下一页用 files_from=" + (offset + lines.length) : ""}。用 read_source 打开，有清单时加 product=true 核对可复用批次。\n${lines.join("\n")}\n`;
}
