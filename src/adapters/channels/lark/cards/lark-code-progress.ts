import { seqMap } from "../../../../core/seq.ts";
import { resolveCitationsSync } from "../../../../kernel/channels/citations.ts";
import { plainLabel } from "./card-links.ts";
import { botOfChannel, withBot } from "../bot-context.ts";
import { createHash } from "node:crypto";
import type { App } from "../../../../core/app.ts";
import { all, one, run, dbTurn, dbTurnAtFirstQuery, oneAtATime, dbStart, dbAfter } from "../../../../core/db.ts";
import { type CodeChain, saveCodeChain, trySettleCodeChain, maxCodeRounds } from "../../../../loops/coding/tasks/code-chain.ts";
import { getThread } from "../../../../kernel/agent/session/threads.ts";
import { getRun } from "../../../../kernel/agent/run/runs.ts";
import { type CodeTask, isLater, isTaskWork, recordedTasks, taskLabel, TASK_STATE_LABEL, workRootOf, workState } from "../../../../loops/coding/tasks/code-tasks.ts";
import { findSpace } from "../../../../core/spaces.ts";
import { localStamp, truncate, webBase, webLink } from "../../../../core/util.ts";
import { mark, syncSpan } from "../../../../kernel/base/diagnostics/loop-monitor.ts";
import { missingReview, reviewBusy } from "../../../../loops/coding/review/required.ts";
import { reviewChecks, reviewsOf, STOP_LABEL, SEVERITY_LABEL, type LeadResult, type ReviewPlan, type StopReason } from "../../../../loops/coding/review/review.ts";
import { larkOutputRecalled } from "./recall-outputs.ts";
import { buildCard, sendLark, updateLarkCard, larkClient, type CardBlock } from "../messages/lark-send.ts";

/** Durable outbox on the initiating ask. Never repurpose the conversation's reply anchor. */
type Delivery = {
  status: "pending" | "sent" | "failed";
  attempts: number;
  nextAttemptAt?: number;
  error?: string;
  operation?: "anchor" | "create" | "update";
  anchor?: string;
  ordinaryReply?: boolean;
  delivered?: string;
  leaseUntil?: number;
  checkpoint?: string;
  sentAt?: number;
  reconciliationPageToken?: string;
  cardGeneration?: number;
};
const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 32);
const workers = new WeakMap<App, Map<string, Promise<Outcome>>>();
const registered = new WeakSet<App>();
const MAX_ATTEMPTS = 5;

async function chainAt(app: App, id: string) {
  return (await getRun(app, id)).output.codeChain as CodeChain | undefined;
}
async function deliveryAt(app: App, id: string): Promise<Delivery> {
  return ((await getRun(app, id)).output.codeProgress as Delivery | undefined) ?? { status: "pending", attempts: 0 };
}
async function saveDelivery(app: App, id: string, delivery: Delivery) {
  await run(app.db, "update runs set output=json_set(coalesce(output,'{}'),'$.codeProgress',json(?)) where id=?", JSON.stringify(delivery), id);
}

/** Only keep error category and numeric API code. SDK messages may contain tokens or chat text. */
function safeError(e: unknown): string {
  const code = String((e as any)?.response?.data?.code ?? (e as any)?.code ?? "").match(/^\d+$/)?.[0]
    ?? String((e as Error)?.message ?? "").match(/（(\d+)）/)?.[1];
  return code ? `飞书 API 错误 ${code}` : e instanceof Error && e.message.startsWith("进度锚点") ? "进度锚点不可用" : "飞书请求失败（详情未保存，避免泄露消息或凭据）";
}

/** One line per review check of the latest round, then review-lead's ruling. */
async function reviewLines(app: App, runId: string): Promise<string> {
  const r = await getRun(app, runId);
  const plan = r.output.reviewPlan as ReviewPlan | undefined;
  if (!plan) return "";
  const round = (r.input.round as number | undefined) ?? 1;
  const labels = new Map(reviewChecks(app).map((c) => [c.name, c.label]));
  const rows = (await reviewsOf(app, [r.id])).filter((x) => x.round === round);
  const waived = r.output.reviewStage === "done" ? (r.output.reviewWaiver as { checks?: string[] } | undefined)?.checks : null;
  const lines = plan.checks.map((name) => {
    const row = rows.find((x) => x.check_name === name);
    if (!row) return `- ${labels.get(name) ?? name}：${r.output.reviewStage === "checks" ? "评审中" : "未开始"}`;
    const counts = (["blocker", "major", "minor", "nit"] as const).map((s) => [s, row.findings.filter((f) => f.severity === s && f.state !== "rejected" && f.state !== "merged").length] as const).filter(([, n]) => n);
    const verdict = row.verdict === "approved" ? "通过" : row.verdict === "failed" ? (waived?.includes(name) ? "没有完成（本轮已放行）" : "没有完成") : "要求修改";
    return `- ${labels.get(name) ?? name}：${verdict}${counts.length ? `（${counts.map(([s, n]) => `${SEVERITY_LABEL[s]} ${n}`).join("、")}）` : ""}`;
  });
  const lead = r.output.reviewLead as LeadResult | undefined;
  return [`**评审 · ${plan.checks.length} 项**`, ...lines, lead?.by === "lead" ? `负责人：${lead.summary}` : ""].filter(Boolean).join("\n");
}

