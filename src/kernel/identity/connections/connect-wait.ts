import { seqFilter } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { one, run, dbAfter } from "../../../core/db.ts";
import { notify } from "../../asks/notify.ts";
import { json, now, webLink } from "../../../core/util.ts";
import { activeUser, findUser, OWNER, userName } from "../../../core/users.ts";
import { canResumeLogin } from "../run-subjects.ts";
import { usableFeatures } from "./connections.ts";
import { featuresOf, scopesFor } from "../features.ts";
import { loginProvider } from "./providers.ts";
import { findConnection } from "../vault.ts";

/**
 * A run needed a platform as its person and could not (not connected, the connection expired, a
 * feature or scope not granted). Instead of “去账号页连接”, they get a link that opens the login page
 * with what is missing already ticked; the request is remembered, and once their authorization comes
 * back with it, the conversation it came from goes on by itself (an `[授权]` turn, like an answer).
 * Feishu first (members' runs); any connected platform the same way (a plugin's `ctx.needAccess`).
 */
type Waiting = { provider?: string; conversationId: string; features: string[]; scopes: string[]; reason: string; at: string; runId?: string; offeredFeatures?: string[]; offeredScopes?: string[]; noticeId?: string };
/** A request older than this is not picked up again: the person has moved on. */
const KEEP_MS = 6 * 3600_000;
const key = (userId: string) => `connect_wait:${userId}`;
const providerOf = (w: Waiting) => w.provider ?? "lark";
const labelOf = (provider: string) => provider === "lark" ? "飞书" : loginProvider(provider)?.label ?? provider;

async function waiting(app: App, userId: string): Promise<Waiting[]> {
  const list = json<Waiting[]>((await one<{ value: string }>(app.db, "select value from kv where key = ?", key(userId)))?.value, []);
  return list.filter((w) => Date.now() - Date.parse(w.at) < KEEP_MS);
}
async function save(app: App, userId: string, list: Waiting[]) {
  if (!list.length) await run(app.db, "delete from kv where key = ?", key(userId));
  else await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", key(userId), JSON.stringify(list.slice(-10)));
}

const knownFeatures = (features: string[], provider = "lark") => [...new Set(features)].filter((f) => featuresOf(provider).some((x) => x.id === f));

/** The page that asks for exactly this: the login page, which also turns features on for someone already logged in. */
export function connectLink(app: App, features: string[], scopes: string[] = [], provider = "lark") {
  const q = new URLSearchParams({ provider });
  if (features.length) q.set("features", features.join(","));
  if (scopes.length) q.set("scopes", scopes.join(","));
  return webLink(app, `#/login?${q}`);
}

/**
 * Record what the run was refused for and tell the person (a card in their private chat with the link);
 * returns the message for the agent: the link to pass on, and that the work resumes by itself.
 * `provider` defaults to Feishu.
 */
