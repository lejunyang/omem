import { situationAccepts, situationResumable, situationCutoff } from "./state.ts";
import { recordSituationMark, noteSituationHuman } from "./marks.ts";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { HttpError, newId, sameJson } from "../../core/util.ts";
import { readerChats } from "../../kernel/identity/chat-readers.ts";
import { isToolOwner } from "../../kernel/identity/tools.ts";
import { notify } from "../../kernel/asks/notify.ts";
import { audit, can } from "../../kernel/identity/permissions.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import { deliverTo } from "../../kernel/channels/registry.ts";
import { situationChats } from "./channel-points.ts";
import { requireInstance, updateSituation, type SituationInstance } from "./instances.ts";
import { requireSituation } from "./settings.ts";
import type { Escalation } from "./escalation-schema.ts";

type Pending = { id: string; instance_id: string; context_id: string; scene: string; note: string; step: number; status: string; due_at: string; started_at: string; step_at: string | null; targets: string; responders: string; steps: string; run_id: string };
const iso = (ms: number) => new Date(ms).toISOString();

type Target = { id: string; name: string; ids: string[] };
const CHANNEL_UNAVAILABLE = "飞书机器人未连接：在 omem setup → 渠道 里配置飞书机器人并重启服务";
function requireEscalationChannel() {
  const chats = situationChats("lark");
  if (!moduleEnabled("lark") || !chats?.resolvePeople || !chats.invitePeople) throw new HttpError(503, CHANNEL_UNAVAILABLE);
  return { resolvePeople: chats.resolvePeople, invitePeople: chats.invitePeople };
}
async function escalationTargets(app: App, people: string[], chatId?: string) {
  return requireEscalationChannel().resolvePeople(app, people, chatId);
}

/** Use the bot's directory identity; names and capture-side open ids are never passed to the SDK. */
export async function inviteEscalationPeople(app: App, i: SituationInstance, people: string[], runId: string) {
  if (!moduleEnabled("situations")) throw new HttpError(409, "持续跟进模块已关闭");
  const allowed = (await requireSituation(app, i.userId, i.contextId)).knobs.escalations?.flatMap(e => e.steps.flatMap(s => s.kind === "command" ? [] : s.people)) ?? [];
  if (!people.every(p => allowed.includes(p))) throw new HttpError(403, "只能用机器人邀请升级场景名单中的人");
  requireEscalationChannel();
  const targets = await escalationTargets(app, people);
  if (!await liveTarget(app, i)) throw new HttpError(409, "持续跟进已结束、停用或换群，没有发出邀请");
  await inviteTargets(app, i, targets, runId);
  return targets;
}
async function inviteTargets(app: App, i: SituationInstance, targets: Target[], runId: string) {
  for await (const r of requireEscalationChannel().invitePeople(i.chatId!, targets)) {
    await audit(app, i.userId, "situation.invite", i.chatId!, { runId, people: targets, code: r.code ?? 0 });
    if (r.code || r.invalidIds?.length || r.notExistedIds?.length) throw new Error(r.msg ?? "群拒绝加入");
  }
}

/** The round must still own its waiting step even to record a local, non-sent result. */
async function liveRoundTarget(app: App, i: SituationInstance, p?: Pending) {
  if (!moduleEnabled("situations") || !i.chatId) return false;
  if (!isToolOwner(i.userId)) {
    if (!await can(app, i.userId, "lark.send") || !await can(app, i.userId, "items.edit", i.spaceId) ||
        !(await readerChats(app, i.userId, { fresh: true })).has(i.chatId)) return false;
    const template = await requireSituation(app, i.userId, i.contextId);
    if (p && !template.knobs.escalations?.some(s => sameJson(s, JSON.parse(p.scene)))) return false;
  }
  const fresh = await requireInstance(app, i.userId, i.id);
  if (fresh.status !== "active" || fresh.closingRun || fresh.chatId !== i.chatId || !await situationResumable(app, fresh)) return false;
  if (p && (!await situationAccepts(app, Date.parse(p.started_at)) || !await one(app.db,
    "select 1 from situation_escalations where id=? and step=? and status='waiting'", p.id, p.step))) return false;
  return true;
}

/** Recheck channel availability as well before any outgoing step. */
async function liveTarget(app: App, i: SituationInstance, p?: Pending) {
  return moduleEnabled("lark") && await liveRoundTarget(app, i, p);
}