type RepoCheck = { space: string; diffStat?: string; check: { command: string; code: number; ms?: number } | null };

const seconds = (ms: number) => {
  const s = Math.max(1, Math.round(ms / 1000));
  return s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分${s % 60 ? ` ${s % 60} 秒` : ""}`;
};
/** The last line of `git diff --stat` in words: "51 files changed, 810 insertions(+), 908 deletions(-)" → "51 个文件，+810 −908". */
function sizeText(stat: string | undefined) {
  const last = stat?.trim().split("\n").pop()?.trim() ?? "";
  const files = /(\d+) files? changed/.exec(last)?.[1];
  if (!files) return last;
  const add = /(\d+) insertions?/.exec(last)?.[1];
  const del = /(\d+) deletions?/.exec(last)?.[1];
  return `改了 ${files} 个文件${add ? `，+${add}` : ""}${del ? ` −${del}` : ""}`;
}

/** One short line per repository: whether its check passed, how long it took, how big the change is. The command and its output stay in the run. */
async function checkLines(app: App, repos: RepoCheck[] | undefined): Promise<string> {
  if (!repos?.length) return "";
  return (await seqMap(repos, async (r) => {
    const name = repos.length > 1 ? `${(await findSpace(app, r.space))?.name ?? r.space}：` : "";
    const check = !r.check ? "没有配置检查命令"
      : `检查${r.check.code === 0 ? "通过" : `<font color='red'>没通过</font>（退出码 ${r.check.code}）`}${r.check.ms ? `，用时 ${seconds(r.check.ms)}` : ""}`;
    const size = sizeText(r.diffStat);
    return `${repos.length > 1 ? "- " : ""}${name}${check}${size ? ` · ${size}` : ""}`;
  })).join("\n");
}

const VERDICT_WORD: Record<string, string> = { approved: "通过", "changes-requested": "要求修改", "no-changes": "没有改动", "awaiting-review": "点名评审未完成", failed: "没有完成" };
const RUN_WORD: Record<string, string> = { failed: "失败了", cancelled: "已取消", done: "已结束", queued: "排队中", running: "进行中" };

/** What became of the change after the rounds: pushed, applied, given up. Null while it is still open. */
async function landedText(app: App, rootId: string, branchReview: boolean): Promise<string | null> {
  const out = (await getRun(app, rootId)).output as { appliedAt?: string; discardedAt?: string; settled?: string; pushed?: { branch?: string; head?: string }[] };
  if (out.settled === "pushed-outside") return "你在 omem 外推送了这条分支";
  if (out.discardedAt) return branchReview ? "评审结束，工作区已清理" : "已放弃这次改动";
  if (!out.appliedAt) return null;
  const pushed = (out.pushed ?? []).filter((p) => p.branch);
  return pushed.length ? `已推送到 ${pushed.map((p) => `\`${p.branch}\`${p.head ? `（${p.head.slice(0, 8)}）` : ""}`).join("、")}` : "已应用到本地分支";
}
/** A small sql read of the same, for the delivery checkpoint (the root's output can be large). */
async function landedKey(app: App, rootId: string) {
  return (await one<{ k: string }>(app.db, "select coalesce(json_extract(output,'$.appliedAt'),'') || coalesce(json_extract(output,'$.discardedAt'),'') || coalesce(json_extract(output,'$.settled'),'') k from runs where id = ?", rootId))?.k ?? "";
}

/** The card's title: what the work is, not only that it is one. */
function titleOf(root: Awaited<ReturnType<typeof getRun>>, branchReview: boolean) {
  const name = plainLabel(root.title).replace(/^(交办第 \d+ 轮[：:]|编码交办[：:])\s*/, "").trim();
  return truncate(`${branchReview ? "分支评审" : "编码"}${name ? ` · ${name}` : ""}`, 48);
}
/** The footer: where the process and the change are on the web, and the delegation's id (also how a lost card is found again). */
function footerOf(app: App, chain: CodeChain, latestId: string): CardBlock {
  const link = webBase(app) ? webLink(app, `#/code/${latestId}`) : null;
  return { note: `${link ? `[在网页看过程和改动](${link}) · ` : ""}交办标识：${chain.askRunId}` };
}

