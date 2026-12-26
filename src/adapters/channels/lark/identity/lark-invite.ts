import { seqFilter, seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { all, one, run, withinTx, dbTurn } from "../../../../core/db.ts";
import { HttpError } from "../../../../core/util.ts";
import { OWNER, userName } from "../../../../core/users.ts";
import { audit } from "../../../../kernel/identity/permissions.ts";
import { larkCli } from "../lark-cli.ts";
import { learnCliPeople, peopleByCliIds, rememberPerson } from "./lark-people.ts";
import { larkConfig } from "../module/config.ts";

/**
 * Adding people and bots to the owner's groups. The one general way to do it (`lark_invite`): people go
 * in through omem's bot when it is in the group, otherwise as the owner (lark-cli, user identity).
 * People wait for the owner's OK on a card that lists every group and every person (members of omem
 * ask through the same card), except that someone may have the bot add people to the very group they
 * are talking to it in; bots omem can name join directly unless `lark.invite.botApproval`.
 * Rules bring omem's own bot in through `inviteOwnBot`, which uses the same call.
 * A new group (`lark_chat_create`) is made by omem's bot instead, owned by whoever asked (the owner or a
 * member): it needs no one's identity but the bot's, so members may ask for one too.
 *
 * Ids are lark-cli's own (user identity): open_ids of people (`ou_…`, the ones capture sees, not the
 * bot app's) and app_ids of bots (`cli_…`).
 */

export type Invitee = { openId: string; name: string; email: string | null };
export type BotInvitee = { appId: string; name: string };
export type ResolvedInvite = { chatId: string; chatName: string; people: Invitee[]; bots: BotInvitee[] };
export type InviteSpec = { chat_id: string; people?: string[]; bots?: string[] };

/** One request takes at most this many people, or this many bots (Feishu's limits). */
const PEOPLE_PER_CALL = 50;
const BOTS_PER_CALL = 5;

// ---- bots seen in the owner's groups ------------------------------------------------------

const KNOWN_BOTS = "lark_known_bots";

/** Bots seen in some group of the owner's: app_id → name. */
export async function knownBots(app: App): Promise<Record<string, string>> {
  const v = (await one<{ value: string }>(app.db, "select value from kv where key = ?", KNOWN_BOTS))?.value;
  try {
    return v ? (JSON.parse(v) as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** Remember the names of bots in a group's member list (rules/engine.ts `chatBots`). */
export async function rememberBots(app: App, bots: { appId?: string; name: string }[]) {
  const seen = bots.filter((b): b is BotInvitee => !!b.appId?.startsWith("cli_") && !!b.name.trim());
  if (!seen.length) return;
  await withinTx(app.db, async () => {
    const known = await knownBots(app);
    let changed = false;
    for (const b of seen)
      if (known[b.appId] !== b.name) {
        known[b.appId] = b.name;
        changed = true;
      }
    if (changed) await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", KNOWN_BOTS, JSON.stringify(known));
  });
}

/** omem's own bots: the main one (`self`) and `lark.bots`, with the names they told us. */
async function ownBots(app: App): Promise<(BotInvitee & { ref: string })[]> {
  const name = async (key: string, dflt: string) => (await one<{ value: string }>(app.db, "select value from kv where key = ?", key))?.value ?? dflt;
  const out: (BotInvitee & { ref: string })[] = [];
  const cfg = larkConfig(app);
  if (cfg.appId) out.push({ ref: "self", appId: cfg.appId, name: await name("lark_bot_name", "omem 的机器人") });
  for (const b of cfg.bots) out.push({ ref: b.id, appId: b.appId, name: await name(`lark_bot_name:${b.id}`, b.id) });
  return out;
}

// ---- resolving --------------------------------------------------------------------------

type CliUser = { open_id?: string; localized_name?: string; name?: string; enterprise_email?: string; email?: string; department?: unknown; is_cross_tenant?: boolean };

const nameOf = (u: CliUser) => {
  const n = String(u.localized_name ?? u.name ?? "").trim();
  return n && n !== u.open_id ? n : "";
};
const emailOf = (u: CliUser) => u.enterprise_email || u.email || null;
const deptOf = (u: CliUser) => (typeof u.department === "string" ? u.department : u.department && typeof u.department === "object" ? String((u.department as { name?: unknown }).name ?? "") : "");

async function searchUsers(args: string[]): Promise<CliUser[]> {
  const v = await larkCli(["contact", "+search-user", ...args, "--as", "user", "--format", "json"], 60_000);
  return ((v?.data?.users ?? v?.users ?? []) as CliUser[]).filter((u) => typeof u.open_id === "string" && u.open_id.startsWith("ou_"));
}

function candidates(users: CliUser[]) {
  return users.map((u) => `${nameOf(u) || "（无名字）"}（${emailOf(u) ?? "无邮箱"}${deptOf(u) ? `，${deptOf(u)}` : ""}${u.is_cross_tenant ? "，外部" : ""}，${u.open_id}）`).join("；");
}

/** A person by open_id, email or name; throws a message for the agent when not exactly one. */
async function resolvePerson(app: App, who: string, directory: "cli" | "main"): Promise<Invitee> {
  const memberApp = directory === "main";
  const w = who.trim();
  if (!w) throw new Error("空的成员");
  type Row = { name: string; email: string | null; cli_open_id: string };
  if (w.startsWith("ou_")) {
    const local = !memberApp && await one<Row>(app.db, "select name, email, cli_open_id from lark_people where cli_open_id = ? and name != ''", w);
    if (local) return { openId: w, name: local.name, email: local.email };
    let users: CliUser[] = [];
    try {
      users = await searchUsers(["--user-ids", w]);
    } catch (e) {
      throw new Error(`“${w}”查不到名字（${(e as Error).message}）`);
    }
    const u = users.find((x) => x.open_id === w);
    if (!u || !nameOf(u)) throw new Error(`“${w}”取不到名字：卡片上要让本人认出是谁。确认这是本人身份（lark-cli）下的 open_id，或改用邮箱`);
    if (!memberApp) await rememberPerson(app, { cliOpenId: w, name: nameOf(u), email: emailOf(u) });
    return { openId: w, name: nameOf(u), email: emailOf(u) };
  }
  const email = w.includes("@");
  const rows = memberApp ? [] : email
    ? await all<Row>(app.db, "select name, email, cli_open_id from lark_people where lower(email) = lower(?) and cli_open_id is not null and name != ''", w)
    : await all<Row>(app.db, "select name, email, cli_open_id from lark_people where name = ? and cli_open_id is not null", w);
  const ids = [...new Set(rows.map((r) => r.cli_open_id))];
  if (ids.length === 1) return { openId: rows[0].cli_open_id, name: rows[0].name, email: rows[0].email };
  let users: CliUser[];
  try {
    users = await searchUsers(["--query", w, "--page-size", "30"]);
  } catch (e) {
    throw new Error(`“${w}”查通讯录失败（${(e as Error).message}）`);
  }
  const hits = users.filter((u) => (email ? [u.enterprise_email, u.email].some((x) => x && x.toLowerCase() === w.toLowerCase()) : nameOf(u) === w));
  const unique = [...new Map(hits.map((u) => [u.open_id!, u])).values()];
  if (unique.length === 1) {
    const u = unique[0];
    if (!memberApp) await rememberPerson(app, { cliOpenId: u.open_id, name: nameOf(u) || w, email: emailOf(u) });
    return { openId: u.open_id!, name: nameOf(u) || w, email: emailOf(u) };
  }
  if (unique.length > 1) throw new Error(`“${w}”有 ${unique.length} 个人：${candidates(unique)}。用 open_id 或邮箱指明是哪一位，不要猜`);
  throw new Error(`通讯录里没有${email ? "邮箱是" : "叫"}“${w}”的人${users.length ? `（相近的：${candidates(users.slice(0, 5))}）` : ""}`);
}

/** A bot by `self`, an id in `lark.bots`, an app_id or a name. */
async function resolveBot(app: App, ref: string, seen: Record<string, string>): Promise<BotInvitee> {
  const w = ref.trim();
  const own = await ownBots(app);
  const mine = own.find((b) => b.ref === w || b.appId === w);
  if (mine) return { appId: mine.appId, name: mine.name };
  if (w === "self") throw new Error("没有配置 omem 的飞书机器人（lark.appId）");
  if (w.startsWith("cli_")) {
    if (seen[w]) return { appId: w, name: seen[w] };
    throw new Error(`不知道 ${w} 是哪个机器人：传 bots_seen_in（它已经在的群），读到它的名字后才能拉`);
  }
  const all = new Map<string, string>();
  for (const b of own) if (b.name === w) all.set(b.appId, b.name);
  for (const [appId, name] of Object.entries(seen)) if (name === w) all.set(appId, name);
  if (all.size === 1) {
    const [appId, name] = [...all][0];
    return { appId, name };
  }
  if (all.size > 1) throw new Error(`有 ${all.size} 个机器人叫“${w}”：${[...all.keys()].join("、")}。用 app_id 指明`);
  throw new Error(`不认识机器人“${w}”：传 bots_seen_in（它已经在的群）让我读到它，或用 self 指 omem 自己的机器人`);
}

/** A group the owner is in, with its name. */
export async function readChat(chatId: string, verifyMembership = false): Promise<string> {
  if (!/^oc_[A-Za-z0-9]+$/.test(chatId)) throw new Error(`${chatId} 不是群的 chat_id（oc_…）：用 lark_read 的 im +chat-search 查`);
  let v: any;
  try {
    v = await larkCli(["im", "chats", "get", "--chat-id", chatId, "--as", "user", "--format", "json"], 60_000);
  } catch (e) {
    throw new Error(`读不到群 ${chatId}（${(e as Error).message}）：本人要在群里`);
  }
  const d = v?.data ?? v;
  if (d?.chat_mode === "p2p") throw new Error(`${chatId} 是单聊，${verifyMembership ? "不能绑定" : "不能拉人"}`);
  if (d?.chat_status && d.chat_status !== "normal") throw new Error(`群 ${chatId} 已解散`);
  const name = String(d?.name ?? "").trim();
  if (!name && !d?.chat_mode) throw new Error(`读不到群 ${chatId} 的信息：本人要在群里`);
  if (verifyMembership) {
    if (d?.chat_mode !== "group" && d?.chat_mode !== "topic") throw new Error(`无法确认 ${chatId} 是群`);
    const member = await larkCli(["api", "GET", `/open-apis/im/v1/chats/${chatId}/members/is_in_chat`, "--as", "user"], 60_000).catch(() => null);
    if ((member?.data ?? member)?.is_in_chat !== true) throw new Error(`无法确认本人在群 ${chatId} 里，不能绑定`);
  }
  return name || chatId;
}

/**
 * Tool arguments → groups with names, people with names and emails, bots with names. Every problem
 * is collected and thrown at once (400), so the agent fixes them in one go.
 */
export async function resolveInvites(app: App, invites: InviteSpec[], botsSeenIn: string[] = []): Promise<ResolvedInvite[]> {
  const problems: string[] = [];
  if (botsSeenIn.length) {
    const { chatBots } = await import("./forward-group.ts");
    for (const id of botsSeenIn) {
      const bots = await chatBots(app, id);
      if (!bots) problems.push(`bots_seen_in：读不到群 ${id} 的机器人列表（本人要在群里）`);
    }
  }
  const seen = await knownBots(app);
  const people = new Map<string, Promise<Invitee | Error>>();
  const person = (w: string) => {
    if (!people.has(w)) people.set(w, dbTurn(() => resolvePerson(app, w, "cli")).catch((e: Error) => e));
    return people.get(w)!;
  };
  const out: ResolvedInvite[] = [];
  for (const inv of invites) {
    let chatName = inv.chat_id;
    try {
      chatName = await readChat(inv.chat_id);
    } catch (e) {
      problems.push((e as Error).message);
    }
    const ps: Invitee[] = [];
    for (const w of inv.people ?? []) {
      const r = await person(w);
      if (r instanceof Error) problems.push(`群「${chatName}」：${r.message}`);
      else if (!ps.some((p) => p.openId === r.openId)) ps.push(r);
    }
    const bs: BotInvitee[] = [];
    for (const w of inv.bots ?? []) {
      try {
        const b = await resolveBot(app, w, seen);
        if (!bs.some((x) => x.appId === b.appId)) bs.push(b);
      } catch (e) {
        problems.push(`群「${chatName}」：${(e as Error).message}`);
      }
    }
    if (!ps.length && !bs.length && !(inv.people?.length || inv.bots?.length)) problems.push(`群「${chatName}」：没有要拉的人或机器人`);
    out.push({ chatId: inv.chat_id, chatName, people: ps, bots: bs });
  }
  if (problems.length) throw new HttpError(400, `有 ${problems.length} 处要改，改好后整个重新调用：\n${problems.map((p, i) => `${i + 1}. ${p}`).join("\n")}`);
  return out;
}

// ---- adding -----------------------------------------------------------------------------

type AddResult = { invalid: string[]; notExisted: string[]; pending: string[] };

/** Add members to a chat as the owner: one call, at most 50 people or 5 bots. The one lark-cli call for it. */
export async function addChatMembers(chatId: string, kind: "open_id" | "user_id" | "app_id", ids: string[]): Promise<AddResult> {
  const v = await larkCli(["im", "chat.members", "create", "--chat-id", chatId, "--member-id-type", kind, "--succeed-type", "1", "--data", JSON.stringify({ id_list: ids }), "--as", "user"], 60_000);
  const d = v?.data ?? v ?? {};
  const list = (x: unknown) => (Array.isArray(x) ? x.map(String) : []);
  return { invalid: list(d.invalid_id_list), notExisted: list(d.not_existed_id_list), pending: list(d.pending_approval_id_list) };
}

export type InviteOutcome = { chatId: string; chatName: string; added: string[]; byBot: string[]; invalid: string[]; notExisted: string[]; pending: string[]; left: string[]; leftOpenIds: string[]; error?: string; /** Whose Feishu identity added the rest: absent for the owner. */ as?: string };

/** A person's id for omem's bot: its own open_id for the main bot, else the tenant-wide user_id. */
async function botIdOf(app: App, bot: string, openId: string): Promise<{ type: "open_id" | "user_id"; id: string } | null> {
  const row = await one<{ bot_open_id: string | null; user_id: string | null }>(app.db, "select bot_open_id, user_id from lark_people where cli_open_id = ?", openId);
  if (bot === "main" && row?.bot_open_id) return { type: "open_id", id: row.bot_open_id };
  return row?.user_id ? { type: "user_id", id: row.user_id } : null;
}

/**
 * Add people as omem's bot, which works only in a group the bot is in (and that lets it add members).
 * Returns the lark-cli open_ids it added or left pending; the rest are for the owner's identity.
 */
async function addPeopleAsBot(app: App, bot: string, chatId: string, people: Invitee[]): Promise<{ added: string[]; pending: string[] }> {
  const { botAddFailure, larkClientFor } = await import("../messages/lark-send.ts");
  const out = { added: [] as string[], pending: [] as string[] };
  for (const type of ["open_id", "user_id"] as const) {
    const ids = new Map<string, string>();
    for (const p of people) {
      const b = await botIdOf(app, bot, p.openId);
      if (b?.type === type) ids.set(b.id, p.openId);
    }
    for (let i = 0; i < ids.size; i += PEOPLE_PER_CALL) {
      const batch = [...ids.keys()].slice(i, i + PEOPLE_PER_CALL);
      let r: { code?: number; data?: { invalid_id_list?: string[]; not_existed_id_list?: string[]; pending_approval_id_list?: string[] } };
      try {
        r = await larkClientFor(bot).im.chatMembers.create({ path: { chat_id: chatId }, params: { member_id_type: type, succeed_type: 1 }, data: { id_list: batch } });
      } catch (error) {
        // Not in the group, no right to add members there, the bot not connected: the owner's identity takes over.
        console.error(`[lark] 机器人拉人进群 ${chatId} 没成，改用本人身份：${botAddFailure(error)}`);
        return out;
      }
      if (r.code || !r.data) return out;
      const failed = new Set([...(r.data.invalid_id_list ?? []), ...(r.data.not_existed_id_list ?? [])]);
      const pending = new Set(r.data.pending_approval_id_list ?? []);
      for (const id of batch) {
        if (failed.has(id)) continue;
        (pending.has(id) ? out.pending : out.added).push(ids.get(id)!);
      }
    }
  }
  return out;
}

/**
 * Run resolved invites group by group; one group failing leaves the others alone. People go in through
 * omem's bot first (`bot`, when it is in the group); whoever it could not add goes in as the owner,
 * unless `ownerIdentity` is false (no approval to act as the owner): then they are reported as `left`.
 * The person's identity is whoever the call runs as on Feishu (`asLarkUser`); `as` names a member
 * when that is them, for the record and the report.
 */
export async function runInvites(app: App, resolved: ResolvedInvite[], opts: { runId?: string | null; approved?: boolean; bot?: string | null; ownerIdentity?: boolean; requestedBy?: string; as?: string } = {}): Promise<InviteOutcome[]> {
  const { asOwner } = await import("./lark-auth.ts");
  const outcomes: InviteOutcome[] = [];
  for (const r of resolved) {
    const label = new Map<string, string>([...r.people.map((p) => [p.openId, p.email ? `${p.name}（${p.email}）` : p.name] as const), ...r.bots.map((b) => [b.appId, `机器人 ${b.name}`] as const)]);
    const o: InviteOutcome = { chatId: r.chatId, chatName: r.chatName, added: [], byBot: [], invalid: [], notExisted: [], pending: [], left: [], leftOpenIds: [], ...(opts.as && opts.as !== OWNER && { as: await userName(app, opts.as) }) };
    let people = r.people;
    if (opts.bot !== null && people.length && larkConfig(app).appId) {
      const viaBot = await addPeopleAsBot(app, opts.bot ?? "main", r.chatId, people);
      o.byBot.push(...viaBot.added);
      o.pending.push(...viaBot.pending);
      const done = new Set([...viaBot.added, ...viaBot.pending]);
      people = people.filter((p) => !done.has(p.openId));
    }
    const asOwnerToo = opts.ownerIdentity !== false;
    if (!asOwnerToo) o.leftOpenIds.push(...people.map((p) => p.openId));
    const batches: ["open_id" | "app_id", string[]][] = [];
    if (asOwnerToo) for (let i = 0; i < people.length; i += PEOPLE_PER_CALL) batches.push(["open_id", people.slice(i, i + PEOPLE_PER_CALL).map((p) => p.openId)]);
    for (let i = 0; i < r.bots.length; i += BOTS_PER_CALL) batches.push(["app_id", r.bots.slice(i, i + BOTS_PER_CALL).map((b) => b.appId)]);
    const errors: string[] = [];
    for (const [kind, ids] of batches) {
      try {
        const res = await asOwner(app, "把人拉进群", () => addChatMembers(r.chatId, kind, ids), { feature: "chat-invite" });
        const failed = new Set([...res.invalid, ...res.notExisted, ...res.pending]);
        o.added.push(...ids.filter((id) => !failed.has(id)));
        o.invalid.push(...res.invalid);
        o.notExisted.push(...res.notExisted);
        o.pending.push(...res.pending);
      } catch (e) {
        errors.push(`${ids.map((id) => label.get(id) ?? id).join("、")}：${(e as Error).message}`);
      }
    }
    if (errors.length) o.error = errors.join("；");
    if (r.bots.length) (await import("./forward-group.ts")).forgetChatBots(r.chatId);
    const named = (ids: string[]) => ids.map((id) => label.get(id) ?? id);
    await audit(app, opts.as ?? OWNER, "lark.invite", r.chatId, {
      runId: opts.runId ?? null,
      ...(opts.as && opts.as !== OWNER && { as: opts.as }),
      approved: !!opts.approved,
      ...(opts.requestedBy && opts.requestedBy !== OWNER && { requestedBy: opts.requestedBy }),
      chat: r.chatName,
      people: r.people,
      bots: r.bots,
      result: { added: named(o.added), byBot: named(o.byBot), invalid: named(o.invalid), notExisted: named(o.notExisted), pending: named(o.pending), left: named(o.leftOpenIds), error: o.error ?? null },
    });
    o.added = named(o.added);
    o.byBot = named(o.byBot);
    o.invalid = named(o.invalid);
    o.notExisted = named(o.notExisted);
    o.pending = named(o.pending);
    o.left = named(o.leftOpenIds);
    outcomes.push(o);
  }
  return outcomes;
}

/** The outcomes, a few lines per group, for the agent to tell the owner. */
export function describeOutcomes(outcomes: InviteOutcome[]) {
  return outcomes
    .map((o) => {
      const lines: string[] = [];
      if (o.byBot.length) lines.push(`已用机器人把 ${o.byBot.join("、")} 拉进「${o.chatName}」（${o.chatId}）`);
      if (o.added.length) lines.push(`已用${o.as ? `${o.as}的` : "本人"}身份把 ${o.added.join("、")} 拉进「${o.chatName}」（${o.chatId}）`);
      if (!lines.length) lines.push(`「${o.chatName}」（${o.chatId}）：没有拉进任何人`);
      if (o.pending.length) lines.push(`  等群主或管理员审批：${o.pending.join("、")}`);
      if (o.invalid.length) lines.push(`  无效（离职、不可见或应用未启用）：${o.invalid.join("、")}`);
      if (o.notExisted.length) lines.push(`  不存在：${o.notExisted.join("、")}`);
      if (o.left.length) lines.push(`  机器人拉不进（不在群里或群里只许群主和管理员拉人）：${o.left.join("、")}`);
      if (o.error) lines.push(`  失败：${o.error}`);
      return lines.join("\n");
    })
    .join("\n");
}

/** What the owner approves: every group, every person and bot, and why. */
export function inviteQuestion(resolved: ResolvedInvite[], reason: string, requester?: string) {
  const groups = resolved.map((r) => {
    const who = [...r.people.map((p) => `- ${p.name}${p.email ? `（${p.email}）` : ""}`), ...r.bots.map((b) => `- 机器人 ${b.name}`)];
    return `**「${r.chatName}」**\n${who.join("\n")}`;
  });
  const n = resolved.reduce((s, r) => s + r.people.length + r.bots.length, 0);
  const who = requester === "" ? `以你的身份把下面 ${n} 个成员拉进你所在的 ${resolved.length} 个群？机器人在群里时由机器人拉，拉不进的用你的身份拉。` : requester ? `${requester} 请助手把下面 ${n} 个成员拉进 ${resolved.length} 个群。机器人在群里时由机器人拉，拉不进的用你的身份拉，可以吗？` : `以你的身份把下面 ${n} 个成员拉进 ${resolved.length} 个群？机器人在群里时由机器人拉。`;
  return `${who}\n\n原因：${reason}\n\n${groups.join("\n\n")}\n\n批准后一次全部执行；只想拉其中一部分就拒绝并说明。`;
}

// ---- a new group, made by omem's bot -------------------------------------------------------

export type NewChatSpec = { name: string; description?: string; people: string[]; bots?: string[] };
/** A person as one bot knows them: the tenant-wide user_id, and for the main bot its own open_id. */
type BotIds = { userId?: string; openId?: string };
export type ResolvedNewChat = { name: string; description: string; people: (Invitee & { ids: BotIds })[]; bots: BotInvitee[]; owner: BotIds & { name: string } };
export type NewChatOutcome = { chatId: string; name: string; owner: string; added: string[]; failed: string[]; bots: string[] };

async function botIdsOf(app: App, bot: string, cliOpenId: string): Promise<BotIds> {
  const row = await one<{ bot_open_id: string | null; user_id: string | null }>(app.db, "select bot_open_id, user_id from lark_people where cli_open_id = ?", cliOpenId);
  return { ...(row?.user_id && { userId: row.user_id }), ...(bot === "main" && row?.bot_open_id && { openId: row.bot_open_id }) };
}

/**
 * Who asked, as `bot` knows them: they own the new group. The owner by the open_id the bot was set up
 * with, a member by the open_id the main bot saw them under; and the tenant-wide user_id when known.
 */
async function requesterIds(app: App, bot: string, userId: string): Promise<BotIds> {
  const { larkOwnerOpenId, larkClientFor } = await import("../messages/lark-send.ts");
  const { findUser } = await import("../../../../core/users.ts");
  const { larkOpenIdOf } = await import("./open-id.ts");
  const own = userId === OWNER ? larkOwnerOpenId(app, bot) : bot === "main" ? await larkOpenIdOf(app, userId) : undefined;
  const mainOpenId = userId === OWNER ? larkConfig(app).ownerOpenId : await larkOpenIdOf(app, userId);
  let uid = mainOpenId ? (await one<{ user_id: string | null }>(app.db, "select user_id from lark_people where bot_open_id = ? and user_id is not null", mainOpenId))?.user_id : null;
  const email = (await findUser(app, userId))?.email?.trim().toLowerCase();
  if (!uid && email) {
    const { userIdsOf } = await import("./lark-identity.ts");
    uid = (await userIdsOf(app, larkClientFor(bot), [email]).catch(() => new Map<string, string>())).get(email) ?? null;
  }
  return { ...(uid && { userId: uid }), ...(own && { openId: own }) };
}

/**
 * Tool arguments → people and bots with names, and who will own the group. Like `resolveInvites`, every
 * problem is thrown at once. Only the personal CLI directory needs translation to the bot's ids.
 */
export async function resolveNewChat(app: App, spec: NewChatSpec, requester: string, bot: string, directory: "cli" | "main"): Promise<ResolvedNewChat> {
  const memberApp = directory === "main";
  const problems: string[] = [];
  const ownerName = requester === OWNER ? "本人" : await userName(app, requester);
  const owner = await requesterIds(app, bot, requester).catch((): BotIds => ({}));
  if (!owner.userId && !owner.openId) problems.push(`${ownerName}在 omem 的机器人那边还没有飞书身份（没私聊过机器人，账号也没有查得到的邮箱），定不了群主：先私聊一次 omem 的机器人`);
  const found: Invitee[] = [];
  for (const w of spec.people) {
    try {
      const p = await resolvePerson(app, w, directory);
      if (!found.some((x) => x.openId === p.openId)) found.push(p);
    } catch (e) {
      problems.push((e as Error).message);
    }
  }
  const seen = await knownBots(app);
  const bots: BotInvitee[] = [];
  const self = bot === "main" ? larkConfig(app).appId : larkConfig(app).bots.find((b) => b.id === bot)?.appId;
  for (const w of spec.bots ?? []) {
    try {
      const b = await resolveBot(app, w, seen);
      // The bot making the group is in it already.
      if (b.appId !== self && !bots.some((x) => x.appId === b.appId)) bots.push(b);
    } catch (e) {
      problems.push((e as Error).message);
    }
  }
  if (bots.length > BOTS_PER_CALL - 1) problems.push(`新群里最多再拉 ${BOTS_PER_CALL - 1} 个机器人（omem 的机器人自己占一个）`);
  // The bot names people by the tenant-wide user_id: by email for whoever it has not seen yet.
  const missing = memberApp ? [] : await seqFilter(found, async p => {
    const ids = await botIdsOf(app, bot, p.openId);
    return !ids.userId && !ids.openId && !p.email;
  });
  if (missing.length) {
    const keys = missing.map(p => p.openId);
    await learnCliPeople(app, keys);
    const learned = await peopleByCliIds(app, keys);
    for (const p of missing) p.email = learned.get(p.openId)?.email ?? null;
  }
  const noId = memberApp ? [] : await seqFilter(found, async (p) => !(await botIdsOf(app, bot, p.openId)).userId && p.email);
  if (noId.length) {
    const { larkClientFor } = await import("../messages/lark-send.ts");
    const { userIdsOf } = await import("./lark-identity.ts");
    const ids = await userIdsOf(app, larkClientFor(bot), noId.map((p) => p.email!.trim().toLowerCase())).catch(() => new Map<string, string>());
    for (const p of noId) {
      const id = ids.get(p.email!.trim().toLowerCase());
      if (id) await rememberPerson(app, { cliOpenId: p.openId, userId: id, email: p.email, name: p.name });
    }
  }
  // The member's connected account is in the main app itself, never in the personal CLI's id space.
  const people = await seqMap(found, async (p) => ({ ...p, ids: memberApp ? { openId: p.openId } : await botIdsOf(app, bot, p.openId) }));
  for (const p of people)
    if (!p.ids.userId && !p.ids.openId) problems.push(`${p.name}${p.email ? `（${p.email}）` : ""}：omem 的机器人查不到这个人（通讯录里没有邮箱，或机器人没有 contact:user.id:readonly 权限），拉不进新群`);
  if (problems.length) throw new HttpError(400, `有 ${problems.length} 处要改，改好后整个重新调用：\n${problems.map((p, i) => `${i + 1}. ${p}`).join("\n")}`);
  // Whoever asks owns the group already: naming themself again adds nothing.
  const rest = people.filter((p) => !((p.ids.userId && p.ids.userId === owner.userId) || (p.ids.openId && p.ids.openId === owner.openId)));
  return { name: spec.name.trim(), description: spec.description?.trim() ?? "", people: rest, bots, owner: { ...owner, name: ownerName } };
}

/**
 * Make the group as omem's bot (`bot`) in one call, the people in it from the start: whoever asked owns
 * it and the bot stays as an administrator (it posts there and can be asked to add people later). The
 * member list is read back to tell who is in. `uuid` makes a retried call return the same group instead
 * of a second one (Feishu keeps it 10 hours).
 */
export async function createChatAsBot(app: App, r: ResolvedNewChat, opts: { bot?: string | null; uuid: string; runId?: string | null; approved?: boolean; requestedBy: string }): Promise<NewChatOutcome> {
  const bot = opts.bot || "main";
  const { larkClientFor } = await import("../messages/lark-send.ts");
  const client = larkClientFor(bot);
  // One kind of id per call: the tenant-wide user_id when the owner and everyone have one, else the bot's open_ids.
  const all = [r.owner, ...r.people.map((p) => p.ids)];
  const type: "user_id" | "open_id" = all.every((x) => x.userId) ? "user_id" : all.every((x) => x.openId) ? "open_id" : r.owner.userId ? "user_id" : "open_id";
  const idOf = (x: BotIds) => (type === "user_id" ? x.userId : x.openId);
  const inCall = r.people.filter((p) => idOf(p.ids));
  const label = (p: Invitee) => (p.email ? `${p.name}（${p.email}）` : p.name);
  const appId = bot === "main" ? larkConfig(app).appId : larkConfig(app).bots.find(b => b.id === bot)?.appId;
  const auditIt = (target: string, extra: Record<string, unknown>) =>
    audit(app, OWNER, "lark.chat-create", target, { runId: opts.runId ?? null, approved: !!opts.approved, ...(opts.requestedBy !== OWNER && { requestedBy: opts.requestedBy }), name: r.name, people: r.people.map(({ ids: _ids, ...p }) => p), bots: r.bots, ...extra });
  let res: { code?: number; msg?: string; data?: { chat_id?: string } };
  try {
    res = (await client.im.chat.create({
      params: { user_id_type: type, set_bot_manager: true, uuid: opts.uuid },
      data: {
        name: r.name,
        ...(r.description && { description: r.description }),
        owner_id: idOf(r.owner),
        user_id_list: inCall.map((p) => idOf(p.ids)!),
        ...(r.bots.length && { bot_id_list: r.bots.map((b) => b.appId) }),
        chat_mode: "group",
        chat_type: "private",
      },
    } as never)) as typeof res;
  } catch (e) {
    res = { code: -1, msg: (e as Error).message };
  }
  const chatId = res?.data?.chat_id;
  if (res?.code || !chatId) {
    const why = `${res?.code ?? ""} ${res?.msg ?? ""}`.trim();
    await auditIt(r.name, { appId, error: why });
    const scope = /99991672|99991679|permission|scope|权限/i.test(why) ? "。omem 的机器人缺建群的权限（im:chat:create）：在 omem setup → 渠道 → 飞书 更新机器人的权限，发布新版本后再试" : "";
    throw new HttpError(502, `建群失败（飞书：${why.slice(0, 200) || "没有返回群 id"}）${scope}`);
  }
  // Who is in now (the call itself does not say who it could not add); unreadable: take the call at its word.
  let members: Set<string> | null = new Set();
  try {
    let page: string | undefined;
    do {
      const m = (await client.im.chatMembers.get({ path: { chat_id: chatId }, params: { member_id_type: type, page_size: 100, ...(page && { page_token: page }) } } as never)) as { code?: number; data?: { items?: { member_id?: string }[]; has_more?: boolean; page_token?: string } };
      if (m?.code) throw new Error(String(m.code));
      for (const it of m?.data?.items ?? []) if (it.member_id) members.add(it.member_id);
      page = m?.data?.has_more ? m.data.page_token : undefined;
    } while (page);
  } catch {
    members = null;
  }
  const isIn = (p: (typeof r.people)[number]) => !!idOf(p.ids) && (!members || members.has(idOf(p.ids)!));
  const out: NewChatOutcome = {
    chatId,
    name: r.name,
    owner: r.owner.name,
    added: r.people.filter(isIn).map(label),
    failed: r.people.filter((p) => !isIn(p)).map(label),
    bots: r.bots.map((b) => b.name),
  };
  (await import("./forward-group.ts")).forgetChatBots(chatId);
  await auditIt(chatId, { appId, result: { added: out.added, failed: out.failed } });
  return out;
}

/** What the requester approves when the call was not their own words this turn. */
export function newChatQuestion(r: ResolvedNewChat, reason: string, message?: string) {
  const who = [...r.people.map((p) => `- ${p.name}${p.email ? `（${p.email}）` : ""}`), ...r.bots.map((b) => `- 机器人 ${b.name}`)];
  return `用 omem 的机器人新建群「${r.name}」，你当群主，拉进下面 ${who.length} 个成员？\n\n原因：${reason}\n\n${who.join("\n")}${message ? `\n\n建好后机器人在群里先说：\n${message}` : ""}\n\n批准后一次全部执行；名单要改就拒绝并说明。`;
}

export function describeNewChat(o: NewChatOutcome) {
  const lines = [`已用 omem 的机器人建群「${o.name}」（${o.chatId}），群主是${o.owner}，机器人是管理员`];
  if (o.added.length) lines.push(`  拉进了：${o.added.join("、")}`);
  if (o.bots.length) lines.push(`  机器人：${o.bots.join("、")}`);
  if (o.failed.length) lines.push(`  没拉进（离职、不可见、外部联系人，或机器人只认得 ta 的另一种 id）：${o.failed.join("、")}；要的话用 lark_invite 再拉`);
  return lines.join("\n");
}

/** Add omem's own bot to a chat as whoever the call runs as (`asLarkUser`), and say what Feishu made of it. */
export async function addOwnBot(app: App, chatId: string): Promise<AddResult> {
  const appId = larkConfig(app).appId;
  if (!appId) throw new HttpError(400, "没有配置飞书机器人（lark.appId）");
  const result = await addChatMembers(chatId, "app_id", [appId]);
  (await import("./forward-group.ts")).forgetChatBots(chatId);
  return result;
}

/**
 * Add omem's own bot to a chat the owner is in, as the owner. Only for what the owner set up
 * themself: a rule's action (rules/actions.ts, rules/forward.ts).
 */
export async function inviteOwnBot(app: App, chatId: string, options?: { requireJoined: boolean }) {
  const result = await addOwnBot(app, chatId);
  if (options?.requireJoined) {
    if (result.pending.length) throw new Error("邀请正在等群管理员批准，批准后请重新提交");
    if (result.invalid.length || result.notExisted.length) throw new Error("飞书没有把机器人加入群聊，请检查群的加人限制");
  }
}
