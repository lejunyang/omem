import { currentBot } from "../bot-context.ts";
import type { App } from "../../../../core/app.ts";
import { all, one, run, tx, inTx } from "../../../../core/db.ts";
import { HttpError, now } from "../../../../core/util.ts";
import { larkCli } from "../lark-cli.ts";

/**
 * People seen in Feishu, across the two apps omem talks to Feishu through.
 *
 * open_ids are per app: lark-cli (personal capture) and the bot see different open_ids for the same
 * person, so an id from a captured message cannot be used by the bot. What both sides can agree on:
 * - lark-cli resolves its own open_ids to name and enterprise email (`contact +search-user --user-ids`,
 *   up to 100 at a time, with the permissions capture already has);
 * - the bot resolves an email to the tenant-wide user_id (`contact.user.batchGetId`, permission
 *   `contact:user.id:readonly`) and its own open_ids to user_id and email (`contact.user.get`).
 * So a person is keyed by email; the user_id is what the bot @-mentions with. Ids are stored, not shown:
 * chat text drops them, the web shows the email next to the name.
 */
export type Person = { email: string | null; name: string; cliOpenId: string | null; botOpenId: string | null; userId: string | null };

type Row = { email: string | null; name: string; cli_open_id: string | null; bot_open_id: string | null; user_id: string | null };
const toPerson = (r: Row): Person => ({ email: r.email, name: r.name, cliOpenId: r.cli_open_id, botOpenId: r.bot_open_id, userId: r.user_id });

const ID_COLUMNS = ["email", "cli_open_id", "bot_open_id", "user_id"] as const;

/**
 * Merge what is known about one person into one row. The two apps see a person under different
 * open_ids, so one person often starts as two rows (lark-cli's with the email, the bot's with its
 * open_id and user_id); the moment one fact ties them (the bot reads the email, lark-cli the user_id)
 * they become one row. Rows whose ids contradict (two emails) stay apart: those are two people.
 */
export async function rememberPerson(app: App, p: Partial<Person> & { name?: string }) {
  const given: Record<(typeof ID_COLUMNS)[number], string | null> = {
    email: p.email ? p.email.trim().toLowerCase() : null,
    cli_open_id: p.cliOpenId || null,
    bot_open_id: p.botOpenId || null,
    user_id: p.userId || null,
  };
  const rows = new Map<number, Row & { id: number }>();
  for (const k of ID_COLUMNS) {
    const v = given[k];
    if (!v) continue;
    for (const r of await all<Row & { id: number }>(app.db, `select rowid as id, * from lark_people where ${k === "email" ? "lower(email)" : k} = ?`, v)) rows.set(r.id, r);
  }
  const found = [...rows.values()];
  if (found.length) {
    // What the merged row ends up holding: the new facts first, then each row's own, as long as they agree.
    const merged: Record<string, string | null> = { ...given };
    const keep: (Row & { id: number })[] = [];
    const apart: (Row & { id: number })[] = [];
    for (const r of found) {
      if (ID_COLUMNS.some((k) => merged[k] && r[k] && (k === "email" ? merged[k]!.toLowerCase() !== r[k]!.toLowerCase() : merged[k] !== r[k]))) { apart.push(r); continue; }
      for (const k of ID_COLUMNS) merged[k] ??= r[k];
      keep.push(r);
    }
    if (!keep.length) return;
    const [target, ...rest] = keep;
    // An id a row kept apart already holds is that person's: the row that stays keeps its own.
    for (const r of apart) for (const k of ID_COLUMNS) if (r[k] && merged[k] === r[k]) merged[k] = target[k];
    const name = p.name || target.name || rest.find((r) => r.name)?.name || "";
    const write = async (fn: () => unknown) => (inTx(app.db) ? await fn() : await tx(app.db, fn));
    await write(async () => {
      // The other rows go first: the unique ids they hold move to the one that stays.
      for (const r of rest) await run(app.db, "delete from lark_people where rowid = ?", r.id);
      await run(
        app.db,
        "update lark_people set name = ?, email = ?, cli_open_id = ?, bot_open_id = ?, user_id = ?, updated_at = ? where rowid = ?",
        name, merged.email, merged.cli_open_id, merged.bot_open_id, merged.user_id, now(), target.id,
      );
    });
  } else
    await run(
      app.db,
      "insert into lark_people(email, name, cli_open_id, bot_open_id, user_id, updated_at) values(?,?,?,?,?,?)",
      p.email || null,
      p.name ?? "",
      p.cliOpenId || null,
      p.botOpenId || null,
      p.userId || null,
      now(),
    );
}

