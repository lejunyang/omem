import { recordSituationMark, noteSituationHuman } from "./marks.ts";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { HttpError, newId } from "../../core/util.ts";
import { OWNER } from "../../core/users.ts";
import { notify } from "../../kernel/asks/notify.ts";
import { audit } from "../../kernel/identity/permissions.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import { deliverTo } from "../../kernel/channels/registry.ts";
import { withBot } from "../../adapters/channels/lark/bot-context.ts";
import { botAddFailure, larkClientFor } from "../../adapters/channels/lark/messages/lark-send.ts";
import { resolveMention } from "../../adapters/channels/lark/identity/lark-people.ts";
import { requireInstance, updateSituation, type SituationInstance } from "./instances.ts";
import { requireSituation } from "./settings.ts";
import type { Escalation } from "./escalation-schema.ts";

type Pending = { id: string; instance_id: string; context_id: string; scene: string; note: string; step: number; status: string; due_at: string; started_at: string; step_at: string | null; targets: string; responders: string; steps: string; run_id: string };
const iso = (ms: number) => new Date(ms).toISOString();

type Target = { id: string; name: string; ids: string[] };
function requireEscalationChannel() {
  if (!moduleEnabled("lark")) throw new HttpError(503, "飞书机器人未连接：在 omem setup → 渠道 里配置飞书机器人并重启服务");
}
async function escalationTargets(app: App, people: string[], chatId?: string) {
  return withBot("main", async () => Promise.all(people.map(async who => {
    const p = await resolveMention(app, who, chatId);
    if ("all" in p || p.bot) throw new HttpError(400, "升级场景需要具体的真人");
    const known = one<{ user_id: string | null; bot_open_id: string | null; cli_open_id: string | null }>(app.db, "select user_id,bot_open_id,cli_open_id from lark_people where user_id=? or bot_open_id=? limit 1", p.userId, p.userId);
    return { id: p.userId, name: p.name, ids: [...new Set([p.userId, known?.user_id, known?.bot_open_id, known?.cli_open_id].filter((id): id is string => !!id))] };
  })));
}

/** Use the bot's directory identity; names and capture-side open ids are never passed to the SDK. */
export async function inviteEscalationPeople(app: App, i: SituationInstance, people: string[], runId: string) {
  const allowed = requireSituation(app, OWNER, i.contextId).knobs.escalations?.flatMap(e => e.steps.flatMap(s => s.kind === "command" ? [] : s.people)) ?? [];
  if (!people.every(p => allowed.includes(p))) throw new HttpError(403, "只能用机器人邀请升级场景名单中的人");
  requireEscalationChannel();
  const targets = await escalationTargets(app, people);
  await inviteTargets(app, i, targets, runId);
  return targets;
}
async function inviteTargets(app: App, i: SituationInstance, targets: Target[], runId: string) {
  for (const type of ["open_id", "user_id"] as const) {
    const ids = targets.filter(p => p.id.startsWith("ou_") === (type === "open_id")).map(p => p.id);
    if (!ids.length) continue;
    const r = await larkClientFor("main").im.chatMembers.create({ path: { chat_id: i.chatId! }, params: { member_id_type: type, succeed_type: 1 }, data: { id_list: ids } })
      .catch((error: unknown) => { throw new Error(botAddFailure(error)); });
    audit(app, OWNER, "situation.invite", i.chatId!, { runId, people: targets, code: r.code ?? 0 });
    if (r.code || r.data?.invalid_id_list?.length || r.data?.not_existed_id_list?.length) throw new Error(r.msg ?? "群拒绝加入");
  }
}

export async function escalateSituation(app: App, i: SituationInstance, scene: string, note: string, runId: string, at = Date.now()) {
  const fresh = requireInstance(app, OWNER, i.id), c = requireSituation(app, OWNER, i.contextId);
  if (fresh.status !== "active" || fresh.closingRun) throw new HttpError(409, "这一次已在收尾");
  if (!fresh.chatId) throw new HttpError(400, "先绑定这一次的群");
  const selected = c.knobs.escalations?.find(e => e.id === scene);
  if (!selected) throw new HttpError(400, "没有这个升级场景，请按本人的名单选择");
  const existing = one<Pending>(app.db, "select * from situation_escalations where instance_id=? and status='waiting'", i.id);
  if (existing) return "这一次已在等待接手，不重复升级。";
  const id = newId("esc");
  run(app.db, "insert into situation_escalations(id,instance_id,context_id,scene,note,status,due_at,started_at,run_id) values(?,?,?,?,?,'waiting',?,?,?)", id, i.id, c.id, JSON.stringify(selected), note, iso(at), iso(at), runId);
  await executeStep(app, one<Pending>(app.db, "select * from situation_escalations where id=?", id)!, fresh, at);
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
  // Persist recipients and the wait before writing outward; live events can arrive during the request.
  run(app.db, "update situation_escalations set step_at=?,due_at=?,targets=? where id=?", iso(at), iso(at + scene.waitMinutes * 60_000), JSON.stringify(targets), p.id);
  try {
    if (error) throw new Error(error);
    // The main bot's instance; written as is (no citation rewriting), and failing when the bot is not connected.
    const to = { channel: "lark", chatId: i.chatId!, kind: "group" as const };
    if (step.kind === "command") await deliverTo(app, to, step.text, { runId: p.run_id, conversationId: i.conversationId, plain: true });
    else if (step.kind === "invite") {
      await inviteTargets(app, i, targets, p.run_id);
      await deliverTo(app, to, p.note, { runId: p.run_id });
    } else await deliverTo(app, to, `${targets.map(t => `<at id=${t.id}></at>`).join(" ")} ${p.note}`, { runId: p.run_id });
  } catch (e) { error = (e as Error).message; }
  history.push({ step: p.step, kind: step.kind, at: iso(at), targets, ...(error ? { error } : {}) });
  recordSituationMark(app, i, "escalation", { escalationId: p.id, scene: scene.scene, reason: scene.reason, role: scene.role, step: p.step, kind: step.kind, targets, status: error ? "error" : "sent", ...(error ? { error } : {}) }, p.run_id, at);
  run(app.db, "update situation_escalations set targets=?,steps=? where id=?", JSON.stringify(targets), JSON.stringify(history), p.id);
}

