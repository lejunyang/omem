import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { HttpError, truncate, webLink } from "../../../core/util.ts";
import { getRun, runUser, type Run } from "../../../kernel/agent/run/runs.ts";
import { getAsk, type Ask } from "../../../kernel/asks/asks.ts";
import { canReadRun } from "../../../kernel/identity/permissions.ts";
import { extensions } from "../../../kernel/modules/extension-points.ts";
import { getItem, isClosed, type Item } from "../../../context/items/store.ts";
import type { FlowStage } from "../definitions.ts";
import { latestCodeWork } from "../objects.ts";
import { drivenStage } from "../ports/ledger-ports.ts";
import { itemStages, itemFlow, type ItemFlow, type StageRow } from "../store.ts";
import { stageCard, stageCardActions, type StageCard } from "./card.ts";
import { canResumeStage } from "./retry.ts";

type RunBlocker = { active?: boolean; askId?: string; message: string; link?: { text: string; path: string } };
declare module "../../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints {
    /** A module can describe what currently stops one of its runs. Its question still owns every decision. */
    runBlocker: (app: App, work: Run) => Promise<RunBlocker | undefined>;
    /** Give the original question the stage's context before its first delivery. */
    flowQuestionCard: (app: App, work: Run, recipient: string, action: string, problem: string) => Promise<StageCard | undefined>;
  }
}

export type Dependency = { carrier: string; run: string; question?: string };
const live = (r: Run) => r.status === "queued" || r.status === "running";
const refId = (ref: string) => ref.replace(/^(?:run|code-work):/, "");
const unavailable = () => new HttpError(409, "只能等本阶段发起的运行或它正在等的提问。请核对本轮依据。");

/** Match the actor, attempt, item, flow instance and round. A pasted run id or a link never establishes a relationship. */
async function carrierFor(app: App, item: Item, f: ItemFlow, s: StageRow) {
  if (!s.control.runId || s.by !== s.control.runId || f.endedAt || isClosed(item.status) || f.itemId !== item.id) return;
  const parent = await getRun(app, s.control.runId);
  const input = parent.input;
  if (parent.kind !== "flow-stage" || input.stageId !== s.id || await runUser(app, parent.id) !== item.userId) return;
  const target = Array.isArray(input.items) ? input.items.find(t => t.itemId === item.id) : input;
  if (!target || target.itemId !== item.id || (target.flowId ?? input.flowId) !== f.id ||
    target.flowStartedAt !== f.startedAt || target.round !== f.round || s.round !== f.round) return;
  return parent;
}

async function related(app: App, item: Item, carrier: Run, job: Run) {
  return job.parentId === carrier.id && (!job.input.itemId || job.input.itemId === item.id) &&
    (!Array.isArray(carrier.input.items) || job.input.itemId === item.id) &&
    await runUser(app, job.id) === item.userId && await canReadRun(app, item.userId, job.id);
}

export async function flowQuestionCard(app: App, job: Run, recipient: string, action: string, problem: string) {
  const parent = job.parentId ? await getRun(app, job.parentId) : undefined;
  const id = job.input.itemId ?? parent?.input.itemId;
  if (typeof id !== "string") return;
  const f = await itemFlow(app, id);
  if (!f || f.endedAt) return;
  const item = await getItem(app, id);
  if (recipient !== item.userId || isClosed(item.status) || await runUser(app, job.id) !== recipient || !await canReadRun(app, recipient, job.id)) return;
  const rows = (await itemStages(app, id)).filter(s => ["doing", "blocked"].includes(s.state) && !s.control.upstream && !s.control.gateReview);
  let stage = parent?.kind === "flow-stage" ? rows.find(s => s.control.runId === parent.id) : undefined;
  if (stage && parent && ((await carrierFor(app, item, f, stage))?.id !== parent.id || !await related(app, item, parent, job))) return;
  if (!stage && rows.some(s => s.by?.startsWith("code-work:"))) {
    const work = await latestCodeWork(app, item);
    if (work?.item?.id === item.id && (work.latestId === job.id || work.latestId === parent?.id && job.input.codeRunId === parent.id))
      stage = rows.find(s => s.by === `code-work:${work.rootId}` && s.round === f.round);
  }
  const d = stage && f.definition.stages.find(def => def.id === stage.id);
  if (!d) return;
  return { ...stageCard(app, item, d, "blocked", {
    problem, evidence: `[查看原运行](${webLink(app, `#/runs/${job.id}`)})`,
  }), title: `「${d.name}」${action}`, linked: true };
}