/** A delegation driven by tasks (docs/v2/loops/coding/coding-loop.md): how far its tasks are and what waits for the owner. */
const TASK_MARK: Record<string, string> = TASK_STATE_LABEL;
const PAUSED: Record<string, string> = { budget: "暂停：自动推进的轮数用完了，说“继续”再推进", owner: "你暂停了", "not-converging": "暂停：修改没有收敛", paused: "已暂停", polishing: "暂停：需求早已做完，评审还在一轮轮提问题" };
function taskLines(tasks: CodeTask[]) {
  if (!tasks.length) return "";
  const done = tasks.filter((t) => t.state === "done").length;
  const open = tasks.filter((t) => !["done", "wontdo", "reverted"].includes(t.state));
  return [
    `**修改项**：完成 ${done} / ${tasks.length}${tasks.some((t) => t.state === "wontdo" && !isLater(t)) ? `，不做 ${tasks.filter((t) => t.state === "wontdo" && !isLater(t)).length}` : ""}${tasks.some(isLater) ? `，以后再做 ${tasks.filter(isLater).length}` : ""}`,
    ...open.slice(0, 8).map((t) => `- ${taskLabel(t.seq)} ${t.title}（${TASK_MARK[t.state]}${t.attempts ? `，第 ${t.attempts + 1} 次` : ""}）`),
    open.length > 8 ? `- ……另有 ${open.length - 8} 项` : "",
  ].filter(Boolean).join("\n");
}
/** A round back in the queue until a spent quota resets (agents/code-stops.ts quotaPlan), in words; else nothing. */
function quotaWaitText(app: App, latest: Awaited<ReturnType<typeof getRun>>) {
  const until = (latest.output.quotaWait as { until?: string } | undefined)?.until;
  return latest.status === "queued" && until && Date.parse(until) > Date.now() ? `AI 额度用完，${localStamp(until, app.config.timezone, { short: true })} 恢复后自己接着做` : "";
}
async function taskStatus(app: App, rootId: string, latest: Awaited<ReturnType<typeof getRun>>, tasks: CodeTask[]) {
  const w = await workState(app, rootId);
  const owner = tasks.filter((t) => t.state === "owner").length;
  const mine = tasks.filter((t) => t.state === "assistant").length;
  const stage = String(latest.output.reviewStage ?? "");
  if (["queued", "running"].includes(latest.status)) return latest.status === "queued" ? quotaWaitText(app, latest) || "排队中" : stage === "verify" ? "逐项验证中" : stage === "arbitrate" ? "评审负责人裁决异议中" : stage === "plan" ? "评审负责人在定这次评审看什么" : ["checks", "lead"].includes(stage) ? "阶段评审中" : "编码中";
  if (latest.output.verdict === "awaiting-design") return (latest.output.designWait as { by?: string } | undefined)?.by === "assistant" ? "方案写好了，助手在确认" : "方案写好了，等你确认（卡片在下面）";
  if (w.paused) return PAUSED[w.paused] ?? "已暂停";
  if (owner) return `等你决定 ${owner} 项（卡片在下面）${mine ? `，${mine} 项助手在处理` : ""}，其余照常推进`;
  if (mine) return `${mine} 项助手在处理（没有要你决定的）`;
  if (latest.output.verdict === "approved") return "完成，等你确认推送";
  return latest.status !== "done" ? `运行${latest.status}，等你处理` : "已停下";
}

