import type { App } from "../../core/app.ts";
import { all, one, dbAfter } from "../../core/db.ts";
import { OWNER, userName } from "../../core/users.ts";
import { HttpError, zoneMidnight, zonedParts } from "../../core/util.ts";
import { decisionMakers } from "../../kernel/identity/decisions.ts";
import { findAgentSpec } from "../../kernel/agent/prompt/specs.ts";
import { assistantChannel, type AssistantBinding, type AssistantChannel } from "./channel-points.ts";

/**
 * Assistants (docs/v2/kernel/mesh.md §7): each is someone's — the owner's main assistant (the main bot), and
 * the bots of `lark.bots`, which belong to the owner or to a member (`userId`). An assistant has a name
 * and a line about what it is for (what others, and other nodes, know it by), the Agent profile that
 * answers, and optionally a daily limit the owner sets. A member's assistant runs as that member: the
 * person its bot knows as its creator is that member, so its turns read what the member may read.
 *
 * They are kept where the bots already are (the `lark.bots` setting and the app secrets file), not in
 * a table of their own: an assistant without a bot is an Agent profile used on the web.
 */
export type Assistant = {
  /** "main", or the bot's id in lark.bots. */
  id: string;
  name: string;
  description: string;
  userId: string;
  userName: string;
  /** "assistant" (the main assistant's role) or an Agent profile. */
  agent: string;
  enabled: boolean;
  appId: string | null;
  /** Its bot is connected to Feishu now. */
  connected: boolean;
  dailyRuns: number | null;
  todayRuns: number;
  /** The id its bot knows its owner by (each Feishu app has its own). */
  ownerOpenId: string | null;
};

const ownerOf = (b: AssistantBinding) => b.userId ?? OWNER;
/** The conversation channel of an assistant's bot. */
const channelOf = (id: string) => (id === "main" ? "lark" : `lark:${id}`);

/** 按配置时区的午夜算起。发消息只查当前助手，列表一次取齐。 */
async function todayRuns(app: App, channel = "") {
  const zone = app.config.timezone;
  const since = zoneMidnight(zonedParts(new Date(), zone).date, zone).toISOString();
  const counts = await all<{ channel: string; n: number }>(app.db, `select c.channel, count(*) n from runs r
    join conversations c on c.id = case when r.kind='front' then json_extract(r.input,'$.conversationId') else r.lane end
    where r.kind in ('ask','front') and r.created_at >= ? and (? = '' or c.channel = ?) group by c.channel`, since, channel, channel);
  return new Map(counts.map(r => [r.channel, r.n]));
}

async function botNames() {
  return (ref: string) => assistantChannel("lark")?.botInfo(ref)?.name ?? null;
}

function describe(app: App, b: AssistantBinding) {
  if (b.description) return b.description;
  const spec = b.agent === "assistant" ? null : findAgentSpec(app, b.agent);
  return spec?.description ?? "";
}

/** Every assistant on this node; `viewer` other than the owner sees the same list (who is here), and manages only their own. */
export async function listAssistants(app: App): Promise<Assistant[]> {
  const channel = assistantChannel("lark");
  if (!channel) return [];
  const primary = channel.main(app), bindings = channel.bindings(app);
  if (!primary && !bindings.length) return [];
  const counts = await todayRuns(app);
  const nameOf = await botNames();
  const out: Assistant[] = [];
  const main = (await one<{ value: string }>(app.db, "select value from kv where key = 'lark_bot_name'"))?.value ?? nameOf("main");
  if (primary)
    out.push({ id: "main", name: main ?? "主助手", description: "本人的主助手：提问、交代事项、交办任务，通知也从这里发", userId: OWNER, userName: await userName(app, OWNER), agent: "assistant", enabled: primary.enabled, appId: primary.appId, connected: !!nameOf("main"), dailyRuns: null, todayRuns: counts.get(channelOf("main")) ?? 0, ownerOpenId: null });
  for (const b of bindings)
    out.push({ id: b.id, name: b.name ?? nameOf(b.id) ?? b.id, description: describe(app, b), userId: ownerOf(b), userName: await userName(app, ownerOf(b)), agent: b.agent, enabled: b.enabled, appId: b.appId, connected: !!nameOf(b.id), dailyRuns: b.dailyRuns ?? null, todayRuns: counts.get(channelOf(b.id)) ?? 0, ownerOpenId: b.ownerOpenId ?? null });
  return out;
}