export async function peopleByCliIds(app: App, ids: string[]): Promise<Map<string, Person>> {
  if (!ids.length) return new Map();
  const rows = await all<Row>(app.db, `select * from lark_people where cli_open_id in (${ids.map(() => "?").join(",")})`, ...ids);
  return new Map(rows.map((r) => [r.cli_open_id!, toPerson(r)]));
}

/** lark-cli open_ids in a captured message: sender, mentions, and `@name(ou_…)` inside rendered cards. */
export function cliIdsIn(text: string, extra: (string | undefined)[] = []) {
  const ids = new Set(extra.filter((x): x is string => !!x && x.startsWith("ou_")));
  for (const m of text.matchAll(/@[^@\n]{1,60}?\((ou_[0-9a-f]{32})\)/g)) ids.add(m[1]);
  return [...ids];
}

/** Names and emails for lark-cli open_ids not seen before (100 per call). Failures are not fatal: names stay as they are. */
export async function learnCliPeople(app: App, ids: string[]) {
  const known = await peopleByCliIds(app, ids);
  const unknown = [...new Set(ids)].filter((id) => !known.get(id)?.email);
  for (let i = 0; i < unknown.length; i += 100) {
    try {
      const v = await larkCli(["contact", "+search-user", "--user-ids", unknown.slice(i, i + 100).join(","), "--as", "user"], 60_000);
      for (const u of (v.data?.users ?? []) as { open_id?: string; user_id?: string; localized_name?: string; enterprise_email?: string; email?: string }[])
        if (u.open_id) await rememberPerson(app, { cliOpenId: u.open_id, name: u.localized_name ?? "", email: u.enterprise_email || u.email || null, userId: u.user_id || null });
    } catch (e) {
      console.warn(`[omem] 查飞书联系人失败：${(e as Error).message}`);
      return;
    }
  }
}

/** For the bot's own open_ids (sender or mentions of a message it received). */
export async function learnBotPerson(app: App, client: any, openId: string) {
  const known = await one<Row>(app.db, "select * from lark_people where bot_open_id = ?", openId);
  if (known?.user_id && known.email) return toPerson(known);
  try {
    const r = await client.contact.user.get({ path: { user_id: openId }, params: { user_id_type: "open_id" } });
    const u = r.data?.user;
    if (!u) return known ? toPerson(known) : null;
    await rememberPerson(app, { botOpenId: openId, name: u.name, email: u.enterprise_email || u.email || null, userId: u.user_id || null });
    return toPerson((await one<Row>(app.db, "select * from lark_people where bot_open_id = ?", openId))!);
  } catch {
    return known ? toPerson(known) : null;
  }
}

/** A complete group member list has no match; ordinary mentions may omit this recipient. */
export class ChatMemberAbsentError extends HttpError {
  readonly who: string;
  constructor(who: string) {
    super(400, `目标群成员列表已完整读取，没有“${who}”；普通 @ 可跳过此人并继续发送。`);
    this.who = who;
  }
}

/**
 * Who the bot should @: a name, email, known bot-side id or "all". Capture-side open_ids
 * must never be passed through. Group membership can resolve a name without directory access.
 */