export async function snapshot(app: App, chain: CodeChain) {
  const latest = await getRun(app, chain.lastCodeRunId!);
  // A progress card is rebuilt on every change. Never create a new share just to refresh it.
  const linked = (text: string, runId = latest.id) => resolveCitationsSync(app, text, { runId, directOnly: true, keepLabel: true });
  const root = await getRun(app, chain.rounds[0]);
  const branchReview = !!root.input.branches;
  const othersReview = branchReview && !!(root.input.othersWork ?? root.output.othersWork);
  const title = titleOf(root, branchReview);
  const landed = await landedText(app, root.id, branchReview);
  // Older plan confirmations recorded the phase alone. A retry has its own run; once it ends,
  // a stale queued phase must not keep the card looking active.
  const waiting = ["done", "failed"].includes(latest.status);
  const missing = missingReview(latest);
  const reviewing = waiting && !latest.output.verdict && REVIEWING.includes(String(latest.output.reviewStage)) &&
    ((latest.status === "done" && !missing) || await reviewBusy(app, latest));
  const incomplete = latest.output.verdict === "awaiting-review" || (!latest.output.verdict && missing?.required.length);
  const terminalStatus = landed ?? (waiting && incomplete ? `${VERDICT_WORD["awaiting-review"]}，等你处理` : null);
  const round = branchReview ? "" : ` · 第 ${chain.round} 轮`;
  if (await isTaskWork(app, latest.id)) {
    const rootId = await workRootOf(app, latest.id);
    const live = reviewing || ["queued", "running"].includes(latest.status);
    const approved = latest.status === "done" && latest.output.verdict === "approved";
    // The card shows states and titles only, never commits: the stored tasks, read once, without
    // the Git lookups `listTasks` makes to filter commits (that ran a dozen `spawnSync` per card).
    const tasks = await recordedTasks(app, rootId);
    const lines = await linked(taskLines(tasks));
    const review = await linked(await reviewLines(app, latest.id));
    const status = reviewing ? "阶段评审中" : !live && terminalStatus ? terminalStatus : await taskStatus(app, rootId, latest, tasks);
    const repos = latest.output.repos as RepoCheck[] | undefined;
    const checks = live ? "" : await checkLines(app, repos);
    const blocks: CardBlock[] = [
      { markdown: `**${status}**${round}` },
      ...(lines ? [{ markdown: lines }] : []),
      ...(review ? [{ markdown: review }] : []),
      ...(checks ? [{ markdown: checks }] : []),
      footerOf(app, chain, latest.id),
    ];
    return buildCard({ title, color: live ? "wathet" : approved || landed ? "green" : "orange", blocks });
  }
  const terminal = ["done", "failed", "cancelled"].includes(latest.status) && !reviewing;
  const approved = latest.status === "done" && latest.output.verdict === "approved";
  const stop = latest.output.reviewStop as StopReason | null | undefined;
  const status = terminal && terminalStatus ? terminalStatus
    : reviewing ? "评审中"
    : latest.output.verdict === "awaiting-design" ? "方案写好了，等确认后编码"
    : latest.output.verdict === "awaiting-plan" ? "编码完成，评审计划等你确认"
    // Someone else's branch: the review is for its author, nothing waits for the owner.
    : terminal && othersReview && latest.status === "done" ? approved ? "评审完成：可以合" : "评审完成：意见给作者"
    : terminal && stop && !approved ? `停下来等你决定：${STOP_LABEL[stop]}`
    : terminal
    ? approved ? latest.output.acceptedByOwner ? "完成，你已接受现在的改动" : branchReview ? "评审完成：可以合" : "完成，评审通过"
      : latest.status !== "done" ? `运行${RUN_WORD[latest.status] ?? latest.status}，等你处理`
      : latest.output.verdict === "no-changes" ? "未产生改动，等你处理"
      : branchReview ? "评审完成：要求修改" : `评审要求修改${chain.round >= maxCodeRounds(app, chain) ? "，已到自动推进上限" : ""}，等你处理`
    : latest.status === "queued" ? quotaWaitText(app, latest) || (branchReview ? "排队中" : "已安排下一轮（复用原工作区和编码会话）") : branchReview ? "评审中" : "进行中";
  // The card is the state (round, status, review, result); the process goes in the thinking bubbles.
  const blocks: CardBlock[] = [{ markdown: `**${status}**${round}` }];
  const review = await linked(await reviewLines(app, latest.id));
  if (review) blocks.push({ markdown: review });
  // Runs from before multi-repository delegation only have `check`.
  const repos = (latest.output.repos as RepoCheck[] | undefined) ?? (latest.output.check ? [{ space: "", check: latest.output.check as RepoCheck["check"] }] : undefined);
  const checks = terminal ? await checkLines(app, repos) : "";
  if (checks) blocks.push({ markdown: checks });
  for (const id of chain.rounds.slice(-3)) {
    const r = await getRun(app, id);
    const verdict = String(r.output.verdict ?? "");
    if (r.output.review) blocks.push({ fold: { title: `${branchReview ? "评审意见" : `第 ${r.input.round ?? 1} 轮评审意见`}${verdict ? ` · ${VERDICT_WORD[verdict] ?? verdict}` : ""}`, markdown: truncate(await linked(String(r.output.review), r.id), 2000) } });
  }
  if (chain.rounds.length > 3) blocks.push({ note: `更早 ${chain.rounds.length - 3} 轮评审保存在运行记录中。` });
  if (terminal && !branchReview && latest.output.coderSummary) blocks.push({ fold: { title: "编码说明", markdown: truncate(await linked(String(latest.output.coderSummary)), 2000) } });
  blocks.push(footerOf(app, chain, latest.id));
  return buildCard({ title, color: terminal ? approved || landed ? "green" : "orange" : "wathet", blocks });
}

async function resolveAnchor(app: App, chain: CodeChain): Promise<string> {
  const [chatId, topic] = chain.larkKey!.split("#");
  // A topic id (omt_…) is not a message id. Resolve a real message in that topic.
  if (topic) {
    const res = await larkClient().im.message.list({ params: { container_id_type: "thread", container_id: topic, page_size: 20, sort_type: "ByCreateTimeDesc" } });
    if (res?.code) throw Object.assign(new Error("进度锚点查询失败"), { code: res.code });
    const id = res?.data?.items?.find((m: any) => !m.deleted && m.message_id)?.message_id;
    if (!id) throw new Error("进度锚点不存在");
    return id;
  }
  const t = await getThread(app, chain.conversationId);
  return t.settings.lastMessageId ?? "";
}

/** A review after the coding run (confirmed plan) keeps the card live until it has a verdict. */
const REVIEWING = ["queued", "checks", "lead", "verify", "plan"];
function checkpointOf(id: string, status: string, verdict: unknown, stage: unknown, landed = "") {
  const reviewing = REVIEWING.includes(String(stage ?? ""));
  // `landed`: pushed, applied or given up after the last round; the card says so (it kept “等你确认推送” after a push).
  return `${id}:${["done", "failed", "cancelled"].includes(status) && !reviewing ? `${status}:${verdict ?? ""}${landed ? `:${landed}` : ""}` : "active"}`;
}
/**
 * The latest round's state without loading it: a coding run's output holds its reviews and can be a
 * megabyte, and this is read on every event of a running round.
 */
