import type { App } from "../../../../core/app.ts";
import { one, run, setKv, withinTx } from "../../../../core/db.ts";
import { seqFind } from "../../../../core/seq.ts";
import { HttpError, truncate } from "../../../../core/util.ts";
import { cancelAsk, createAsk, registerAskHandler, type Ask } from "../../../../kernel/asks/asks.ts";
import type { AskUi } from "../../../../kernel/asks/ui-blocks.ts";
import { decisionMakers } from "../../../../kernel/identity/decisions.ts";
import { audit, isOwner } from "../../../../kernel/identity/permissions.ts";
import { postAsk } from "../cards/lark-asks.ts";
import { cardIds, groupApprovers } from "../identity/approval-recipients.ts";
import { memberIn } from "../identity/chat-access.ts";
import { cardText, larkBotInfo, larkOwnerOpenId, type Target } from "../messages/lark-send.ts";
import { larkConfig, type LarkConfig } from "../module/config.ts";
import { guestsAllowed } from "./lark-guest.ts";
import { spoken, type Inbound } from "./messages.ts";

const handler = "lark-guest-access";
const decision = { action: "capability", capability: "lark.guests.approve", spaceId: null } as const;
type Request = { bot: string; inbound: Inbound; key: string; expiresAt: string };
type Access = { pending: string; expires: number } | { by: string; remaining: number; until: number };
type Route = { target: Target; bot: string; chatId: string | null; recipients: string[]; users: string[] };

// 申请保存在 asks。这里只记当前申请的编号或可复用的余额，按接收消息的应用、会话和访客隔开。
function accessKey(app: App, bot: string, m: Inbound) {
  const cfg = larkConfig(app);
  const appId = bot === "main" ? cfg.appId : cfg.bots.find(b => b.id === bot)?.appId;
  return "lark-guest-access:" + JSON.stringify([bot, appId, m.tenantKey, m.chatType, m.chatId, !!m.fromApp, m.senderId]);
}

type Receiver = {
  recalled(m: Inbound): Promise<boolean>;
  resume(m: Inbound, approved: boolean): void;
};
const receivers = new WeakMap<App, Map<string, Receiver>>();
export function receiveGuestAccess(app: App, bot: string, receiver: Receiver) {
  const bots = receivers.get(app) ?? new Map<string, Receiver>();
  receivers.set(app, bots);
  bots.set(bot, receiver);
  return () => { if (bots.get(bot) === receiver) bots.delete(bot); };
}

export function guestAccessForm(defaults: Pick<LarkConfig["guests"], "approvalMinutes" | "approvalUses">, who: string, where: string, title: string, preview?: string) {
  const question = [
    `${who}申请在${where}使用「${title}」。`,
    preview && `提问：${preview}`,
    "批准后按访客权限处理原问题，计入使用次数。到时或次数用完后需重新申请。",
  ].filter(Boolean).join("\n\n");
  const ui: AskUi = {
    head: { title: "访客使用申请" },
    fields: [
      { id: "minutes", type: "number", label: "使用时间（分钟）", required: false, min: 1, default: defaults.approvalMinutes },
      { id: "uses", type: "number", label: "使用次数", required: false, min: 1, default: defaults.approvalUses },
    ],
    submitLabel: "批准",
  };
  return { kind: "approval" as const, question, ui, allowText: false };
}

// 群内共用一张卡。其他应用的创建者可以直接用该应用的 open_id，其余成员用租户 user_id。
async function* routes(app: App, bot: string, m: Inbound): AsyncGenerator<Route> {
  const users = await decisionMakers(app, decision);
  const owner = await seqFind(users, id => isOwner(app, id));
  const creator = larkConfig(app).bots.find(b => b.id === bot)?.userId ?? owner;
  const creatorId = larkOwnerOpenId(app, bot);
  if (m.chatType === "group") {
    const listed = await groupApprovers(app, m.chatId, bot, users).catch(() => null);
    const group = listed?.map(({ userId, lark }) => ({ userId, lark })) ?? [];
    if (bot !== "main" && creatorId && creator && users.includes(creator) && !group.some(p => p.userId === creator)
      && await memberIn(m.chatId, creatorId, bot))
      group.push({ userId: creator, lark: creatorId });
    if (group.length) yield {
      target: { chatId: m.chatId, bot }, chatId: m.chatId, bot,
      users: group.map(p => p.userId), recipients: group.map(p => p.lark),
    };
  }
  for (const user of users.sort((a, b) => Number(b === owner) - Number(a === owner))) {
    const local = user === creator && creatorId;
    const id = local || (await cardIds(app, user, bot))?.lark;
    if (id) yield {
      target: { userId: id, userIdType: local || bot === "main" ? "open_id" : "user_id", bot },
      chatId: null, bot, users: [user], recipients: [id],
    };
    if (bot !== "main" && larkBotInfo("main")) {
      const main = (await cardIds(app, user, "main"))?.lark;
      if (main) yield { target: { userId: main, bot: "main" }, chatId: null, bot: "main", users: [user], recipients: [main] };
    }
  }
}

async function readAccess(app: App, key: string): Promise<Access | undefined> {
  const row = await one<{ value: string }>(app.db, "select value from kv where key=?", key);
  return row && JSON.parse(row.value);
}

