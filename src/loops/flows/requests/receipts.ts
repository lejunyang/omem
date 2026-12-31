import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { dbTurn, one, setKv, withinTx } from "../../../core/db.ts";
import { HttpError, json, now, newId, sha256, stableJson } from "../../../core/util.ts";
import { itemAccess } from "../../../context/items/access.ts";
import { addItemEvent, getItem, type Item } from "../../../context/items/store.ts";
import { pmoState, type PmoPermit } from "../../../context/items/tracking/pmo.ts";
import { chatSettings, findThread } from "../../../kernel/agent/session/threads.ts";
import { getAsk } from "../../../kernel/asks/asks.ts";
import { backupOnly, relayOnly } from "../../../kernel/base/node-mode.ts";
import type { ChatAddress } from "../../../kernel/channels/contract.ts";
import { channelOf, sendTo } from "../../../kernel/channels/registry.ts";
import { audit, can, isOwner } from "../../../kernel/identity/permissions.ts";
import { hostAccount } from "../../../kernel/identity/space-jobs.ts";
import { closedClassOf } from "../../../kernel/modules/context-classes.ts";
import { consumerActive } from "../../../kernel/modules/context-state.ts";
import { checkedAcceptance } from "../engine/acceptance-check.ts";
import { getStage, itemFlow } from "../store.ts";
import { requesterOf } from "./draft.ts";
import { requireItemAction } from "./policy.ts";

export type Outcome = "passed" | "failed";
const outcomes: Outcome[] = ["passed", "failed"];
export const receiptQuery = z.strictObject({ stage: z.string().regex(/^[\w-]{1,140}$/) });
export const receiptChoice = receiptQuery.extend({
  outcome: z.enum(["passed", "failed"]), enable: z.boolean(), base: z.string().regex(/^[a-f0-9]{64}$/),
});
export const acceptanceText = (item: Item, status: Outcome) =>
  `你提的「${item.title}」${status === "passed" ? "已通过业务验收，上线情况另行确认" : "本次业务验收未通过，等待处理"}。`;

const hash = (v: unknown) => sha256(stableJson(v));
const missing = () => new HttpError(409, "这次验收未获准提前回复。仍按原流程逐条确认。");
const day = 86400_000;
const channelEpochs = new WeakMap<object, string>();
type Grant = { signature: string; by: string; until: string; status: "armed" | "reserved" | "cancelled" | "sending" | "unknown" | "sent" };
type Key = { item: string; stage: string; decision: string; outcome: Outcome };
const idOf = (key: Key) => "tracking_receipt:" + hash([key.item, key.stage, key.decision, key.outcome]);
const load = async (app: App, key: Key) =>
  json<Grant | null>((await one<{ value: string }>(app.db, "select value from kv where key=?", idOf(key)))?.value, null);
const save = (app: App, key: Key, value: Grant) => setKv(app.db, idOf(key), JSON.stringify({ ...value, revision: newId("rc") }));

/** 他当初在群里说的那句话：机器人回到它下面。私聊、网页上说的没有。 */
export async function groupPlace(app: App, item: Item, conversationId?: string): Promise<ChatAddress | null> {
  const id = item.sourceRefs.find((r) => r.startsWith("msg:"))?.slice(4);
  const m = id ? await one<{ meta: string; channel: string; external_id: string | null; settings: string }>(app.db, "select m.meta,c.channel,c.external_id,c.settings from messages m join conversations c on c.id=m.conversation_id where m.id=? and c.id=?", id, conversationId ?? "") : undefined;
  const messageId = json<{ externalId?: string }>(m?.meta, {}).externalId;
  if (!m?.external_id || !messageId || !json<{ group?: boolean }>(m.settings, {}).group) return null;
  const [chatId, topicId] = m.external_id.split("#");
  return { channel: m.channel, chatId, kind: "group", ...(topicId ? { topicId } : {}), replyTo: messageId, underMessage: {} };
}

/** Delivery history is local. One decision contributes at most one observation. No quotations or message bodies. */
type RecordOfSend = { id: string; at: string; method: "manual" | "once"; result: "sent" | "declined" | "unknown" };
type Target = { to: ChatAddress; pmo: PmoPermit };
const historyKey = ({ to, pmo }: Target, outcome: Outcome) =>
  "tracking_receipt_history:" + hash([pmo.spaceId, pmo.conversationId, to.channel, to.chatId, to.topicId, outcome]);
async function history(app: App, target: Target, outcome: Outcome) {
  const row = await one<{ value: string }>(app.db, "select value from kv where key=?", historyKey(target, outcome));
  return json<RecordOfSend[]>(row?.value, []).filter(x => Date.parse(x.at) > Date.now() - 30 * day).slice(0, 30);
}