async function latestHead(app: App, id: string) {
  const r = await one<{ status: string; verdict: string | null; stage: string | null }>(app.db,
    "select status, json_extract(output,'$.verdict') verdict, json_extract(output,'$.reviewStage') stage from runs where id = ?", id);
  if (!r) throw new Error(`运行记录不存在：${id}`);
  return r;
}

/** The card goes through the bot of the conversation the coding was asked in (lark.bots). */
async function deliver(app: App, askId: string) {
  const conv = (await chainAt(app, askId))?.conversationId;
  const channel = conv ? (await one<{ channel: string }>(app.db, "select channel from conversations where id = ?", conv))?.channel : undefined;
  return withBot(botOfChannel(channel), () => deliverAs(app, askId));
}

/** What one delivery attempt came to; `recover` stops polling a waiting chain whose card is `unchanged`. */
type Outcome = "none" | "held" | "throttled" | "unchanged" | "sent" | "failed";

async function deliverAs(app: App, askId: string): Promise<Outcome> {
  let chain = await chainAt(app, askId);
  if (!chain?.larkKey) return "none";
  const larkKey = chain.larkKey;
  const chatId = larkKey.split("#")[0];
  if (await larkOutputRecalled(app, askId)) return "held";
  let d = await deliveryAt(app, askId);
  const latest = await latestHead(app, chain.lastCodeRunId!);
  const checkpoint = checkpointOf(chain.lastCodeRunId!, latest.status, latest.verdict, latest.stage, await landedKey(app, chain.rounds[0]));
  if (d.checkpoint !== checkpoint) d = { ...d, checkpoint, attempts: 0, nextAttemptAt: undefined };
  // Whether to send at all comes before the card: building it reads the run, tasks and reviews.
  if (d.attempts >= MAX_ATTEMPTS || (d.nextAttemptAt ?? 0) > Date.now() || (d.leaseUntil ?? 0) > Date.now()) return "held";
  if (checkpoint.endsWith(":active") && d.sentAt && Date.now() - d.sentAt < 3000) {
    trailing(app, askId, d.sentAt + 3000 - Date.now());
    return "throttled";
  }
  const card = await snapshot(app, chain);
  const fingerprint = hash(JSON.stringify(card));
  if (d.delivered === fingerprint) return "unchanged";
  // Atomic lease shared by server/CLI, survives process death. Network calls are bounded by SDK.
  const claimed = (await run(app.db, `update runs set output=json_set(output,'$.codeProgress.leaseUntil',?) where id=? and coalesce(json_extract(output,'$.codeProgress.leaseUntil'),0) <= ?`, Date.now() + 120000, askId, Date.now())).changes;
  if (!claimed) return "held";
  d = { ...d, status: "pending", attempts: d.attempts + 1, leaseUntil: Date.now() + 120000 };
  await saveDelivery(app, askId, d);
  try {
    // A process may die after the API accepted creation but before messageId was saved.
    // Reconcile by our stable card marker before another create, in addition to API UUID dedup.
    if (!chain.larkMessageId && d.operation === "create") {
      const [chatId, topic] = larkKey.split("#");
      const res = await larkClient().im.message.list({ params: {
        container_id_type: topic ? "thread" : "chat", container_id: topic ?? chatId,
        start_time: String(Math.floor(Date.parse((await getRun(app, askId)).createdAt) / 1000)),
        sort_type: "ByCreateTimeDesc", page_size: 50,
        ...(d.reconciliationPageToken ? { page_token: d.reconciliationPageToken } : {}),
      } });
      if (res?.code) throw Object.assign(new Error("查询已有进度卡片失败"), { code: res.code });
      const found = res?.data?.items?.find((m: any) => !m.deleted && m.msg_type === "interactive" && m.sender?.sender_type === "app" && String(m.body?.content ?? "").includes(chain!.askRunId));
      if (found?.message_id) {
        d.reconciliationPageToken = undefined;
        chain = { ...(await chainAt(app, askId))!, larkMessageId: found.message_id };
        await saveCodeChain(app, chain, askId, ...chain.rounds);
      } else if (res?.data?.has_more) {
        // Continue the bounded scan on the next retry, including after restart.
        d.reconciliationPageToken = res.data.page_token;
        throw new Error("已有卡片查询未完成");
      } else d.reconciliationPageToken = undefined;
    }
    if (!chain.larkMessageId) {
      d.operation = "anchor";
      d.anchor ||= await resolveAnchor(app, chain);
      d.operation = "create";
      await saveDelivery(app, askId, d);
      const uuid = hash(d.cardGeneration ? `omem-code:${askId}:${d.cardGeneration}` : `omem-code:${askId}`);
      // Private chats cannot start topics. Resolve chat kind before sending rather than
      // retrying arbitrary API errors as a message in a different conversation.
      if (!larkKey.includes("#") && d.anchor && d.ordinaryReply === undefined) {
        const info = await larkClient().im.chat.get({ path: { chat_id: larkKey } });
        if (info?.code) throw Object.assign(new Error("飞书会话查询失败"), { code: info.code });
        d.ordinaryReply = info?.data?.chat_mode === "p2p";
        await saveDelivery(app, askId, d);
      }
      const sent = await sendLark({ chatId, runId: askId, uuid, purpose: "progress", ...(d.anchor ? { replyTo: d.anchor, inThread: !d.ordinaryReply, onReplyGone: "fail" } : {}) }, { card });
      if (!sent.messageId) throw new Error("飞书返回缺少消息 ID");
      chain = { ...(await chainAt(app, askId))!, larkMessageId: sent.messageId, larkKey: !larkKey.includes("#") && sent.threadId ? `${larkKey}#${sent.threadId}` : larkKey };
      await saveCodeChain(app, chain, askId, ...chain.rounds);
    } else {
      d.operation = "update";
      await saveDelivery(app, askId, d);
      await updateLarkCard(chain.larkMessageId, card);
    }
    await saveDelivery(app, askId, { ...d, status: "sent", sentAt: Date.now(), attempts: 0, delivered: fingerprint, error: undefined, leaseUntil: 0, nextAttemptAt: undefined });
    return "sent";
  } catch (e) {
    const apiCode = String((e as any)?.response?.data?.code ?? (e as any)?.code ?? String((e as Error)?.message).match(/（(\d+)）/)?.[1] ?? "");
    if (d.operation === "create" && apiCode && larkKey.includes("#")) d.anchor = undefined;
    // Only confirmed disappearance permits replacement; permissions, throttling and
    // transport failures must keep the existing ID. A new UUID generation is needed
    // because Feishu may still deduplicate the UUID of the deleted card.
    // https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/patch
    if (d.operation === "update" && (apiCode === "230011" || (e as any)?.response?.status === 404)) {
      const fresh = (await chainAt(app, askId))!;
      if (fresh.larkMessageId === chain.larkMessageId) {
        await saveCodeChain(app, { ...fresh, larkMessageId: null }, askId, ...fresh.rounds);
        d = { ...d, cardGeneration: (d.cardGeneration ?? 0) + 1, delivered: undefined, sentAt: undefined,
          operation: "create", anchor: undefined, reconciliationPageToken: undefined };
      }
    }
    await saveDelivery(app, askId, { ...d, status: "failed", error: safeError(e), leaseUntil: 0, nextAttemptAt: Date.now() + Math.min(60000, 3000 * 2 ** (d.attempts - 1)) });
    return "failed";
  }
}

