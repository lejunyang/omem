import type { App } from "../../../core/app.ts";
import { HttpError, now, sha256, stableJson, truncate, webLink } from "../../../core/util.ts";
import { createAsk, getAsk, registerAskHandler, type Ask } from "../../../kernel/asks/asks.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { requireContextOpen } from "../../../kernel/modules/context-classes.ts";
import { itemAccess } from "../../../context/items/access.ts";
import { roleHolder } from "../../../context/items/tracking/roles.ts";
import { getItem, isClosed, type Item } from "../../../context/items/store.ts";
import type { FlowStage } from "../definitions.ts";
import { assigneeFor, type Assignee } from "../people.ts";
import { itemActionAllowed, requireItemAction } from "../requests/policy.ts";
import { noteAcceptance } from "../requests/finish.ts";
import { atomic, changeStage, getStage, itemFlow, itemStages, type Acceptance, type ItemFlow, type StageRow } from "../store.ts";
import { definition, host, resetStreak, running, serial, withdraw } from "./state.ts";
import { unmetNeed } from "../prerequisites.ts";

const HANDLER = "request-acceptance";
const stale = () => new HttpError(409, "本轮交付、验收人或依据已变化，请重新核实并指派");

/** Restrict a decision to this attempt and its transitive prerequisites. Unrelated work may continue. */
async function snapshot(app: App, item: Item, f: ItemFlow, d: FlowStage) {
  const needs = new Set(d.needs);
  for (const id of needs) for (const parent of definition(f, id).needs) needs.add(parent);
  const rows = await itemStages(app, item.id);
  if (unmetNeed(f.definition.stages, d.needs, rows)) throw stale();
  const upstream = rows.filter(s => needs.has(s.id)).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const makers = new Set([item.userId]);
  for (const r of upstream) if (r.by?.startsWith("person:") && !definition(f, r.id).acceptance) makers.add(r.by.slice(7));
  const basis = sha256(stableJson({ id: item.id, space: item.spaceId, owner: item.userId, title: item.title,
    scope: item.detail, due: item.dueAt, refs: item.sourceRefs, flow: f.id, start: f.startedAt, round: f.round, stage: d,
    upstream: upstream.map(({ id, state, attempt, round, doneAt, by, evidence, note }) => ({ id, state, attempt, round, doneAt, by, evidence, note })) }));
  return { basis, makers };
}

/** A late receipt cannot describe the preceding version after the assignment or scope changes. */
export async function currentDecision(app: App, item: Item, stageId: string, decision: string) {
  const f = await itemFlow(app, item.id);
  const d = f?.definition.stages.find(stage => stage.id === stageId);
  if (!d?.acceptance || !f) return false;
  const row = await getStage(app, item.id, d.id);
  const a = row.control.acceptance;
  if (!a || row.round !== f.round || a.decision !== decision) return false;
  try { return a.basis === (await snapshot(app, item, f, d)).basis; }
  catch (e) { if (e instanceof HttpError) return false; throw e; }
}

async function independent(app: App, item: Item, user: string, makers: Set<string>): Promise<Assignee> {
  const who = await assigneeFor(app, user, item);
  if (makers.has(who.id)) throw new HttpError(409, "独立验收人不能是事项主人或本次上游工作承担人");
  if (!await can(app, who.id, "flows.view", item.spaceId)) throw new HttpError(403, "验收人需要查看本次流程的权限");
  return who;
}

async function suggest(app: App, role: string | undefined, item: Item, makers: Set<string>) {
  if (!role) return;
  const { userId } = await roleHolder(app, item.spaceId, role);
  if (!userId) return;
  try { return await independent(app, item, userId, makers); }
  catch (e) { if (!(e instanceof HttpError)) throw e; }
}

async function stillAvailable(app: App, item: Item, s: StageRow, makers: Set<string>) {
  const a = s.control.acceptance;
  if (!a || !s.askId || (await getAsk(app, s.askId)).status !== "pending") return false;
  if (a.status === "assign") return true;
  if (!a.reviewer || a.reviewer !== s.assignee) return false;
  try { return (await independent(app, item, a.reviewer, makers)).id === a.reviewer; }
  catch (e) { if (e instanceof HttpError) return false; throw e; }
}

export async function advanceAcceptance(app: App, item: Item, f: ItemFlow, d: FlowStage, s: StageRow, waiting: boolean) {
  if (s.state === "done" || s.control.acceptance?.status === "failed") return false;
  if (waiting) {
    if (!s.askId) return false;
    await withdraw(app, s);
    await changeStage(app, item.id, d.id, "pending", { askId: null, waitingOn: null, control: {} }, host, "等上游重新交付");
    return true;
  }
  const snap = await snapshot(app, item, f, d);
  const allowed = await itemActionAllowed(app, item) && await itemAccess(app, item.userId, item, "flow");
  if (allowed && s.control.acceptance?.basis === snap.basis && await stillAvailable(app, item, s, snap.makers)) return false;
  if (!allowed && s.state === "blocked" && !s.askId) return false;
  return atomic(app, async () => {
    await withdraw(app, s);
    if (!allowed) {
      await changeStage(app, item.id, d.id, "blocked", { askId: null, assignee: null, waitingOn: "owner", control: {} }, host, "办理授权已变化，请核对受理设置和指派权限");
      return true;
    }
    const fresh = await getItem(app, item.id);
    if (isClosed(fresh.status) || !await itemAccess(app, fresh.userId, fresh, "flow") || (await snapshot(app, fresh, f, d)).basis !== snap.basis) throw stale();
    const pmo = await requireItemAction(app, fresh);
    const candidate = await suggest(app, d.acceptance?.role, item, snap.makers);
    const attempt = s.attempt + 1;
    const ask = await createAsk(app, {
      userId: item.userId, runId: null, conversationId: null, allowText: false,
      question: [`「${item.title}」第 ${f.round} 轮已到「${d.name}」。请指定本次验收人，写明交付版本和核对依据。`,
        d.note, candidate ? `当前轮值人是${candidate.name}，请核对这次是否仍由此人验收。` : "人选未定，不会自动交给实施人。"].filter(Boolean).join("\n\n"),
      ui: { head: { title: "指定本次验收人", subtitle: item.title }, fields: [
        { id: "reviewer", label: "独立验收人", type: "text", required: true, help: "填写有权查看事项与流程的成员姓名或编号", ...(candidate && { default: candidate.id }) },
        { id: "version", label: "交付版本和验收依据", type: "textarea", required: true, help: "如第 3 版，对照已确认的验收清单逐项核对" },
      ] },
      context: { handler: HANDLER, pmo, itemId: item.id, stageId: d.id, startedAt: f.startedAt, round: f.round, attempt, basis: snap.basis, action: "assign" },
    });
    await changeStage(app, item.id, d.id, "doing", { attempt, askId: ask.id, assignee: null, waitingOn: "owner", by: "wait",
      enteredAt: now(), evidence: [], control: { acceptance: { basis: snap.basis, status: "assign" } } }, host, "请事项主人指定本次验收人和交付版本");
    return true;
  });
}