export async function noteDelivery(app: App, by: string, key: Key, target: Target, method: RecordOfSend["method"], result: RecordOfSend["result"]) {
  await withinTx(app.db, async () => {
    const list = await history(app, target, key.outcome), at = now(), id = hash(key.decision);
    if (list.some(x => x.id === id)) return;
    await setKv(app.db, historyKey(target, key.outcome), JSON.stringify([{ at, id, method, result }, ...list.slice(0, 29)]));
    await audit(app, by, "tracking.receipt", key.item, { stage: key.stage, decision: key.decision, outcome: key.outcome, method, result });
    const label = result === "sent" ? "已回原话题" : result === "unknown" ? "发送结果待核实，不自动重发" : "已决定不发";
    await addItemEvent(app, key.item, "request-receipt", `业务验收回执${label}`, "host", ["ask:" + key.decision]);
  });
}

async function context(app: App, user: string, id: string, stage: string) {
  const item = await getItem(app, id);
  if (backupOnly(app) || relayOnly(app) || !consumerActive("flow-requests") || item.visibility || closedClassOf("items", item) ||
      !await isOwner(app, user) || user !== (await hostAccount(app)).userId ||
      !await can(app, user, "flows.view", item.spaceId) || !await itemAccess(app, user, item, "read")) throw missing();
  const pmo = await requireItemAction(app, item);
  const requester = await requesterOf(app, id);
  if (!pmo || !(await pmoState(app, item.spaceId)).conversations.includes(pmo.conversationId) ||
      !requester || !await itemAccess(app, requester, item, "read")) throw missing();
  const thread = await findThread(app, pmo.conversationId);
  const to = await groupPlace(app, item, pmo.conversationId);
  if (!thread || thread.status !== "active" || thread.spaceId !== item.spaceId || !to?.replyTo || !to.topicId ||
      thread.key !== to.chatId + "#" + to.topicId) throw missing();
  const source = item.sourceRefs.find(r => r.startsWith("msg:"))?.slice(4);
  const message = source && await one<{ text: string; meta: string }>(app.db,
    "select text,meta from messages where conversation_id=? and id=? and role='user'", thread.id, source);
  if (!message || !message.text.trim() || (json<{ userId?: string }>(message.meta, {}).userId ?? thread.userId) !== requester) throw missing();
  const channel = channelOf(app, to.channel);
  const cs = await chatSettings(app, to.channel, to.chatId);
  const scope = channel?.thread?.scope(thread, user);
  if (!channel?.caps.topics || !channel.inChat || scope?.draft || scope?.chats && !scope.chats.includes(to.chatId) ||
      cs.spaceId && cs.spaceId !== item.spaceId || cs.watch && cs.watch.reply !== "auto") throw missing();
  if (!channelEpochs.has(channel)) channelEpochs.set(channel, newId("bot"));
  const flow = await itemFlow(app, id);
  const d = flow?.definition.stages.find(s => s.id === stage);
  if (!flow || !d?.acceptance) throw missing();
  const row = await getStage(app, id, stage);
  const { record } = await checkedAcceptance(app, item, flow, d, row);
  const decision = record?.status === "review" ? row.askId : record?.decision;
  if (!record?.reviewer || !decision || !record.version || !await itemAccess(app, record.reviewer, item, "read") ||
      !await can(app, record.reviewer, "flows.view", item.spaceId)) throw missing();
  const signature = hash([pmo, to, source, hash(message), scope, channelEpochs.get(channel), user, requester, decision,
    record.basis, record.assignedBy, record.version, record.reviewer]);
  return { item, stage, to, pmo, channel, thread, decision, record, signature };
}

type Context = Awaited<ReturnType<typeof context>>;
const matches = (c: Context, outcome: Outcome) => hash([c.signature, acceptanceText(c.item, outcome)]);
const keyFor = (c: Context, outcome: Outcome): Key => ({ item: c.item.id, stage: c.stage, decision: c.decision, outcome });

// The channel check runs outside the acceptance transaction. No answer means no automatic reply.
async function joined(c: Context) {
  let timer: NodeJS.Timeout | undefined;
  try {
    const unavailable = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 10000); });
    return await Promise.race([c.channel.inChat?.(c.to.chatId), unavailable]) === true;
  } catch { return false; }
  finally { if (timer) clearTimeout(timer); }
}

