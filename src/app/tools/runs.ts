import { produced } from "../../context/sources/products/read.ts";
import { lstat, opendir } from "node:fs/promises";
import { join } from "node:path";
import { seqFilter, seqMap, seqSome } from "../../core/seq.ts";
import { z } from "zod";
import type { ToolContext } from "../../kernel/tools/context.ts";
import { OWNER, scopeFor } from "../../core/users.ts";
import { runAudienceFor, canAccessRun } from "../../kernel/identity/permissions.ts";
import { readersFor } from "../../kernel/identity/run-subjects.ts";
import { def } from "../../kernel/tools/registry.ts";
import { listRuns, runUser, getRun, runEvents } from "../../kernel/agent/run/runs.ts";
import { localStamp, truncate, HttpError } from "../../core/util.ts";
import { space } from "../../kernel/tools/scope.ts";
import { actingMember } from "../../loops/rules/acting.ts";
import { reportPage } from "../../context/work/work-board.ts";
import { one } from "../../core/db.ts";
import { studyIdLabel, visibleRefText } from "../../context/sources/tools/resolve.ts";
import { visibleRefFields } from "../../context/sources/tools/visible-fields.ts";
import { runSteps } from "../../kernel/tools/history.ts";

async function toolRunAudience(ctx: ToolContext) {
  const readers = readersFor(ctx);
  const visibleTo = await runAudienceFor(ctx.app, readers, "runs.view", ctx.spaces);
  const reviewAudience = await runAudienceFor(ctx.app, readers, "code.review.view", ctx.spaces);
  return { spaceIds: ctx.spaces ?? undefined, visibleTo, reviewAudience };
}

/** Never read arbitrary scratch content or follow links. Even a filename can contain private input. */
async function scratchSummary(ctx: ToolContext, id: string) {
  if (!/^r[a-z0-9]+$/.test(id)) return "";
  const dir = join(ctx.app.runsDir, id);
  const scratch = join(dir, "scratch");
  const counts = new Map<string, number>();
  try {
    if (!(await lstat(dir)).isDirectory() || !(await lstat(scratch)).isDirectory()) return "";
    let seen = 0;
    for await (const entry of await opendir(scratch)) {
      if (++seen > 2000) break;
      if (!entry.isFile() || entry.name.startsWith(".")) continue;
      const ext = /\.(csv|jsonl?|tsv|sql|xlsx|parquet|txt|md|zip)$/i.exec(entry.name)?.[1].toUpperCase();
      if (ext) counts.set(ext, (counts.get(ext) ?? 0) + 1);
    }
    if (!counts.size) return "";
    const summary = [...counts].map(([ext, count]) => `${ext} ${count} 份`).join("、");
    return `原运行临时目录 scratch 仍有${summary}${seen > 2000 ? "（仅检查前 2000 项）" : ""}。先核对能否复用。只统计文件类型和数量，未核对内容。\n`;
  } catch { return ""; }
}