export async function resolveMention(app: App, who: string, chatId?: string | null): Promise<{ name: string; userId: string; email: string | null; bot?: boolean } | { all: true }> {
  const w = who.trim().replace(/^@/, "");
  if (w === "all" || w === "所有人") return { all: true };
  if (w.startsWith("cli_")) throw new HttpError(400, "app_id 不能用于 @ 机器人；请用机器人在本应用收到的 @ 消息里的名字或 open_id。");
  let rows: Row[];
  if (w.includes("@")) rows = await all<Row>(app.db, "select * from lark_people where lower(email) = lower(?)", w);
  else rows = await all<Row>(app.db, "select * from lark_people where user_id = ? or bot_open_id = ? or name = ?", w, w, w);
  const byEmail = new Map<string, Row>();
  for (const r of rows) byEmail.set(r.email ?? r.user_id ?? r.bot_open_id ?? r.cli_open_id ?? r.name, r);
  const list = [...byEmail.values()];
  // A bot-side open_id alone can belong to another bot, which the human member list omits.
  // Preserve known explicit IDs and these open-id-only identities; all other names are local to the chat.
  const r = list[0];
  // bot_open_id is the main bot's id for a person; the other bots (lark.bots) can only use user_id.
  const main = currentBot() === "main";
  const knownId = list.length === 1 && (r.user_id === w || (main && r.bot_open_id === w));
  const openIdOnly = main && list.length === 1 && r.bot_open_id && !r.user_id && !r.email;
  if (chatId && !w.includes("@") && !knownId && !openIdOnly) {
    const member = await mentionInChat(app, chatId, w);
    if (member) return member;
    // The member API excludes bots. Check mentions using THIS bot's identity,
    // rather than reusing an open_id read by the personal capture app.
    if (!list.some((r) => r.user_id || r.email)) {
      const mentioned = await mentionInHistory(app, chatId, w);
      if (mentioned) return mentioned;
    }
    if (w.startsWith("ou_")) throw new HttpError(400, "无法在目标群核实这个 open_id；不能用采集应用的 open_id 代替机器人应用的身份。");
    throw new ChatMemberAbsentError(w);
  }
  if (list.length > 1) throw new HttpError(400, `“${w}”有 ${list.length} 条同名联系人记录，尚未核实是否同一人：${list.map((r) => `${r.name}（${r.email ?? "无邮箱"}）`).join("、")}。用邮箱指定是哪一位。`);
  if (r?.user_id) return { name: r.name, userId: r.user_id, email: r.email };
  if (main && r?.bot_open_id?.startsWith("ou_")) return { name: r.name, userId: r.bot_open_id, email: r.email };
  const email = r?.email ?? (w.includes("@") ? w : null);
  if (!email) throw new HttpError(400, `不认识“${w}”：没有在飞书消息里见过这个人，给出邮箱才能 @ 他`);
  const { larkClient } = await import("../messages/lark-send.ts");
  let userId: string | undefined;
  try {
    const res = await larkClient().contact.user.batchGetId({ data: { emails: [email], include_resigned: false }, params: { user_id_type: "user_id" } });
    if (res.code) throw Object.assign(new Error(res.msg ?? "查询失败"), { response: { data: res } });
    userId = res.data?.user_list?.[0]?.user_id;
  } catch (e) {
    const x = e as { response?: { data?: { code?: number; msg?: string } }; message: string };
    const msg = `${x.response?.data?.code ?? ""} ${x.response?.data?.msg ?? x.message}`;
    throw new HttpError(400, /99991672|contact:user\.id/.test(msg) ? "机器人缺少按邮箱查人的权限（contact:user.id:readonly）：运行 omem lark bot-permissions 补齐" : `按邮箱查人失败：${msg}`);
  }
  // Email lookups only see people inside the bot app's availability scope.
  if (!userId)
    throw new HttpError(
      400,
      `机器人按邮箱查不到 ${email} 的 user_id。若对方在目标群，可改用明确的群成员姓名（工具会核对群成员，重名时拒绝）；邮箱查询需要机器人通讯录权限及应用可用范围。不要拿采集应用的 open_id 代替。`,
    );
  await rememberPerson(app, { email, userId, name: r?.name ?? "" });
  return { name: r?.name || email.split("@")[0], userId, email };
}