export async function needConnection(app: App, userId: string, runId: string | null | undefined, what: { provider?: string; features?: string[]; scopes?: string[]; requiredScopes?: string[]; reason: string }) {
  const provider = what.provider ?? "lark";
  const label = labelOf(provider);
  const chat = runId ? (await one<{ c: string | null }>(app.db, "select json_extract(input, '$.conversationId') c from runs where id = ?", runId))?.c : null;
  const conversationId = chat && runId && await canResumeLogin(app, userId, chat, runId) ? chat : null;
  const list = conversationId ? await waiting(app, userId) : [];
  const pending = list.find((w) => w.conversationId === conversationId && providerOf(w) === provider);
  // Calls in one turn can add requirements. A new turn can be about a different task.
  const previous = pending?.runId === runId ? pending : undefined;
  const alreadyOffered = previous?.offeredFeatures ?? [];
  const coveredScopes = new Set([...scopesFor(provider, alreadyOffered), ...(previous?.offeredScopes ?? [])]);
  const covered = what.requiredScopes?.length && what.requiredScopes.every((s) => coveredScopes.has(s));
  const features = knownFeatures([...alreadyOffered, ...(covered ? [] : what.features ?? [])], provider);
  const scopes = [...new Set([...(previous?.offeredScopes ?? []), ...(what.scopes ?? [])])];
  const link = connectLink(app, features, scopes, provider);
  const labels = features.map((f) => featuresOf(provider).find((x) => x.id === f)?.label ?? f);
  const asked = [...labels.map((l) => `「${l}」`), ...scopes].join("、") || label;
  const name = await userName(app, userId);
  let noticeId = pending?.noticeId;
  if (!noticeId || link !== connectLink(app, pending?.offeredFeatures ?? [], pending?.offeredScopes ?? [], provider)) {
    try {
      noticeId = (await notify(app, { userId, tone: "warning", title: `${label}授权：助手需要你确认`, body: `${what.reason}，需要你给 omem 授权${asked}。打开链接用${label}确认就行${conversationId ? "，授权完成后助手会接着做刚才的事" : ""}。`, link, urgency: "normal", replaces: noticeId })).id;
    } catch { /* A person without a channel still gets the link through the agent's reply. */ }
  }
  if (conversationId) {
    const requiredFeatures = knownFeatures([...(previous?.features ?? []), ...(what.requiredScopes ? [] : what.features ?? [])], provider);
    const requiredScopes = [...new Set([...(previous?.scopes ?? []), ...(what.requiredScopes ?? what.scopes ?? [])])];
    await save(app, userId, [...list.filter((w) => w !== pending), { ...(provider === "lark" ? {} : { provider }), conversationId, runId: runId ?? undefined, features: requiredFeatures, scopes: requiredScopes, offeredFeatures: features, offeredScopes: scopes, noticeId, reason: what.reason, at: now() }]);
  }
  const linkPart = /^https?:/.test(link) ? `授权链接：${link}` : `授权页面在 omem 网页的 ${link}（omem 没有配置对外网址，链接只能写成这样）`;
  return `${name}${what.reason}，需要授权${asked}。已私聊发给对方；你在回复里也把这个链接给他：${linkPart}。告诉他打开后用${label}确认${conversationId ? "，授权完成后你会自动接着做，不用再说一遍" : "，授权后再让你试一次"}。不要换别的方式绕过。`;
}

/**
 * What authorizing again in omem cannot fix (an organization that restricts the app, an app not
 * installed on a repository): the person gets a notice with the platform's own page; nothing waits.
 */
export async function needOutsideAccess(app: App, userId: string, what: { provider: string; reason: string; link: string }) {
  const label = labelOf(what.provider);
  const name = await userName(app, userId);
  try {
    await notify(app, { userId, tone: "warning", title: `${label}：需要你去处理权限`, body: `${what.reason}。这一步要在${label}上处理（打开链接申请或授权），omem 这边重新授权解决不了。`, link: what.link, urgency: "normal" });
  } catch { /* The agent's reply still carries the link. */ }
  return `${name}${what.reason}。已私聊告诉对方；你在回复里也把这个链接给他：${what.link}。这要在${label}上申请或授权，处理好以后让他叫你再试一次。不要换别的方式绕过。`;
}

/** Their authorization came back: conversations that waited for what it now carries go on. */
export async function connectionGranted(app: App, userId: string, provider: string) {
  // The owner's Feishu goes through lark-cli; their connection rows come and go with logging in.
  if (provider === "lark" && userId === OWNER) return;
  if (!activeUser(await findUser(app, userId))) return;
  const all = await waiting(app, userId);
  const list = all.filter((w) => providerOf(w) === provider);
  if (!list.length) return;
  const granted = async (w: Waiting, c: Awaited<ReturnType<typeof findConnection>>) => {
    if (!c || c.status !== "active") return false;
    const have = new Set(await usableFeatures(app, c)), scopes = new Set(c.scopes);
    return w.features.every((f) => have.has(f)) && w.scopes.every((s) => scopes.has(s));
  };
  const connection = await findConnection(app, userId, provider);
  const ready = await seqFilter(list, w => granted(w, connection));
  if (!ready.length) return;
  await save(app, userId, all.filter((w) => !ready.includes(w)));
  const label = labelOf(provider);
  for (const w of ready) {
    void import("../../agent/session/inbox.ts")
      .then(({ receive }) => dbAfter(async () => {
        if (!await canResumeLogin(app, userId, w.conversationId, w.runId) || !await granted(w, await findConnection(app, userId, provider))) return;
        return receive(app, { conversationId: w.conversationId, text: `[授权] ${await userName(app, userId)}已在${label}完成授权。接着做刚才因为没有授权没做成的事（${w.reason}），做完照常回复。`, userId, fromAsk: true });
      }))
      .catch((e) => console.warn(`[omem] 授权后接着做没有开始：${(e as Error).message}`));
  }
}