async function questions(app: App, job: Run) {
  let blocker: RunBlocker | undefined;
  for (const provider of extensions("runBlocker")) {
    blocker = await provider(app, job);
    if (blocker) break;
  }
  const rows = await all<{ id: string }>(app.db, "select id from asks where run_id=? and status='pending' and kind!='suggestion' order by created_at desc limit 10", job.id);
  const ids = new Set([...(blocker?.askId ? [blocker.askId] : []), ...rows.map(r => r.id)]);
  const pending: Ask[] = [];
  for (const id of ids) {
    const ask = await getAsk(app, id);
    if (ask.status !== "pending" || ask.handler?.startsWith("flow-") || ask.steps) continue;
    // A delivery decision belongs to the following step. It cannot delay the result of the review itself.
    if (ask.handler === "review-done" || ask.handler === "review-escalation") continue;
    pending.push(ask);
  }
  return { pending, blocker };
}

/** Bind only a unique, proven source. An ordinary external decision or a choice keeps its own stage card. */
export async function dependencyFor(app: App, item: Item, f: ItemFlow, d: FlowStage, s: StageRow, waitFor?: string) {
  if (!canResumeStage(d, s) || drivenStage(d) || s.control.choices?.length || s.control.externalRetry || s.assignee) {
    if (waitFor) throw unavailable();
    return;
  }
  const parent = await carrierFor(app, item, f, s);
  if (!parent) {
    if (waitFor) throw unavailable();
    return;
  }
  const refs = new Set(s.evidence.map(refId));
  const children = await all<{ id: string }>(app.db, `select id from runs where parent_id=? and
    (status in ('queued','running') or (status='failed' and exists (select 1 from asks where run_id=runs.id and status='pending')))
    order by created_at desc`, parent.id);
  const matches: Dependency[] = [];
  for (const { id } of [parent, ...children]) {
    const job = id === parent.id ? parent : await getRun(app, id);
    if (id !== parent.id && !await related(app, item, parent, job)) continue;
    const { pending, blocker } = await questions(app, job);
    if (id !== parent.id && !live(job) && !pending.length && !blocker) continue;
    const request = pending.find(a => a.id === waitFor);
    if (waitFor) {
      if (request && request.userId !== item.userId) throw unavailable();
      if (request || waitFor === id && id !== parent.id) return { carrier: parent.id, run: id, ...(id === parent.id && { question: request!.id }) };
      continue;
    }
    if (id === parent.id) {
      if (pending.length === 1 && pending[0].userId === item.userId) matches.push({ carrier: id, run: id, question: pending[0].id });
    } else if ((refs.has(id) || !refs.size && children.length === 1) && (pending.length || blocker))
      matches.push({ carrier: parent.id, run: id });
  }
  if (waitFor) throw unavailable();
  return matches.length === 1 ? matches[0] : undefined;
}

export async function dependencyState(app: App, item: Item, f: ItemFlow, s: StageRow, link: Dependency) {
  const parent = await carrierFor(app, item, f, s);
  if (!parent || parent.id !== link.carrier) return;
  const job = link.run === parent.id ? parent : await getRun(app, link.run);
  if (job.id !== parent.id && !await related(app, item, parent, job)) return;
  const { pending, blocker } = await questions(app, job);
  const question = link.question && job.id === parent.id ? await getAsk(app, link.question) : undefined;
  if (question && (question.runId !== parent.id || question.userId !== item.userId)) return;
  const unsettled = blocker?.active || pending.length > 0;
  const stopped = job.status === "cancelled" || job.status === "failed" && !unsettled ||
    question?.status === "cancelled" || question?.approved === false;
  const done = !unsettled && (question ? question.status === "answered" : job.status === "done");
  return { parent, ...actionView(item, job, pending, blocker), stopped, done, question };
}