/**
 * Recent explicit mentions in the target chat, read by the sending bot's app. Only asked for someone
 * the member list (which leaves bots out) does not have: what it finds is taken for a bot (`bot`).
 */
async function mentionInHistory(app: App, chatId: string, who: string) {
  const { larkClient } = await import("../messages/lark-send.ts");
  const client = larkClient();
  if (!client.im?.message?.list) return null;
  const key = `lark_chat_mention:${currentBot()}:${chatId}:${who}`;
  const cached = await one<{ value: string }>(app.db, "select value from kv where key = ?", key);
  if (cached) {
    const known = JSON.parse(cached.value) as { name: string; userId: string; at: number };
    if (Date.now() - known.at < 10 * 60_000) return { name: known.name, userId: known.userId, email: null, bot: true };
  }
  const matches = new Map<string, string>();
  const seen = new Set<string>();
  let token: string | undefined;
  // Bound the lookup to 200 recent messages; do not scan years of chat history to send an @.
  for (let page = 0; page < 4; page++) {
    const r = await client.im.message.list({ params: { container_id_type: "chat", container_id: chatId, sort_type: "ByCreateTimeDesc", page_size: 50, ...(token ? { page_token: token } : {}) } });
    if (r.code || !r.data) throw new HttpError(400, `读取目标群的历史提及失败（${r.code ?? "无数据"}）：需要发送机器人的群消息读取权限，不能改用个人采集应用的 open_id。`);
    for (const m of r.data.items ?? []) {
      if (m.chat_id && m.chat_id !== chatId) continue;
      for (const mention of m.mentions ?? []) {
        const id = mention.id;
        if (typeof id !== "string" || !id.startsWith("ou_") || (mention.id_type && mention.id_type !== "open_id")) continue;
        if (id === who || mention.name === who) matches.set(id, mention.name || who);
      }
    }
    if (r.data.has_more === false) break;
    if (!r.data.has_more || !r.data.page_token || seen.has(r.data.page_token)) throw new HttpError(400, "目标群的历史提及分页不完整，无法核实 @ 对象。");
    const next: string = r.data.page_token;
    token = next;
    seen.add(next);
  }
  if (matches.size > 1) throw new HttpError(400, `目标群的近期消息里有 ${matches.size} 个不同身份叫“${who}”，不能按名字猜 @ 对象。`);
  const match = [...matches][0];
  if (!match) return null;
  const [userId, name] = match;
  await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", key, JSON.stringify({ userId, name, at: Date.now() }));
  return { name, userId, email: null, bot: true };
}

async function mentionInChat(app: App, chatId: string, who: string) {
  const { larkClient } = await import("../messages/lark-send.ts");
  const client = larkClient();
  // open_ids are per app: the other bots list members by the tenant-wide user_id.
  const main = currentBot() === "main";
  const matches = new Map<string, string>();
  const seen = new Set<string>();
  let token: string | undefined;
  for (let page = 0; page < 100; page++) {
    const r = await client.im.chatMembers.get({ path: { chat_id: chatId }, params: { member_id_type: main ? "open_id" : "user_id", page_size: 100, ...(token ? { page_token: token } : {}) } });
    if (r.code) throw new HttpError(400, `读取目标群成员失败（${r.code}）：需要机器人有查看群成员权限并在群内。`);
    if (!r.data || r.data.trigger_security_conf_limit) throw new HttpError(400, "目标群成员列表不完整，无法确认 @ 对象。请用已核实的邮箱或机器人侧 ID。");
    for (const m of r.data.items ?? []) {
      if (typeof m.member_id !== "string" || (main && !m.member_id.startsWith("ou_"))) continue;
      if (m.name === who || m.member_id === who) matches.set(m.member_id, m.name ?? who);
    }
    if (r.data.has_more === false) {
      if (matches.size > 1) throw new HttpError(400, `目标群有 ${matches.size} 位“${who}”，请用邮箱或已核实的机器人侧 ID 指定，不能按名字猜。`);
      const match = [...matches][0];
      if (!match) return null;
      const [id, name] = match;
      await rememberPerson(app, main ? { botOpenId: id, name } : { userId: id, name });
      return { name, userId: id, email: null };
    }
    if (!r.data.has_more || !r.data.page_token || seen.has(r.data.page_token)) break;
    token = r.data.page_token;
    seen.add(token!);
  }
  throw new HttpError(400, "目标群成员分页未完成，无法确认 @ 对象。请稍后重试或用已核实的邮箱或机器人侧 ID。");
}