async function preview(app: App, c: Context, outcome: Outcome) {
  const key = keyFor(c, outcome), grant = await load(app, key);
  const log = await history(app, c, outcome);
  const signature = matches(c, outcome);
  const active = c.record.status === "review" && grant && grant.signature === signature && grant.until > now() && grant.status === "armed";
  const observed = log.find(event => event.id === hash(c.decision));
  const state = c.record.status === "review" ? active ? "armed" : "manual"
    : observed?.result ?? (grant?.status === "reserved" ? "reserved"
      : grant?.status === "sending" || grant?.status === "unknown" ? "unknown" : grant?.status === "sent" ? "sent" : "waiting");
  const base = hash([signature, grant, log]);
  const count = (result: RecordOfSend["result"], method?: RecordOfSend["method"]) =>
    log.filter(r => r.result === result && (!method || r.method === method)).length;
  return { outcome, state, base, text: acceptanceText(c.item, outcome), until: active ? grant.until : undefined,
    counts: { manual: count("sent", "manual"), once: count("sent", "once"), declined: count("declined"), unknown: count("unknown") } };
}

export async function receiptPlan(app: App, user: string, item: string, stage: string) {
  return dbTurn(async () => {
    const c = await context(app, user, item, stage);
    const actions = [];
    for (const outcome of outcomes)
      if (c.record.status === "review" || c.record.status === outcome) actions.push(await preview(app, c, outcome));
    return { title: c.thread.title, channel: c.to.channel, chat: c.to.chatId, topic: c.to.topicId, reply: c.to.replyTo,
      reviewer: c.record.reviewer, version: c.record.version, actions };
  });
}

/** The host explicitly approves a fixed sentence for one outcome of one pending review. No grant on a chat or future work. */
export async function chooseReceipt(app: App, user: string, item: string, input: z.infer<typeof receiptChoice>) {
  const { stage, outcome, enable, base } = input;
  if (enable) {
    const c = await context(app, user, item, stage);
    if (!await joined(c)) throw missing();
  }
  return withinTx(app.db, async () => {
    const c = await context(app, user, item, stage);
    const p = await preview(app, c, outcome);
    const reserved = c.record.status === outcome && !enable && p.state === "reserved";
    if (p.base !== base || !reserved && (c.record.status !== "review" || !!p.until === enable))
      throw new HttpError(409, "预览或授权已变化，请重看当前验收和回执范围");
    const until = enable ? new Date(Date.now() + day).toISOString() : now();
    await save(app, keyFor(c, outcome), { signature: matches(c, outcome), by: user, until, status: enable ? "armed" : "cancelled" });
    if (reserved) await (await import("./finish.ts")).manualReceipt(app, item, stage, c.decision, outcome);
    await audit(app, user, "tracking.receipt.choice", item, { stage, decision: c.decision, outcome, enable, until, base });
    return { ok: true };
  });
}

async function matching(app: App, key: Key, status: Grant["status"]) {
  const grant = await load(app, key);
  if (!grant || grant.status !== status || grant.until <= now()) return;
  try {
    const c = await context(app, grant.by, key.item, key.stage);
    if (c.record.status === key.outcome && c.decision === key.decision && grant.signature === matches(c, key.outcome))
      return { c, grant };
  } catch (e) { if (!(e instanceof HttpError)) throw e; }
}

/** Called in the transaction that records acceptance. Sending waits for that transaction to commit. */
export async function reserveReceipt(app: App, key: Key) {
  const current = await matching(app, key, "armed");
  if (!current) return false;
  await save(app, key, { ...current.grant, status: "reserved" });
  return true;
}

// A failure or lost acknowledgement can follow a successful post. Never retry automatically.
export async function sendResult(app: App, to: ChatAddress, text: string, id: string) {
  const sent = await sendTo(app, to, text, { plain: true, dedupeKey: id }).catch(() => null);
  return sent?.messageId && sent.channel === to.channel && sent.chatId === to.chatId && (!sent.topicId || !to.topicId || sent.topicId === to.topicId) ? "sent" as const : "unknown" as const;
}

export async function dispatchReceipt(app: App, key: Key, manual: () => Promise<void>) {
  const reserved = await load(app, key);
  if (reserved?.status !== "reserved") return;
  const first = await matching(app, key, "reserved");
  const inGroup = first && await joined(first.c);
  const confirm = await withinTx(app.db, async () => {
    const active = await load(app, key);
    if (active?.status !== "reserved") return;
    const check = await getAsk(app, key.decision);
    const verified = inGroup && await matching(app, key, "reserved");
    if (!verified || check.status !== "answered" || check.answeredBy !== verified.c.record.reviewer ||
        check.choice !== (key.outcome === "passed" ? 0 : 1)) {
      await save(app, key, { ...active, status: "cancelled" });
      await manual();
      return;
    }
    await save(app, key, { ...active, status: "sending" });
    return verified;
  });
  if (!confirm) return;
  const { c, grant } = confirm;
  const result = await sendResult(app, c.to, acceptanceText(c.item, key.outcome), key.decision);
  await withinTx(app.db, async () => {
    await save(app, key, { ...grant, status: result });
    await noteDelivery(app, grant.by, key, c, "once", result);
  });
}