/**
 * An update that came within 3 seconds of the last one is held back; without this it waited for
 * the next poll, which no longer looks at a chain nothing runs for (a review in progress, an ask).
 */
const trailers = new WeakMap<App, Map<string, NodeJS.Timeout>>();
function trailing(app: App, askId: string, ms: number) {
  let map = trailers.get(app);
  if (!map) trailers.set(app, map = new Map());
  if (map.has(askId)) return;
  const t = setTimeout(() => {
    map!.delete(askId);
    void dbAfter(() => flushCodeProgress(app, askId)).catch(() => {});
  }, Math.max(50, ms));
  t.unref();
  map.set(askId, t);
}

/** Explicit start is also the recovery entry point; no states.has barrier. */
export function startCodeProgress(app: App, chain: CodeChain): Promise<Outcome> | undefined {
  if (!chain.larkKey) return;
  const task = flushCodeProgress(app, chain.askRunId);
  void task.catch((e) => console.warn("[omem] 编码进度恢复失败", (e as Error).name));
  return task;
}
export async function flushCodeProgress(app: App, askId: string): Promise<Outcome> {
  let map = workers.get(app);
  if (!map) workers.set(app, map = new Map());
  const active = map.get(askId);
  if (active) return active;
  const task = dbTurn(() => deliver(app, askId)).finally(() => { map!.delete(askId); touch(app, askId); });
  map.set(askId, task);
  return task;
}

/** Delegations something happened to since the last poll: it reads them again (registerCodeProgress). */
const touched = new WeakMap<App, Set<string>>();
function touch(app: App, askId: string) {
  touched.get(app)?.add(askId);
}

/** Retry an exhausted outbox on explicit request, without starting another coding round. */
export async function retryCodeProgress(app: App, askId: string) {
  const d = await deliveryAt(app, askId);
  await saveDelivery(app, askId, { ...d, attempts: 0, nextAttemptAt: undefined, delivered: undefined, sentAt: undefined });
  await flushCodeProgress(app, askId);
  return deliveryAt(app, askId);
}

/**
 * One row per delegation, read in one query: what the poll decides on without loading the runs.
 * The key built from it changes whenever anything the card or the handoff depends on changes.
 */