// 在同一事务内核对和扣次。提交审批时为原消息预留第一次，后来的消息不能抢走它。
async function take(app: App, key: string) {
  const state = await readAccess(app, key);
  if (!state) return;
  if ("pending" in state) {
    const row = await one<{ context: string }>(app.db, "select context from asks where id=? and status='pending'", state.pending);
    if (!row) return;
    return { ...state, context: JSON.parse(row.context) as Request & { answerPolicy: { users: string[] } } };
  }
  if (!(await decisionMakers(app, { ...decision, candidates: [state.by] })).length) return;
  if (!(state.until > Date.now() && state.remaining > 0)) return;
  if (--state.remaining) await setKv(app.db, key, JSON.stringify(state));
  else await run(app.db, "delete from kv where key=?", key);
  return "allow" as const;
}

const label = (s: string) => cardText(truncate(s.replace(/\s+/g, " ").replaceAll("@", "＠"), 100));

export const guestAccessNotice = {
  private: "已发送使用申请，通过后会处理这条提问。",
  waiting: "使用申请还在等待审批，通过后会处理首次提问。",
  unavailable: "暂时无法提交使用申请，请稍后再试。",
};

export async function guestAccess(app: App, bot: string, m: Inbound, chatName: string): Promise<keyof typeof guestAccessNotice | "allow" | "group"> {
  if (!larkConfig(app).guests.requireApproval) return "allow";
  if (!guestsAllowed(app, m.chatType) || !m.senderId) return "unavailable";
  const key = accessKey(app, bot, m);
  const access = await withinTx(app.db, () => take(app, key));
  if (access === "allow") return access;
  if (access) {
    const { inbound, answerPolicy } = access.context;
    if (access.expires > Date.now() && !await receivers.get(app)?.get(bot)?.recalled(inbound)
      && (await decisionMakers(app, { ...decision, candidates: answerPolicy.users })).length) return "waiting";
    // 原问撤回或已无人能批，下一条提问重新选收件人。关卡片可能要等网络，放在事务外。
    await cancelAsk(app, access.pending, "原申请已失效");
  }

  const where = m.chatType === "group" ? `群「${label(chatName)}」` : "私聊";
  const who = label(m.senderName || m.senderId) + (m.fromApp ? "（机器人）" : "");
  const title = label(larkBotInfo(bot)?.name ?? bot);
  const { heard, screened, ...inbound } = m;
  for await (const route of routes(app, bot, m)) {
    const result = await withinTx<Ask | "allow" | "waiting">(app.db, async () => {
      // 查群名单期间，另一条消息可能已经申请或拿到授权。
      const current = await take(app, key);
      if (current) return current === "allow" ? "allow" : "waiting";
      const expires = Date.now() + 24 * 3600_000;
      const ask = await createAsk(app, {
        decision: { ...decision, candidates: route.users }, runId: null,
        ...guestAccessForm(larkConfig(app).guests, who, where, title, route.chatId ? label(spoken(m) || "只 @ 了机器人") : undefined),
        context: { handler, noCard: true, key, bot, inbound, expiresAt: new Date(expires).toISOString() },
      });
      await setKv(app.db, key, JSON.stringify({ pending: ask.id, expires }));
      return ask;
    });
    if (typeof result === "string") return result;
    try {
      await postAsk(app, result, route);
      return route.chatId ? "group" : "private";
    } catch (error) {
      console.warn("[omem] 访客使用申请发送失败", (error as Error).message);
      await cancelAsk(app, result.id, "卡片未送达");
    }
  }
  return "unavailable";
}

async function commitAccess(app: App, ask: Ask, context: Record<string, unknown>) {
  const { bot, inbound, key, expiresAt } = context as Request;
  const receiver = receivers.get(app)?.get(bot);
  const state = await readAccess(app, key);
  if (!state || !("pending" in state) || state.pending !== ask.id || Date.parse(expiresAt) <= Date.now()
    || !guestsAllowed(app, inbound.chatType) || !larkConfig(app).guests.requireApproval || accessKey(app, bot, inbound) !== key)
    throw new HttpError(409, "这份访客申请已失效");
  if (!receiver) throw new HttpError(409, "接收申请的机器人未连接，请稍后重试");
  if (await receiver.recalled(inbound)) throw new HttpError(409, "访客已撤回提问");
  const by = ask.answeredBy!;
  // 留空沿用发卡时展示的默认值，等待期间改设置只影响新申请。
  const limit = (id: string) => {
    const field = ask.ui?.fields?.find(f => f.id === id);
    const value = ask.value?.[id] ?? (field?.type === "number" ? field.default : undefined);
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
      throw new HttpError(400, "使用时间和次数都要填正整数");
    return value;
  };
  const minutes = ask.approved ? limit("minutes") : undefined;
  const uses = ask.approved ? limit("uses") : undefined;
  let result = "已拒绝申请";
  if (minutes && uses) {
    const until = Date.now() + minutes * 60_000;
    if (!Number.isSafeInteger(until)) throw new HttpError(400, "使用时间过长");
    result = `已批准 ${minutes} 分钟内使用 ${uses} 次（含本次）`;
    if (uses > 1) await setKv(app.db, key, JSON.stringify({ by, until, remaining: uses - 1 }));
  }
  if (!uses || uses === 1) await run(app.db, "delete from kv where key=?", key);
  await audit(app, by, "lark.guest-access", inbound.chatId, { bot, askId: ask.id, senderId: inbound.senderId, minutes, uses, result });
  return result;
}

registerAskHandler(handler, async (app, ask, context) => {
  const { bot, inbound } = context as Request;
  receivers.get(app)?.get(bot)?.resume(inbound, ask.approved === true);
}, undefined, undefined, commitAccess);