function actionView(item: Item, job: Run, pending: Ask[], blocker?: RunBlocker) {
  const actionable = pending.filter(a => a.userId === item.userId);
  const waiting = actionable.length ? "等你处理原申请" : pending.length ? "等有权限的人处理原申请" :
    blocker?.link ? "原运行需要处理" : "等待原运行返回结果";
  return { job, pending, actionable, blocker, waiting };
}

/** Projection for the item owner. Never copy a private question or its identifier into the item's shared evidence. */
export async function dependencyCard(app: App, item: Item, f: ItemFlow, d: FlowStage, s: StageRow, link: Dependency) {
  const view = await dependencyState(app, item, f, s, link);
  if (!view) return;
  return actionCard(app, item, d, view);
}

/** A stage following a live object also needs the decisions from that object, even if its launching stage already finished. */
export async function objectActionCard(app: App, item: Item, d: FlowStage, s: StageRow) {
  if (!(s.state === "doing" || s.state === "blocked") || !s.by?.startsWith("code-work:") || s.askId ||
    s.control.gateReview || s.control.question || s.control.upstream || s.control.budgetExceeded || s.control.choices?.length) return;
  const work = await latestCodeWork(app, item);
  if (!work || work.item?.id !== item.id || s.by !== `code-work:${work.rootId}` || !await canReadRun(app, item.userId, work.latestId)) return;
  const job = await getRun(app, work.latestId);
  if (await runUser(app, job.id) !== item.userId) return;
  const { pending, blocker } = await questions(app, job);
  if (!pending.length && !blocker?.link) return;
  return actionCard(app, item, d, actionView(item, job, pending, blocker));
}

function actionCard(app: App, item: Item, d: FlowStage, view: ReturnType<typeof actionView> & { stopped?: boolean; done?: boolean }) {
  const { job, actionable, pending, blocker } = view;
  const native = actionable.length === 1 ? actionable[0] : undefined;
  // Forms, approvals, delegated decisions and specialised cards use their own checked UI.
  if (native?.kind === "question" && !native.ui?.fields?.length) {
    if (native.stageCard?.linked) {
      const card = stageCard(app, item, d, "blocked", {});
      return { ...native.stageCard, flowUrl: card.flowUrl, discussUrl: card.discussUrl,
        title: native.stageCard.title.replace(/^「.+?」/, () => `「${d.name}」`), ...stageCardActions(native), askId: native.id };
    }
    if (!native.handler && !native.askedBy && !native.ui && !native.answerers && (native.options.length || native.allowText)) {
      const own = stageCard(app, item, d, "blocked", { problem: native.question });
      return { ...own, linked: true, title: `「${d.name}」等你回答`, ...stageCardActions(native),
        textAction: native.allowText ? "提交回答" : undefined, askId: native.id };
    }
  }
  const links = actionable.map((a, i) => ({
    label: (a.ui?.head?.title ?? (a.kind === "approval" ? "查看并审批" : "处理原申请")) + (actionable.length > 1 ? `（${i + 1}）` : ""),
    url: webLink(app, `#/ui/${a.id}`),
  }));
  if (blocker?.link && !pending.length) links.push({ label: blocker.link.text, url: webLink(app, blocker.link.path) });
  const summary = actionable.map((a, i) => (actionable.length > 1 ? `${i + 1}. ` : "") + truncate(a.question, actionable.length > 1 ? 100 : 500));
  const message = pending.length ? actionable.length ? [...summary, "在原申请中处理，流程会跟进结果。"].join("\n\n") : blocker?.message ?? "已交给有权限的人处理，当前账号无需操作。" :
    view.stopped ? "原运行已停止，请查看失败原因。" : view.done ? "已收到结果，正在核对。" : blocker?.message ?? "原运行正在执行，返回结果后流程会继续核对。";
  const active = !pending.length && !blocker?.link && !view.stopped;
  const card = stageCard(app, item, d, "blocked", {
    ...(active ? { current: message } : { problem: message }),
    evidence: `[查看原运行](${webLink(app, `#/runs/${job.id}`)})`,
  });
  return { ...card, title: `「${d.name}」${view.waiting}`, linked: true, links, options: [], textAction: undefined, askId: null };
}