type ChainRow = {
  id: string; chain: string; progress: string | null; last: string | null; status: string | null; verdict: string | null; stage: string | null;
  result: string | null; handed: number | null; stopped: number | null; size: number | null; root_size: number | null; tasks: string | null; landed: string | null;
};
const ROWS = `select a.id, json_extract(a.output,'$.codeChain') chain, json_extract(a.output,'$.codeProgress') progress,
  l.id last, l.status, json_extract(l.output,'$.verdict') verdict, json_extract(l.output,'$.reviewStage') stage,
  json_extract(l.output,'$.codeResultMessageId') result, json_extract(l.output,'$.codeResultHandedOff') handed,
  json_extract(l.output,'$.stoppedByOwner') stopped, length(l.output) size,
  (select length(output) from runs w where w.id = coalesce(json_extract(l.input,'$.continueFrom'), l.id)) root_size,
  (select group_concat(seq || ':' || state || ':' || attempts, ',') from code_tasks where work_id = coalesce(json_extract(l.input,'$.continueFrom'), l.id)) tasks,
  (select coalesce(json_extract(output,'$.appliedAt'),'') || coalesce(json_extract(output,'$.discardedAt'),'') || coalesce(json_extract(output,'$.settled'),'') from runs w where w.id = json_extract(a.output,'$.codeChain.rounds[0]')) landed
  from runs a left join runs l on l.id = json_extract(a.output,'$.codeChain.lastCodeRunId')
  where a.kind='ask' and json_extract(a.output,'$.codeChain.askRunId')=a.id`;
const TERMINAL = ["done", "failed", "cancelled"];
/**
 * Every delegation is read again this often (about 50 ms with 127 delegations and 3,700 asks): what
 * changed without an event in this process (the command line sharing the library) is caught here.
 */
const FULL_SCAN_MS = 5 * 60_000;
/** Handoff bookkeeping that made no progress is tried again after 3 s, 6 s, … at most every 10 minutes, 12 times per state. */
const SETTLE_TRIES = 12;
const settleDelay = (tries: number) => Math.min(600_000, 3000 * 2 ** Math.max(0, tries - 1));

/** The handoff (code-chain.ts settleCodeChain, then waking the assistant) still has something to do. */
function settlePending(row: ChainRow, chain: CodeChain) {
  if (!row.status || !TERMINAL.includes(row.status)) return false;
  if (row.status === "done" && row.verdict === "awaiting-design") return false;
  if (row.status === "done" && row.verdict === "awaiting-plan") return chain.waitReason !== "plan" || !chain.awaitingUser;
  if (row.status !== "cancelled" && row.verdict === "awaiting-review") return chain.waitReason !== "review" || !chain.awaitingUser;
  if (!row.result) return true;
  return !row.handed && !row.stopped;
}

/**
 * Per delegation, what the poll last saw: the state's key, whether its card was found current at
 * it (`quiet`), and the handoff's retry clock. All reset when the key changes.
 */
type Seen = { key: string; quiet: boolean; settleTries: number; settleAt: number };

/**
 * The timer only does what nothing else will: deliveries due for another try, a lease that ran
 * out, a running round's card (also refreshed by its events), handoffs to retry, and everything
 * once after a restart. A delegation with nothing to do (card delivered or out of attempts, waiting
 * for the owner with nothing running, asked on the web page) costs nothing until an event about it
 * (its runs, its tasks) or the periodic full read.
 */