/** The user an assistant's bot belongs to (the owner for the main bot and bots without one). */
export function assistantOwner(app: App, bot: string): string {
  if (bot === "main") return OWNER;
  const b = assistantChannel("lark")?.bindings(app).find((x) => x.id === bot);
  return b ? ownerOf(b) : OWNER;
}

/** A turn in this channel would go over the assistant's daily limit: what to tell the sender; null when it may run. */
export async function overDailyLimit(app: App, channel: string): Promise<string | null> {
  if (!channel.startsWith("lark:")) return null;
  const b = assistantChannel("lark")?.bindings(app).find((x) => x.id === channel.slice(5));
  if (!b?.dailyRuns) return null;
  return ((await todayRuns(app, channel)).get(channel) ?? 0) >= b.dailyRuns ? `这个助手今天的次数用完了（每天 ${b.dailyRuns} 次），明天再来，或找${ownerOf(b) === OWNER ? "它的主人" : await userName(app, ownerOf(b))}调整。` : null;
}

async function save(app: App, channel: AssistantChannel, bots: AssistantBinding[]) {
  await channel.saveBindings(app, bots);
}

function requireAssistantChannel(): AssistantChannel {
  const channel = assistantChannel("lark");
  if (!channel) throw new HttpError(503, "飞书模块已关闭，不能管理助手");
  return channel;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
function newId(app: App, channel: AssistantChannel, name: string, appId: string) {
  const base = slug(name) || `bot-${appId.slice(-6).toLowerCase()}`;
  const taken = new Set(["main", ...channel.bindings(app).map((b) => b.id)]);
  for (let i = 0; ; i++) {
    const id = i ? `${base}-${i + 1}`.slice(0, 32) : base;
    if (!taken.has(id)) return id;
  }
}

function checkAgent(app: App, agent: string) {
  if (agent !== "assistant" && !findAgentSpec(app, agent)) throw new HttpError(400, `没有名为 ${agent} 的 Agent 档案`);
}
function mine(app: App, channel: AssistantChannel, userId: string, id: string) {
  const b = channel.bindings(app).find((x) => x.id === id);
  if (!b) throw new HttpError(404, id === "main" ? "主助手在 设置 → 渠道 里设置" : "没有这个助手");
  if (userId !== OWNER && ownerOf(b) !== userId) throw new HttpError(403, "只能管理自己的助手");
  return b;
}

export type NewAssistant = { name?: string; description?: string; agent?: string; appId: string; appSecret: string; ownerOpenId?: string; brand?: "feishu" | "lark" };

async function requireBinding(app: App, channel: AssistantChannel, userId: string, appId: string) {
  if (!(await decisionMakers(app, { action: "assistant.bind", ownerId: userId })).includes(userId)) throw new HttpError(403, "当前账号不能绑定助手");
  if (appId === channel.main(app)?.appId || channel.bindings(app).some(b => b.appId === appId)) throw new HttpError(409, "这个飞书应用已经绑定在一个助手上");
}

/** A new assistant for `userId`, on a Feishu bot app they give (or just created by scan). Its bot connects at once. */
export async function createAssistant(app: App, userId: string, input: NewAssistant): Promise<Assistant> {
  const channel = requireAssistantChannel();
  if (!/^cli_[A-Za-z0-9]+$/.test(input.appId)) throw new HttpError(400, "App ID 形如 cli_xxx");
  if (!input.appSecret.trim()) throw new HttpError(400, "需要这个应用的 App Secret");
  await requireBinding(app, channel, userId, input.appId);
  const agent = input.agent || "assistant";
  checkAgent(app, agent);
  // The secret is checked against Feishu before anything is saved; its bot name is the default name.
  const check = await channel.checkApp(input.appId, input.appSecret.trim()).catch((e) => {
    throw new HttpError(400, `飞书不认这组 App ID 和 Secret：${(e as Error).message.slice(0, 160)}`);
  });
  if (check.error) throw new HttpError(400, "无法验证飞书应用，请检查 App ID、App Secret 和机器人权限");
  // Another request may have bound this app while Feishu checked the secret.
  await requireBinding(app, channel, userId, input.appId);
  channel.saveSecret(app.home, { appId: input.appId, appSecret: input.appSecret.trim(), ownerOpenId: input.ownerOpenId, brand: input.brand, name: check.botName });
  const id = newId(app, channel, input.name || check.botName || "", input.appId);
  const bot: AssistantBinding = {
    id, appId: input.appId, agent, enabled: true,
    ...(input.ownerOpenId ? { ownerOpenId: input.ownerOpenId } : {}),
    ...(userId !== OWNER ? { userId } : {}),
    ...(input.name?.trim() ? { name: input.name.trim() } : {}),
    ...(input.description?.trim() ? { description: input.description.trim() } : {}),
  };
  await save(app, channel, [...channel.bindings(app), bot]);
  if (channel.enabled(app)) {
    await channel.startBot(app, id).catch((e) => console.warn(`[omem] 助手 ${id} 的机器人没有连上：`, (e as Error).message));
  }
  return (await listAssistants(app)).find((a) => a.id === id)!;
}

/** Change an assistant: its owner may change what it is; only the node's owner sets the daily limit. */
export async function updateAssistant(app: App, userId: string, id: string, patch: { name?: string; description?: string; agent?: string; enabled?: boolean; dailyRuns?: number | null; ownerOpenId?: string }) {
  const channel = requireAssistantChannel();
  const b = mine(app, channel, userId, id);
  if (patch.ownerOpenId !== undefined && !(await decisionMakers(app, { action: "assistant.bind", ownerId: ownerOf(b) })).includes(userId))
    throw new HttpError(403, "只有助手的主人能更改飞书身份");
  if (patch.agent !== undefined) checkAgent(app, patch.agent);
  if (patch.dailyRuns !== undefined && userId !== OWNER) throw new HttpError(403, "每天的次数由这台 omem 的主人设置");
  const next: AssistantBinding = {
    ...b,
    ...(patch.agent !== undefined ? { agent: patch.agent } : {}),
    ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
    ...(patch.ownerOpenId !== undefined ? { ownerOpenId: patch.ownerOpenId.trim() || undefined } : {}),
    ...(patch.name !== undefined ? { name: patch.name.trim() || undefined } : {}),
    ...(patch.description !== undefined ? { description: patch.description.trim() || undefined } : {}),
    ...(patch.dailyRuns !== undefined ? { dailyRuns: patch.dailyRuns ?? undefined } : {}),
  };
  await save(app, channel, channel.bindings(app).map((x) => (x.id === id ? next : x)));
  if (patch.enabled && !b.enabled && channel.enabled(app)) {
    await channel.startBot(app, id).catch((e) => console.warn(`[omem] 助手 ${id} 的机器人没有连上：`, (e as Error).message));
  }
  return (await listAssistants(app)).find((a) => a.id === id)!;
}

/** Remove an assistant; its conversations stay. Its bot stops answering at the next restart. */
export async function removeAssistant(app: App, userId: string, id: string) {
  const channel = requireAssistantChannel();
  mine(app, channel, userId, id);
  await save(app, channel, channel.bindings(app).filter((x) => x.id !== id));
  return { ok: true };
}

/**
 * A new assistant on a bot app created by scanning in Feishu (the registration flow `omem setup`
 * uses, lark-setup.ts): resolves with the link to open at once; when the person has confirmed there,
 * the app is bound as their assistant and they are told what it still lacks.
 */
export async function scanNewAssistant(app: App, userId: string, input: { name?: string; description?: string; agent?: string }): Promise<{ url: string; expiresInMinutes: number } | { error: string }> {
  const channel = requireAssistantChannel();
  const agent = input.agent || "assistant";
  checkAgent(app, agent);
  const { notify } = await import("../../kernel/asks/notify.ts");
  return await new Promise((resolve) => {
    channel.registerBot({ name: input.name?.trim() || undefined, onQr: (url, expires) => resolve({ url, expiresInMinutes: Math.round(expires / 60) }) })
      .then(async (creds) => dbAfter(async () => {
        const a = await createAssistant(app, userId, { ...input, agent, appId: creds.appId, appSecret: creds.appSecret, ownerOpenId: creds.ownerOpenId, brand: creds.brand });
        await notify(app, { title: `助手「${a.name}」已建好`, body: `飞书机器人 ${creds.appId} 已绑定${a.connected ? "并连上" : "，还没连上（看设置 → 渠道 → 机器人权限与事件）"}。在飞书里搜它的名字，私聊它试试。`, userId, link: "#/account" });
      }))
      .catch((e) => dbAfter(async () => {
        const error = (e as Error).message;
        resolve({ error });
        // Past the link: the person no longer has the page's answer to look at.
        await notify(app, { title: "助手没有建成", body: error.slice(0, 300), userId, link: "#/account" });
      }));
  });
}
