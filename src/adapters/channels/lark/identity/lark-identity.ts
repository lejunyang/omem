import type { App } from "../../../../core/app.ts";
import { all, one, run } from "../../../../core/db.ts";
import { notifyHost } from "../../../../kernel/asks/notify.ts";
import { emailHolder, linkIdentity, normalEmail, resolveIdentity, updateUser, userName } from "../../../../core/users.ts";
import { audit } from "../../../../kernel/identity/permissions.ts";
import { larkCli } from "../lark-cli.ts";
import { learnBotPerson, learnCliPeople, rememberPerson } from "./lark-people.ts";
import { larkConfig } from "../module/config.ts";

/** How long a sender no account matched is left alone, unless the accounts change first. */
const MISS_TTL_MS = 24 * 3600_000;

/**
 * The owner adds colleagues by email or by name (settings → members, or `add_users` from an @);
 * the open_id the bot sees them under comes later, when they first talk to it. That first message
 * ties the two together: the bot reads who the open_id is (its own directory access), and an account
 * waiting for exactly this person takes the identity. Without it a person the owner already added
 * would still be answered as a guest until they logged in.
 *
 * Matched, in order: the directory email equals the account's; when the bot cannot read the person
 * (outside the app's contact range, yet in a group with the bot), the same message read through the
 * owner's lark-cli names the sender in the owner's directory, whose email is compared instead; the
 * tenant-wide user_id the bot gets for the account's email equals the sender's (works without email
 * permission); the name, for an account added without an email, when exactly one such account has it.
 * Only accounts with no Feishu identity of this bot yet take part. Two candidates: none is taken and
 * the owner is told. A sender nothing matched is looked at again when the accounts change, or a day later.
 */