export async function registerCodeProgress(app: App) {
  if (registered.has(app)) return;
  registered.add(app);
  const seen = new Map<string, Seen>();
  // Delegations to read on the next poll: those still with something to do, and those touched since.
  const watch = new Set<string>();
  const dirty = new Set<string>();
  touched.set(app, dirty);
  let lastFull = 0;

  /** Handle one delegation; true when it needs the next poll too. */
  const step = async (row: ChainRow, now: number, initial: boolean): Promise<boolean> => {
    const chain = JSON.parse(row.chain) as CodeChain;
    if (!row.status) {
      if (initial) console.warn(`[omem] 编码进度链恢复失败 ${row.id}：最近一轮的运行不存在`);
      return false;
    }
    const key = JSON.stringify([row.last, row.status, row.verdict, row.stage, row.result, row.handed, row.stopped, row.size, row.root_size, row.tasks, row.landed,
      chain.larkKey, chain.larkMessageId, chain.awaitingUser, chain.waitReason, row.progress]);
    let st = seen.get(row.id);
    if (!st || st.key !== key) seen.set(row.id, st = { key, quiet: false, settleTries: 0, settleAt: 0 });
    // Existing successful historical cards need no replay. Unresolved delegations
    // and outbox records (including terminal update failures) must recover.
    if (!row.progress && row.status === "done" && row.verdict === "approved") return false;
    let d: Delivery = row.progress ? JSON.parse(row.progress) : { status: "pending", attempts: 0 };
    // Give a never-created card one finite budget on startup, not on every poll.
    if (initial && chain.larkKey && !chain.larkMessageId && d.operation === "create" && d.attempts >= MAX_ATTEMPTS) {
      d = { ...d, attempts: 0, nextAttemptAt: undefined };
      await saveDelivery(app, row.id, d);
    }
    let again = false;
    // Retry failed handoff bookkeeping even if the final card was delivered; once it is done,
    // or keeps doing nothing, it is not run again until the state changes.
    if (settlePending(row, chain) && st.settleTries < SETTLE_TRIES) {
      if (now >= st.settleAt) {
        st.settleTries++;
        st.settleAt = now + settleDelay(st.settleTries);
        await trySettleCodeChain(app, row.last!);
      }
      again = true;
    }
    if (!chain.larkKey) return again;
    const running = ["queued", "running"].includes(row.status);
    const checkpoint = checkpointOf(row.last!, row.status, row.verdict, row.stage, row.landed ?? "");
    if (d.checkpoint === checkpoint) {
      // Delivered for good, or out of attempts (until the state changes or the owner says retry).
      if ((d.status === "sent" && !checkpoint.endsWith(":active")) || d.attempts >= MAX_ATTEMPTS) return again || running;
      // Not due yet, or another process is sending it.
      if ((d.nextAttemptAt ?? 0) > now || (d.leaseUntil ?? 0) > now) return true;
    }
    // Nothing runs for it (a review plan waiting for the owner, a review whose own runs report
    // through events): its card was found current at this state, so it waits for a change.
    if (st.quiet && !running) return again;
    const task = startCodeProgress(app, chain);
    const at = st;
    if (task && !running) void task.then((outcome) => { if (outcome === "unchanged" && seen.get(row.id) === at) at.quiet = true; }, () => {});
    return true;
  };

  const recover = async (initial = false) => {
    const now = Date.now();
    const full = initial || now - lastFull >= FULL_SCAN_MS;
    if (!full && !watch.size && !dirty.size) return;
    await syncSpan(full ? "定时：编码进度卡片（全部交办）" : "定时：编码进度卡片", async () => {
      mark("定时：编码进度卡片");
      const ids = [...new Set([...watch, ...dirty])];
      dirty.clear();
      let rows: ChainRow[];
      try {
        rows = full ? await all<ChainRow>(app.db, ROWS) : await all<ChainRow>(app.db, `${ROWS} and a.id in (select value from json_each(?))`, JSON.stringify(ids));
      } catch (error) {
        console.warn(`[omem] 编码进度恢复扫描失败：${error instanceof Error ? error.name : "Error"}`);
        return;
      }
      if (full) {
        lastFull = now;
        const live = new Set(rows.map((r) => r.id));
        for (const id of seen.keys()) if (!live.has(id)) seen.delete(id);
      }
      watch.clear();
      for (const row of rows) {
        try {
          if (await step(row, now, initial)) watch.add(row.id);
        } catch (error) {
          console.warn(`[omem] 编码进度链恢复失败 ${row.id}：${error instanceof Error ? error.name : "Error"}`);
        }
      }
    });
  };
  const listener = (e: any) => dbTurnAtFirstQuery(async () => {
    if (e.type === "changed" && e.entity === "code-task" && typeof e.id === "string") {
      // A task changed (the owner decided one, the assistant settled one): its delegation's card may show it.
      const ask = (await one<{ ask: string | null }>(app.db, "select json_extract(output,'$.codeChain.askRunId') ask from runs where id = ?", e.id))?.ask;
      if (ask) dirty.add(ask);
      return;
    }
    if (!["run", "run-event"].includes(e.type) || !e.runId) return;
    try {
      // Every event of every run passes here: the kind first, from one indexed row, before loading anything.
      const head = await one<{ kind: string; status: string; codeRunId: string | null }>(app.db, "select kind, status, json_extract(input,'$.codeRunId') codeRunId from runs where id = ?", e.runId);
      if (!head || (head.kind !== "code" && !(head.kind === "review" && head.codeRunId))) return;
      mark("事件：编码进度卡片");
      // A review run works on a coding run: the card belongs to that one.
      const codeRunId = head.kind === "review" ? head.codeRunId! : e.runId;
      if (TERMINAL.includes(head.status)) await trySettleCodeChain(app, codeRunId);
      const saved = (await one<{ chain: string | null }>(app.db, "select json_extract(output,'$.codeChain') chain from runs where id = ?", codeRunId))?.chain;
      if (!saved) return;
      const chain = JSON.parse(saved) as CodeChain;
      dirty.add(chain.askRunId);
      await dbStart(() => startCodeProgress(app, chain));
    } catch (error) {
      console.warn(`[omem] 编码进度事件处理失败 ${e.runId}：${error instanceof Error ? error.name : "Error"}`);
    }
  });
  app.events.on("event", listener);
  await recover(true);
  const timer = setInterval(oneAtATime(recover), 3000);
  timer.unref();
  return () => {
    clearInterval(timer);
    app.events.off("event", listener);
    registered.delete(app);
    touched.delete(app);
    for (const t of trailers.get(app)?.values() ?? []) clearTimeout(t);
    trailers.delete(app);
  };
}

export { settleCodeChain } from "../../../../loops/coding/tasks/code-chain.ts";