type Resolved = Awaited<ReturnType<typeof resolveMention>>;

/**
 * Put real @-mentions into text: `@名字` written in the text becomes the mention tag; people not written
 * get one at the start. Text messages use `<at user_id>`, cards (Markdown) `<at id>`; both take user_id.
 */
export function applyMentions(text: string, people: Resolved[], kind: "text" | "card") {
  let out = text;
  const lead: string[] = [];
  for (const p of people) {
    const tag = "all" in p ? (kind === "text" ? '<at user_id="all"></at>' : "<at id=all></at>") : kind === "text" ? `<at user_id="${p.userId}">${p.name}</at>` : `<at id=${p.userId}></at>`;
    const names = "all" in p ? ["all", "所有人"] : [p.name, p.email].filter((x): x is string => !!x);
    const at = names.map((n) => `@${n}`).find((n) => out.includes(n));
    if (at) out = out.replace(at, tag);
    else lead.push(tag);
  }
  return lead.length ? `${lead.join(" ")} ${out}` : out;
}

/**
 * The same for a card: an `@名字` already written in one of its Markdown elements becomes the real
 * mention there (once per person); only people not written anywhere get a line of mentions on top.
 * Otherwise the card shows the person twice: the real @ on top and the written name below.
 */
export function applyCardMentions(card: Record<string, unknown>, people: Resolved[]): Record<string, unknown> {
  const out = structuredClone(card);
  const lead: string[] = [];
  const markdowns: { content: string }[] = [];
  const walk = (v: unknown) => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    if (o.tag === "markdown" && typeof o.content === "string") markdowns.push(o as { content: string });
    for (const x of Object.values(o)) walk(x);
  };
  walk(out.body);
  for (const p of people) {
    const tag = "all" in p ? "<at id=all></at>" : `<at id=${p.userId}></at>`;
    const names = ("all" in p ? ["all", "所有人"] : [p.name, p.email].filter((x): x is string => !!x)).map((n) => `@${n}`);
    const hit = markdowns.map((m) => ({ m, at: names.find((n) => m.content.includes(n)) })).find((x) => x.at);
    if (hit) hit.m.content = hit.m.content.replace(hit.at!, tag);
    else lead.push(tag);
  }
  if (!lead.length) return out;
  const body = (out.body ?? {}) as { elements?: unknown[] };
  return { ...out, body: { ...body, elements: [{ tag: "markdown", content: lead.join(" ") }, ...(body.elements ?? [])] } };
}

/** Who a name is in a chat, for a while: cards are updated again and again with the same text. */
const MEMBER_CACHE_MS = 10 * 60_000;
const memberCache = new Map<string, { id: string | null; until: number }>();