export async function escalateSituation(app: App, i: SituationInstance, scene: string, note: string, runId: string, at = Date.now()) {
  if (!moduleEnabled("situations")) throw new HttpError(409, "持续跟进模块已关闭");
  const fresh = await requireInstance(app, i.userId, i.id), c = await requireSituation(app, i.userId, i.contextId);
  if (!await situationAccepts(app, at) || fresh.status !== "active" || fresh.closingRun || !await situationResumable(app, fresh)) throw new HttpError(409, "这一次已在收尾或属于停用前的跟进");
  if (!fresh.chatId) throw new HttpError(400, "先绑定这一次的群");
  if (!await liveRoundTarget(app, fresh)) throw new HttpError(403, "当前账号不能在这一次的群里升级");
  const selected = c.knobs.escalations?.find(e => e.id === scene);
  if (!selected) throw new HttpError(400, "没有这个升级场景，请按本人的名单选择");
  const existing = await one<Pending>(app.db, "select * from situation_escalations where instance_id=? and status='waiting'", i.id);
  if (existing) return "这一次已在等待接手，不重复升级。";
  const id = newId("esc");
  await run(app.db, "insert into situation_escalations(id,instance_id,context_id,scene,note,status,due_at,started_at,run_id) values(?,?,?,?,?,'waiting',?,?,?)", id, i.id, c.id, JSON.stringify(selected), note, iso(at), iso(at), runId);
  await executeStep(app, (await one<Pending>(app.db, "select * from situation_escalations where id=?", id))!, fresh, at);
  return `已按「${selected.scene}」开始找${selected.role}，由宿主按步骤等待和接续。`;
}

async function executeStep(app: App, p: Pending, i: SituationInstance, at: number) {
  const scene: Escalation = JSON.parse(p.scene), step = scene.steps[p.step];
  const history: Record<string, unknown>[] = JSON.parse(p.steps);
  let targets: Target[] = [];
  let error: string | undefined;
  try {
    requireEscalationChannel();
    if (step.kind !== "command") targets = await escalationTargets(app, step.people, step.kind === "mention" ? i.chatId! : undefined);
  } catch (e) { error = (e as Error).message; }
  if (!await liveRoundTarget(app, i, p)) return;
  const channelOff = !moduleEnabled("lark");
  // Keep a local failure receipt, never a send/invite or a fake response clock for a step that did not run.
  if (channelOff) { targets = []; error = CHANNEL_UNAVAILABLE; }
  // Persist recipients and the wait before writing outward; live events can arrive during the request.
  await run(app.db, "update situation_escalations set step_at=?,due_at=?,targets=? where id=?", channelOff ? null : iso(at), iso(at + scene.waitMinutes * 60_000), JSON.stringify(targets), p.id);
  try {
    if (error) throw new Error(error);
    // The main bot's instance; written as is (no citation rewriting), and failing when the bot is not connected.
    const to = { channel: "lark", chatId: i.chatId!, kind: "group" as const };
    if (step.kind === "command") await deliverTo(app, to, step.text, { runId: p.run_id, conversationId: i.conversationId, plain: true });
    else if (step.kind === "invite") {
      await inviteTargets(app, i, targets, p.run_id);
      if (!await liveTarget(app, i, p)) return;
      await deliverTo(app, to, p.note, { runId: p.run_id });
    } else await deliverTo(app, to, `${targets.map(t => `<at id=${t.id}></at>`).join(" ")} ${p.note}`, { runId: p.run_id });
  } catch (e) { error = (e as Error).message; }
  history.push({ step: p.step, kind: step.kind, at: iso(at), targets, ...(error ? { error } : {}) });
  await recordSituationMark(app, i, "escalation", { escalationId: p.id, scene: scene.scene, reason: scene.reason, role: scene.role, step: p.step, kind: step.kind, targets, status: error ? "error" : "sent", ...(error ? { error } : {}) }, p.run_id, at);
  await run(app.db, "update situation_escalations set targets=?,steps=? where id=?", JSON.stringify(targets), JSON.stringify(history), p.id);
}

async function pendingRound(app: App, p: Pending) {
  const row = await one<{ user_id: string; space_id: string }>(app.db,
    "select user_id,space_id from situation_instances where id=? and context_id=?", p.instance_id, p.context_id);
  if (!row || !await can(app, row.user_id, "space.read", row.space_id)) return null;
  return requireInstance(app, row.user_id, p.instance_id);
}