export function registerRunHistoryTools() {
  def({
    name: "list_runs",
    write: false,
    description: "查看对话、前台回应及后台运行（交办的编码、整理、评审等）的状态。",
    schema: z.object({ kind: z.string().optional(), status: z.string().optional(), limit: z.number().int().optional() }),
    handler: async (ctx, a) => {
      const user = readersFor(ctx).at(-1)!;
      const runs = await listRuns(ctx.app, { ...await toolRunAudience(ctx), kind: a.kind, status: a.status, limit: a.limit ?? 20 });
      const rows = await seqFilter(runs, async r => ctx.role !== "front-desk" || user === OWNER || await runUser(ctx.app, r.id) === user);
      const visible = await visibleRefFields(ctx, rows.map(r => [r.title, r.error]));
      return rows.map((r) => `- ${r.id} [${r.kind}/${r.status}] ${r.kindLabel ? `${r.kindLabel}：` : ""}${visible.text(r.title)} · ${localStamp(r.createdAt, ctx.app.config.timezone)}${r.error ? " · 错误：" + truncate(visible.text(r.error), 100) : ""}`)
        .join("\n") || "（无）";
    },
  });

  def({
    name: "read_run",
    write: false,
    description: "读取一次运行的进展或结果。核对之前是否留有明细时，也看原问答运行的临时文件统计。包括总结、检查输出、评审结论、diff 和子运行。本人读问答运行时附带编号的调用目录（录像优先）；calls_from 续列目录，call 读某次调用的全文。任务板报告按提示传 offset 续读。",
    schema: z.object({
      run: z.string().min(1).optional().describe("运行 id（r 开头，也可传 run:<id>）"),
      run_id: z.string().min(1).optional().describe("run 的旧参数名"),
      offset: z.number().int().nonnegative().optional().describe("任务板报告的起点，续页用上页给出的值"),
      calls_from: z.number().int().positive().optional().describe("只列调用目录，从这个编号开始（首条为 1）"),
      call: z.number().int().positive().optional().describe("读取该编号的单次调用全文"),
      files_from: z.number().int().nonnegative().optional().describe("只看这次产出或最近写过的工作文件，按返回值翻页，从 0 起"),
      call_offset: z.number().int().nonnegative().optional().describe("单次全文的续页起点，按提示与 call 一起传"),
    }),
    handler: async (ctx, a) => {
      const run = a.run ?? a.run_id;
      if (!run || (a.run && a.run_id && a.run !== a.run_id)) throw new HttpError(400, "run（或旧参数 run_id）填同一个运行 id");
      const id = run.replace(/^run:/, ""), study = studyIdLabel(id);
      if (study) throw new HttpError(400, `run_id 收到的是研究的${study} id。用 read_ledger，item 填研究的事项 id；run_id 只填运行 id（r 开头）。`);
      const r = await getRun(ctx.app, id);
      if (r.spaceId) await space(ctx, r.spaceId);
      const allowed = await scopeFor(ctx.app, ctx.userId, ctx.spaces);
      if (r.spaceId && allowed && !allowed.includes(r.spaceId)) throw new HttpError(403, "不能访问该运行的空间");
      const readers = readersFor(ctx), user = readers.at(-1)!;
      const audience = await toolRunAudience(ctx);
      const readable = (id: string) => canAccessRun(ctx.app, user, id, "runs.view", audience.visibleTo);
      const reviewable = (id: string) => canAccessRun(ctx.app, user, id, "code.review.view", audience.reviewAudience);
      if ((ctx.role === "front-desk" && user !== OWNER && await runUser(ctx.app, r.id) !== user) || !await readable(r.id)) throw new HttpError(404, "找不到运行");
      const { runKeptFrom, visibleRunEvent } = await import("../../kernel/agent/run/run-writes.ts");
      if (await seqSome(readers, reader => runKeptFrom(ctx.app, reader, r.id))) throw new HttpError(403, "这次运行用到了设成仅私下的内容，只有它的主人私下能看");
      if (["code", "review"].includes(r.kind) && !await reviewable(r.id)) return `运行 ${r.id} [${r.kind}/${r.status}] ${await visibleRefText(ctx, r.title)}`;
      const ownerCalls = readers.length === 1 && user === OWNER && ctx.commandHomeUser !== null && !actingMember(ctx);
      const scratch = r.kind === "ask" && readers.length === 1 && !ctx.view && !ctx.shadow && !ctx.boardAccess &&
        ctx.role !== "guest" && ctx.role !== "front-desk" && ctx.commandHomeUser !== null && !actingMember(ctx) &&
        (ownerCalls || user === await runUser(ctx.app, r.id)) ? await scratchSummary(ctx, r.id) : "";
      const onlyCalls = a.call !== undefined || a.calls_from !== undefined;
      if ((a.call_offset !== undefined && a.call === undefined) || (a.call !== undefined && a.calls_from !== undefined) || (onlyCalls && a.offset !== undefined))
        throw new HttpError(400, "offset、calls_from、call 不能混用；call_offset 只和 call 一起传");
      if (a.files_from !== undefined) {
        if (onlyCalls || a.offset !== undefined) throw new HttpError(400, "工作文件分页和调用或报告分页请分开使用");
        return visibleRefText(ctx, await produced(ctx, id, a.files_from) || "没有可核对的工作文件记录");
      }
      if (onlyCalls && ownerCalls) {
        return (a.call === undefined ? scratch : "") + await (await import("../../kernel/agent/run/run-calls.ts")).runCalls(ctx.app, r.id, a);
      }
      if (a.offset !== undefined) {
        if (!r.input.boardTaskId || typeof r.output.answer !== "string") throw new HttpError(400, "该运行没有任务板报告");
        return reportPage(await visibleRefText(ctx, r.output.answer), r.id, a.offset);
      }
      const live = { progress: "", work: "" };
      const liveText = (v: typeof live) => [v.progress, v.work && `派出的工作：\n${truncate(v.work, 2400)}`].filter(Boolean).join("\n\n");
      if (r.status === "running") {
        const { liveProgress, workTreeText } = await import("../../loops/chat/live-progress.ts");
        const reader = { user, spaces: allowed };
        const conversationId = typeof r.input.conversationId === "string" ? r.input.conversationId : undefined;
        live.progress = await liveProgress(ctx.app, r, reader, conversationId);
        live.work = await workTreeText(ctx.app, r.id, reader);
        if (ctx.role === "front-desk") {
          const visible = await visibleRefFields(ctx, [r.title, live]);
          return `运行 ${r.id} [${r.kind}/${r.status}] ${visible.text(r.title)}\n${liveText(visible.clean(live))}`;
        }
      }
      const children = (await listRuns(ctx.app, { ...audience, parentId: r.id, limit: 200 })).filter(child => !child.spaceId || !allowed || allowed.includes(child.spaceId));

      const events = await seqMap((await runEvents(ctx.app, r.id)).filter(e => e.type !== "thought"), e => visibleRunEvent(ctx.app, user, e, true));
      const text = events
        .filter((e) => e.type === "text")
        .map((e) => (e.data as { text: string }).text)
        .join("");
      const delivery = (r.output.codeChain as { askRunId?: string } | undefined)?.askRunId;
      const progress = delivery && await readable(delivery) ? (await getRun(ctx.app, delivery)).output.codeProgress : undefined;
      const thinking = r.output.thinkingDelivery;
      const outcome = await (await import("../../loops/chat/reply-outcomes.ts")).replyOutcome(ctx.app, r.id);
      const outcomeText = outcome ? `${(await import("../../loops/chat/reply-outcomes.ts")).replyOutcomeText(outcome)}\n` : "";
      // A coding run's review findings by number, with review-lead's ruling and the owner's decision (for continue_code_run's fix).
      let findingText = "";
      if (r.kind === "code") {
        const { workRuns, DECISION_LABEL } = await import("../../loops/coding/review/review-fix.ts");
        const { reviewsOf, SEVERITY_LABEL } = await import("../../loops/coding/review/review.ts");
        const reviews = await reviewsOf(ctx.app, await seqFilter(await workRuns(ctx.app, r.id), reviewable));
        const round = Math.max(0, ...reviews.map((x) => x.round));
        const rows = reviews.filter((x) => x.round === round).flatMap((x) => x.findings.map((f) => `- #${f.id} [${SEVERITY_LABEL[f.severity]} · ${x.check_name}] ${f.title}${f.file_path ? ` — ${f.file_path}${f.line ? `:${f.line}` : ""}` : ""}${f.state !== "open" ? ` · 负责人：${f.state}` : ""}${f.decision ? ` · 本人：${DECISION_LABEL[f.decision]}${f.decision_note ? `（${f.decision_note}）` : ""}` : ""}`));
        if (rows.length) findingText = `第 ${round} 轮评审的问题（continue_code_run 的 fix 用这些编号）：\n${rows.join("\n")}\n`;
      }
      const callDirectory = ownerCalls ? await (await import("../../kernel/agent/run/run-calls.ts")).runCalls(ctx.app, r.id, {}) : "";
      const originalAnswer = ownerCalls && r.kind === "ask" ? (typeof r.output.answer === "string" ? r.output.answer : (await one<{ text: string }>(ctx.app.db,
        "select text from messages where run_id = ? and role = 'assistant' order by created_at desc limit 1", id))?.text) : undefined;
      const answer = originalAnswer ? `回答全文：\n${originalAnswer}\n` : "";
      // A link may span streamed text events or a page boundary. Check the complete text first.
      const fields = {
        products: await produced(ctx, id), title: r.title, error: r.error, output: r.output, progress, findingText, outcomeText, live, text,
        children: children.map(({ id, kind, status, title, error }) => ({ id, kind, status, title, error })),
        steps: events.filter(e => e.type === "tool" || e.type === "status"),
      };
      const shown = (await visibleRefFields(ctx, fields)).clean(fields);
      const current = liveText(shown.live);
      const childText = shown.children.length ? `\n子运行：\n${shown.children.map(child => `- ${child.id} [${child.kind}/${child.status}] ${child.title}${child.error ? ` · ${truncate(child.error, 200)}` : ""}`).join("\n")}\n` : "";
      return `${onlyCalls ? "单次调用的内容只有本人能看，下面是这次运行的结果。\n" : ""}${scratch}${shown.products}${shown.progress ? `飞书进度投递：${JSON.stringify(shown.progress)}\n` : ""}${thinking ? `思考气泡投递（独立于任务状态）：${JSON.stringify(shown.output.thinkingDelivery)}\n` : ""}运行 ${r.id} [${r.kind}/${r.status}] ${shown.title}\n输出：${truncate(JSON.stringify(shown.output, null, 1), 3000)}\n${shown.error ? "错误：" + shown.error + "\n" : ""}${shown.findingText}${shown.outcomeText}${childText}${current ? `${current}\n` : ""}${callDirectory}${runSteps(shown.steps, r.status)}${answer}最后的说明：\n${truncate(shown.text.slice(-3000), 3000)}`;
    },
  });
}