export async function claimLarkSender(app: App, client: any, sender: { openId: string; userId?: string | null; name?: string; message?: { id: string; chatId: string } }): Promise<string | null> {
  const known = await resolveIdentity(app, "lark", sender.openId);
  if (known) return known;
  // A real guest writes again and again: look again only when the accounts have changed.
  const accounts = (await one<{ v: string }>(app.db, "select count(*) || ':' || coalesce(max(created_at), '') || ':' || coalesce(max(email), '') as v from users"))!.v;
  const missKey = `lark_claim_miss:${sender.openId}`;
  const missed = (await one<{ value: string }>(app.db, "select value from kv where key = ?", missKey))?.value?.split("|");
  if (missed?.[0] === accounts && Date.now() - Number(missed[1]) < MISS_TTL_MS) return null;
  const miss = async () => { await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", missKey, `${accounts}|${Date.now()}`); return null; };

  if (sender.userId || sender.name) await rememberPerson(app, { botOpenId: sender.openId, userId: sender.userId || null, name: sender.name ?? "" });
  const person = await learnBotPerson(app, client, sender.openId);
  const userId = person?.userId ?? sender.userId ?? null;
  const name = person?.name || sender.name || "";
  const viaMessage = person?.email ? null : await emailFromMessage(app, sender.openId, sender.message, { name, userId });
  const email = normalEmail(person?.email ?? viaMessage);

  const appId = larkConfig(app).appId ?? null;
  const open = await all<{ id: string; name: string; email: string | null }>(
    app.db,
    `select id, name, email from users u where kind = 'person' and status = 'active' and disabled_at is null and id != 'owner'
       and not exists (select 1 from identities i where i.user_id = u.id and i.channel = 'lark' and i.kind = 'alias' and (i.app_id is null or i.app_id = ?))`,
    appId,
  );
  let by: "email" | "message" | "user_id" | "name" | null = null;
  let hits = email ? open.filter((u) => u.email === email) : [];
  if (hits.length) by = viaMessage ? "message" : "email";
  if (!hits.length && userId) {
    const withEmail = open.filter((u) => u.email);
    const ids = await userIdsOf(app, client, withEmail.map((u) => u.email!));
    hits = withEmail.filter((u) => ids.get(u.email!) === userId);
    if (hits.length) by = "user_id";
  }
  if (!hits.length && name) {
    hits = open.filter((u) => !u.email && u.name === name);
    if (hits.length) by = "name";
  }
  if (!hits.length) return miss();
  if (hits.length > 1) {
    await notifyHost(app, { title: "飞书上的人对应了多个账号", body: `${name || sender.openId} 找机器人了，${hits.map((u) => `${u.name}（${u.id}）`).join("、")} 都可能是他，没有自动对应：设置 → 成员 里改掉重复的名字或邮箱。`, link: "#/settings?tab=members", urgency: "normal" });
    return miss();
  }
  const u = hits[0];
  await linkIdentity(app, u.id, "lark", sender.openId, { kind: "alias", appId, display: name, verified: by !== "name" });
  if (!u.email && email && !await emailHolder(app, email, u.id)) await updateUser(app, u.id, { email });
  await audit(app, "system", "lark.identity.claim", u.id, { openId: sender.openId, by, email, name });
  const how = by === "email" ? `飞书通讯录的邮箱 ${email}` : by === "message" ? `你的飞书读到的同一条消息的发送人（邮箱 ${email}）` : by === "user_id" ? `账号邮箱 ${u.email} 在飞书上就是他` : `名字「${name}」（账号没有邮箱，按名字对应的）`;
  await notifyHost(app, { title: "预建的账号已对应到飞书", body: `${name || u.name} 第一次找机器人，按${how}对应到账号 ${await userName(app, u.id)}（${u.id}），之后按他的空间权限回答，不再当访客。不对的话在 设置 → 成员 解除。`, link: "#/settings?tab=members", urgency: "later" });
  return u.id;
}

/**
 * The sender's email through the owner's own Feishu: the bot's message id read with lark-cli names the
 * sender under the owner's open_id, which the owner's directory resolves to an email. Only the exact
 * message in the same chat, sent by a person, counts; the two ids are then remembered as one person.
 */
async function emailFromMessage(app: App, botOpenId: string, message: { id: string; chatId: string } | undefined, known: { name: string; userId: string | null }) {
  if (!message) return null;
  try {
    const v = await larkCli(["im", "+messages-mget", "--message-ids", message.id, "--no-reactions", "--as", "user", "--format", "json"], 20_000);
    const m = ((v?.data?.messages ?? []) as { message_id?: string; chat_id?: string; sender?: { id?: string; id_type?: string; sender_type?: string } }[])
      .find((x) => x.message_id === message.id && x.chat_id === message.chatId);
    const cliOpenId = m?.sender?.sender_type === "user" && m.sender.id_type === "open_id" && m.sender.id?.startsWith("ou_") ? m.sender.id : null;
    if (!cliOpenId) return null;
    await learnCliPeople(app, [cliOpenId]);
    const email = (await one<{ email: string | null }>(app.db, "select email from lark_people where cli_open_id = ?", cliOpenId))?.email ?? null;
    if (email) await rememberPerson(app, { botOpenId, cliOpenId, email, name: known.name, userId: known.userId });
    return email;
  } catch {
    return null;
  }
}

/** The tenant-wide user_id for each email, by the bot (`contact:user.id:readonly`); what it cannot read is left out. */
export async function userIdsOf(app: App, client: any, emails: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const todo: string[] = [];
  for (const e of emails) {
    const id = (await one<{ user_id: string | null }>(app.db, "select user_id from lark_people where lower(email) = ? and user_id is not null", e))?.user_id;
    if (id) out.set(e, id);
    else todo.push(e);
  }
  for (let i = 0; i < todo.length; i += 50) {
    try {
      const r = await client.contact.user.batchGetId({ data: { emails: todo.slice(i, i + 50), include_resigned: false }, params: { user_id_type: "user_id" } });
      if (r?.code) break;
      for (const x of (r?.data?.user_list ?? []) as { email?: string; user_id?: string }[]) {
        const e = normalEmail(x.email);
        if (!e || !x.user_id) continue;
        out.set(e, x.user_id);
        await rememberPerson(app, { email: e, userId: x.user_id });
      }
    } catch {
      break;
    }
  }
  return out;
}