/** A named person spoke or entered the group; command steps may discover whoever the ticket bot brought in. */
export async function noteEscalationPresence(app: App, chatId: string, people: { id: string; name: string }[], at = Date.now(), joined = false) {
  if (!await situationAccepts(app, at)) return;
  const rows = await all<Pending>(app.db, `select e.* from situation_instances s join situation_escalations e on e.instance_id=s.id
    where s.chat_id=? and s.status='active' and s.chat_id is not null and e.status='waiting' limit 100`, chatId);
  for (const p of rows) {
    if (!p.step_at || at < Date.parse(p.step_at)) continue;
    const scene: Escalation = JSON.parse(p.scene), step = scene.steps[p.step];
    const targets: { id: string; name: string; ids?: string[] }[] = JSON.parse(p.targets);
    const matches = people.filter(person => step.kind === "command" ? joined : targets.some(t => t.id === person.id || t.ids?.includes(person.id)))
      .map(person => ({ ...person, ids: targets.find(t => t.id === person.id || t.ids?.includes(person.id))?.ids ?? [person.id] }));
    if (!matches.length) continue;
    const i = await pendingRound(app, p);
    if (!i || !await liveRoundTarget(app, i, p)) continue;
    await run(app.db, "update situation_escalations set status='succeeded',responders=?,due_at=? where id=? and status='waiting'", JSON.stringify(matches), iso(at), p.id);
    await updateSituation(app, i, { mode: "assist" }, p.run_id);
    await recordSituationMark(app, i, "escalation", { escalationId: p.id, scene: scene.scene, reason: scene.reason, role: scene.role, step: p.step, kind: step.kind, status: "succeeded", responders: matches, elapsedMs: at - Date.parse(p.started_at), stepElapsedMs: at - Date.parse(p.step_at) }, p.run_id, at);
    if (!joined) for (const person of matches) await noteSituationHuman(app, i, person, at);
  }
}

export async function tickEscalations(app: App, at = Date.now()) {
  if (!moduleEnabled("situations")) return;
  await situationCutoff(app); // Complete an off/on transition before querying the waiting rows.
  const rows = await all<Pending>(app.db, "select * from situation_escalations where status='waiting' and due_at<=? order by due_at limit 30", iso(at));
  for (const p of rows) {
    const i = await pendingRound(app, p);
    if (!i || !await liveRoundTarget(app, i, p)) {
      await run(app.db, "update situation_escalations set status='cancelled' where id=?", p.id);
      continue;
    }
    if (!await liveTarget(app, i, p)) continue;
    const targets: { id: string; name: string; ids?: string[] }[] = JSON.parse(p.targets);
    const ids = targets.flatMap(t => t.ids ?? [t.id]);
    const response = await one<{ sender_id: string; sender_name: string; create_ms: number }>(app.db, `select sender_id,sender_name,create_ms from lark_messages
      where chat_id=? and create_ms>=? and sender_kind in ('owner','user')
        and sender_id in (select value from json_each(?))
      order by create_ms limit 1`, i.chatId!, Date.parse(p.step_at ?? p.started_at), JSON.stringify(ids));
    if (response) {
      await noteEscalationPresence(app, i.chatId!, [{ id: response.sender_id, name: response.sender_name }], response.create_ms);
      continue;
    }
    const scene: Escalation = JSON.parse(p.scene);
    await recordSituationMark(app, i, "escalation", { escalationId: p.id, scene: scene.scene, reason: scene.reason, role: scene.role, step: p.step, kind: scene.steps[p.step].kind, status: "timeout", elapsedMs: at - Date.parse(p.step_at ?? p.started_at) }, p.run_id, at);
    if (p.step + 1 < scene.steps.length) {
      p.step++;
      await run(app.db, "update situation_escalations set step=? where id=?", p.step, p.id);
      await executeStep(app, p, i, at);
    } else {
      await run(app.db, "update situation_escalations set status='failed' where id=?", p.id);
      await recordSituationMark(app, i, "escalation", { escalationId: p.id, scene: scene.scene, reason: scene.reason, role: scene.role, step: p.step, status: "failed", elapsedMs: at - Date.parse(p.started_at) }, p.run_id, at);
      await notify(app, { userId: i.userId, title: `「${i.title}」没有人接手`, body: `按「${scene.scene}」找${scene.role}的步骤都试过了。\n\n${p.note}`, runId: p.run_id, link: `#/runs/${p.run_id}` });
    }
  }
}

export async function assistNote(app: App, i: SituationInstance) {
  if (i.mode !== "assist") return "";
  const row = await one<{ responders: string }>(app.db, "select responders from situation_escalations where instance_id=? and status='succeeded' order by started_at desc limit 1", i.id);
  const people: { name: string }[] = JSON.parse(row?.responders ?? "[]");
  return `已经找了${people.map(p => p.name).join("、") || "接手的人"}，现在以他们为主：不主动在群里下结论，只在被 @ 或查到对方要的东西时回，查什么跟着对方说的来。需要重新主导时用 update_situation(mode=lead)。`;
}