/** A named person spoke or entered the group; command steps may discover whoever the ticket bot brought in. */
export function noteEscalationPresence(app: App, chatId: string, people: { id: string; name: string }[], at = Date.now(), joined = false) {
  const rows = all<Pending>(app.db, `select e.* from situation_instances s join situation_escalations e on e.instance_id=s.id
    where s.chat_id=? and s.status='active' and s.chat_id is not null and e.status='waiting' limit 100`, chatId);
  for (const p of rows) {
    if (!p.step_at || at < Date.parse(p.step_at)) continue;
    const scene: Escalation = JSON.parse(p.scene), step = scene.steps[p.step];
    const targets: { id: string; name: string; ids?: string[] }[] = JSON.parse(p.targets);
    const matches = people.filter(person => step.kind === "command" ? joined : targets.some(t => t.id === person.id || t.ids?.includes(person.id)))
      .map(person => ({ ...person, ids: targets.find(t => t.id === person.id || t.ids?.includes(person.id))?.ids ?? [person.id] }));
    if (!matches.length) continue;
    const i = requireInstance(app, OWNER, p.instance_id);
    if (i.closingRun) continue;
    run(app.db, "update situation_escalations set status='succeeded',responders=?,due_at=? where id=? and status='waiting'", JSON.stringify(matches), iso(at), p.id);
    updateSituation(app, i, { mode: "assist" }, p.run_id);
    recordSituationMark(app, i, "escalation", { escalationId: p.id, scene: scene.scene, reason: scene.reason, role: scene.role, step: p.step, kind: step.kind, status: "succeeded", responders: matches, elapsedMs: at - Date.parse(p.started_at), stepElapsedMs: at - Date.parse(p.step_at) }, p.run_id, at);
    if (!joined) for (const person of matches) noteSituationHuman(app, i, person, at);
  }
}

export async function tickEscalations(app: App, at = Date.now()) {
  const rows = all<Pending>(app.db, "select * from situation_escalations where status='waiting' and due_at<=? order by due_at limit 30", iso(at));
  for (const p of rows) {
    const i = requireInstance(app, OWNER, p.instance_id);
    if (i.status !== "active" || i.closingRun) {
      run(app.db, "update situation_escalations set status='cancelled' where id=?", p.id);
      continue;
    }
    const targets: { id: string; name: string; ids?: string[] }[] = JSON.parse(p.targets);
    const ids = targets.flatMap(t => t.ids ?? [t.id]);
    const response = one<{ sender_id: string; sender_name: string; create_ms: number }>(app.db, `select sender_id,sender_name,create_ms from lark_messages
      where chat_id=? and create_ms>=? and sender_kind in ('owner','user')
        and sender_id in (select value from json_each(?))
      order by create_ms limit 1`, i.chatId!, Date.parse(p.step_at ?? p.started_at), JSON.stringify(ids));
    if (response) {
      noteEscalationPresence(app, i.chatId!, [{ id: response.sender_id, name: response.sender_name }], response.create_ms);
      continue;
    }
    const scene: Escalation = JSON.parse(p.scene);
    recordSituationMark(app, i, "escalation", { escalationId: p.id, scene: scene.scene, reason: scene.reason, role: scene.role, step: p.step, kind: scene.steps[p.step].kind, status: "timeout", elapsedMs: at - Date.parse(p.step_at ?? p.started_at) }, p.run_id, at);
    if (p.step + 1 < scene.steps.length) {
      p.step++;
      run(app.db, "update situation_escalations set step=? where id=?", p.step, p.id);
      await executeStep(app, p, i, at);
    } else {
      run(app.db, "update situation_escalations set status='failed' where id=?", p.id);
      recordSituationMark(app, i, "escalation", { escalationId: p.id, scene: scene.scene, reason: scene.reason, role: scene.role, step: p.step, status: "failed", elapsedMs: at - Date.parse(p.started_at) }, p.run_id, at);
      notify(app, { userId: OWNER, title: `「${i.title}」没有人接手`, body: `按「${scene.scene}」找${scene.role}的步骤都试过了。\n\n${p.note}`, runId: p.run_id, link: `#/runs/${p.run_id}` });
    }
  }
}

export function assistNote(app: App, i: SituationInstance) {
  if (i.mode !== "assist") return "";
  const row = one<{ responders: string }>(app.db, "select responders from situation_escalations where instance_id=? and status='succeeded' order by started_at desc limit 1", i.id);
  const people: { name: string }[] = JSON.parse(row?.responders ?? "[]");
  return `已经找了${people.map(p => p.name).join("、") || "接手的人"}，现在以他们为主：不主动在群里下结论，只在被 @ 或查到对方要的东西时回，查什么跟着对方说的来。需要重新主导时用 update_situation(mode=lead)。`;
}