/** `@名字` in text the bot posts: the run of name characters after it (a space, punctuation or another @ ends it). */
const AT_NAME = /@([^\s@<>，。、；：！？,.;:!?（）()【】「」“”"']{1,20})/g;

/**
 * Every `@名字` in an answer the bot posts into a group becomes a real mention (`<at id>`, cards and
 * Markdown) when the person can be placed: first those this exchange is about (`known`: name → id the
 * bot can use), then the chat's members (resolveMention checks them). Each person once; a name written
 * again stays a name, and one it cannot place stays as written. A name run on into the next words
 * (“@小李确认下”) takes the longest prefix that is a known person.
 */
export async function realMentions(app: App, text: string, chatId: string | null | undefined, known: Record<string, string> = {}): Promise<string> {
  let out = text;
  const done = new Set<string>();
  const isPerson = async (n: string) => n in known || !!await one(app.db, "select 1 from lark_people where name = ? limit 1", n);
  // Code (```…``` and `…`) keeps its @ (decorators, emails in snippets): never a person to look up.
  const code = [...text.matchAll(/```[\s\S]*?```|`[^`\n]*`/g)].map((c) => [c.index!, c.index! + c[0].length]);
  const inCode = (i: number) => code.some(([a, b]) => i >= a && i < b);
  // omem's own bots keep their name as written (lark-bots.ts renders the @s between them): “@小王的助理”
  // is not 小王 followed by “的助理”.
  let bots: string[] = [];
  try {
    bots = (await (await import("../bot/lark-bots.ts")).botRoster(app)).map((b) => b.name).filter(Boolean);
  } catch { /* no bot set up */ }
  for (const m of [...text.matchAll(AT_NAME)]) {
    if (inCode(m.index!) || (m.index! > 0 && /[A-Za-z0-9._%+-]/.test(text[m.index! - 1]))) continue;
    const run = m[1];
    if (bots.some((b) => run.startsWith(b))) continue;
    let name = run;
    for (let n = Math.min(run.length, 12); n >= 2; n--) if (await isPerson(run.slice(0, n))) { name = run.slice(0, n); break; }
    if (done.has(name)) continue;
    done.add(name);
    let id: string | null = known[name] ?? null;
    const inChat = async (n: string) => {
      const key = `${currentBot()}|${chatId}|${n}`;
      const hit = memberCache.get(key);
      if (hit && hit.until > Date.now()) return hit.id;
      let id: string | null = null;
      try {
        const r = await resolveMention(app, n, chatId!);
        id = "all" in r ? null : r.userId;
      } catch {
        id = null;
      }
      memberCache.set(key, { id, until: Date.now() + MEMBER_CACHE_MS });
      return id;
    };
    if (!id && chatId) id = await inChat(name);
    // A name run on into the next words that nobody here knew yet: the chat's members, longest prefix first.
    if (!id && chatId && name === run)
      for (let n = Math.min(run.length - 1, 6); n >= 2 && !id; n--) {
        id = await inChat(run.slice(0, n));
        if (id) name = run.slice(0, n);
      }
    if (!id) continue;
    const tag = `<at id=${id}></at>`;
    // The first time it is written outside code and not inside an email becomes the mention; later
    // ones stay plain names. Written right after the same @ (one already put in front), it is that @
    // again and goes away instead of standing there as a second name.
    let first = !out.includes(tag);
    out = replaceStandalone(out, `@${name}`, () => {
      if (!first) return name;
      first = false;
      return tag;
    });
    out = out.replace(new RegExp(`(${tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=\\s)`), "$1");
  }
  return out;
}

/** Replace `needle` where it stands on its own: not in code, not right after letters or digits (an email). */
function replaceStandalone(text: string, needle: string, by: () => string) {
  const code = [...text.matchAll(/```[\s\S]*?```|`[^`\n]*`/g)].map((c) => [c.index!, c.index! + c[0].length]);
  let out = "";
  let from = 0;
  for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + needle.length)) {
    if (code.some(([a, b]) => i >= a && i < b) || (i > 0 && /[A-Za-z0-9._%+-]/.test(text[i - 1]))) continue;
    out += text.slice(from, i) + by();
    from = i + needle.length;
  }
  return out + text.slice(from);
}