async function current(app: App, ask: Ask, ctx: Record<string, unknown>) {
  requireContextOpen("flows", "验收");
  if (ask.answeredBy !== ask.userId) throw new HttpError(403, "只有这次收到验收卡的人能决定");
  const f = await running(app, String(ctx.itemId)), d = definition(f, String(ctx.stageId));
  const item = await getItem(app, f.itemId), s = await getStage(app, item.id, d.id);
  if (!d.acceptance || isClosed(item.status) || f.startedAt !== ctx.startedAt || f.round !== ctx.round || s.round !== f.round ||
      s.attempt !== ctx.attempt || s.askId !== ask.id || s.state !== "doing" || s.control.acceptance?.status !== ctx.action) throw stale();
  const pmo = await requireItemAction(app, item, false, ctx);
  const { basis, makers } = await snapshot(app, item, f, d);
  if (ctx.basis !== basis || s.control.acceptance?.basis !== basis || !await itemAccess(app, item.userId, item, "flow")) throw stale();
  return { f, d, item, s, pmo, basis, makers };
}

/** Saved in the same transaction as the answer. The review card cannot approve a different version. */
async function commit(app: App, ask: Ask, ctx: Record<string, unknown>) {
  const { f, d, item, s, pmo, basis, makers } = await current(app, ask, ctx);
  const actor = { actor: "person", userId: ask.userId };
  if (ctx.action === "assign") {
    if (ask.userId !== item.userId) throw stale();
    const reviewer = String(ask.value?.reviewer ?? "").trim(), version = String(ask.value?.version ?? "").trim();
    if (!reviewer || !version || reviewer.length > 100 || version.length > 500) throw new HttpError(400, "请填写验收人和本次交付依据，依据不超过 500 字");
    const who = await independent(app, item, reviewer, makers);
    const a: Acceptance = { status: "review", basis, assignedBy: ask.userId, reviewer: who.id, version };
    const card = await createAsk(app, {
      userId: who.id, runId: null, conversationId: null, allowText: false,
      question: [`请验收「${item.title}」第 ${f.round} 轮。`, version, d.note,
        `[核对事项和交付记录](${webLink(app, `#/items/${encodeURIComponent(item.id)}/flow`)})`, "只确认这个版本的业务结果。上线由发布环节另行确认。"].filter(Boolean).join("\n\n"),
      ui: { head: { title: d.name, subtitle: item.title } }, options: [{ label: "验收通过" }, { label: "未通过" }],
      context: { handler: HANDLER, pmo, itemId: item.id, stageId: d.id, startedAt: f.startedAt, round: f.round,
        attempt: s.attempt, basis, action: "review", version },
    });
    await changeStage(app, item.id, d.id, "doing", { askId: card.id, assignee: who.id, by: "person:" + who.id,
      waitingOn: who.name, control: { acceptance: a } }, actor, `指定${who.name}验收。交付依据为${version}`);
    return `已交给${who.name}验收`;
  }
  const a = s.control.acceptance!;
  if (ask.userId !== s.assignee || a.reviewer !== ask.userId || a.version !== ctx.version || a.assignedBy !== item.userId) throw stale();
  const who = await independent(app, item, ask.userId, makers);
  if (ask.choice !== 0 && ask.choice !== 1) throw new HttpError(400, "请明确选择验收通过或未通过");
  const pass = ask.choice === 0, result = pass ? "验收通过" : "验收未通过";
  const decision: Acceptance = { ...a, status: pass ? "passed" : "failed", decision: ask.id, decidedAt: now() };
  const comment = truncate((ask.answer ?? "").replace(/^(?:验收通过|未通过)[：:，,\s]*/, ""), 500);
  await resetStreak(app, item.id);
  await changeStage(app, item.id, d.id, pass ? "done" : "blocked", { askId: null, assignee: null, waitingOn: pass ? null : "owner",
    control: { acceptance: decision, reported: true } }, actor, `${who.name}对「${a.version}」${result}${comment ? "。" + comment : ""}`);
  await noteAcceptance(app, item, d.id, decision);
  return result;
}

registerAskHandler(HANDLER, async (app, ask, ctx) => {
  if (ctx.action === "review" && ask.choice === 0)
    await (await import("./advance.ts")).advanceNow(app, String(ctx.itemId), "业务验收通过");
}, undefined, (app, ctx, answer) => serial(app, String(ctx.itemId), answer), commit);
