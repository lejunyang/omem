import { seqFilter, seqFlatMap, seqMap, seqSome } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { all, one, run, tx } from "../../core/db.ts";
import { HttpError, json, newId, now, truncate } from "../../core/util.ts";
import { canWrite, findUser, normalEmail, OWNER } from "../../core/users.ts";
import { openIdsOf } from "../../kernel/identity/chat-readers.ts";
import { storedChannelSemantics } from "../../kernel/channels/stored-semantics.ts";
import { isOwner } from "../../kernel/identity/permissions.ts";
import { readableSourceIdsFor, spacesWithCapabilityFor } from "../../kernel/identity/visibility/readers.ts";
import { classify, closedClassOf } from "../../kernel/modules/context-classes.ts";
import { contextActive } from "../../kernel/modules/context-state.ts";
import { anchorHolder, refreshAnchors } from "./links/cite-anchors.ts";
import { indexItems } from "../search/rows/store.ts";
import { chatName } from "../../kernel/agent/run/run-scope.ts";
import { PEOPLE_DIR, personEmail, personSlug, WORK_STATE_SPACE } from "../work/work-state.ts";
import { findItem, isClosed } from "../items/store.ts";
import { itemAccess } from "../items/access.ts";
import { chatFollowChoices } from "../items/work/chat-follow-state.ts";
import { checkLineRefs, listFindings, refsVisible, readerIds, visibleFindingItem, parseLineRef, type Finding, type LineRef, type SourceReaders, type Writer } from "./findings.ts";
import { sourceText } from "./store.ts";
import { recordHref, recordTag } from "../shared/addresses/record.ts";
import { erasing } from "../shared/erased.ts";
import { flagsFromMeta } from "./guard.ts";
import { effectiveLevel, notesOf, notesOn } from "./intake/attention.ts";

/**
 * Profiles of chats and people (docs/v2/context/source-findings.md, 画像): one table of facts, each citing the
 * lines it rests on. A reader is given a fact only when every source it cites is one they may see, so
 * members and guests get the part they may see. A person is keyed by their Feishu email when known
 * (as their card's path is, agents/work-state.ts personSlug), else by their open_id; a chat by its id.
 * How the owner gets on with someone (`style`) is not a shared fact: it stays on the owner's card.
 */

export const CHAT_ASPECTS = ["purpose", "kind", "topic", "driver"] as const;
export const CHAT_KIND_CODES = ["temporary", "project", "duty", "public", "notice"] as const;
type ChatKindCode = (typeof CHAT_KIND_CODES)[number];
export const PERSON_ASPECTS = ["role", "works_on", "key_in"] as const;
export type ProfileAspect = (typeof CHAT_ASPECTS)[number] | (typeof PERSON_ASPECTS)[number];
/** Facts about a topic: they name it. */
export const TOPIC_ASPECTS: ReadonlySet<string> = new Set(["topic", "driver", "key_in"]);
/** One of these at a time per chat or person: a different word on it revises the one there. */
const SINGLE_ASPECTS: ReadonlySet<string> = new Set(["purpose", "kind", "role"]);
/** What a chat is talking about lately goes stale when nothing new cites it for this long. */
export const STALE_DAYS = 14;
/**
 * How long a fact of each aspect stands without anything new citing it: what a chat talks about two
 * weeks, what a person works on three, who drives or is key in a topic a month. A person's role and a
 * chat's purpose and kind do not go stale by time. What a person works on is also over once the item
 * or line it points at is closed.
 */
export const STALE_AFTER_DAYS: Readonly<Record<string, number>> = { topic: STALE_DAYS, works_on: 21, key_in: 30, driver: 30 };
const DAY = 86400_000;

/** As the HTTP API and the tools give it (field names fixed by the API). */
export type ProfileFact = { id: string; aspect: ProfileAspect; kindCode?: ChatKindCode; topic: string | null; text: string; refs: string[]; itemId: string | null; updatedAt: string; stale: boolean; by: string };
export type Profile = { subject: string; name: string | null; facts: ProfileFact[] };

type Row = {
  id: string; subject: string; aspect: string; topic: string | null; text: string; refs: string; run_id: string | null; by: string;
  reason: string | null; retracted: number; revises: string | null; superseded_at: string | null; superseded_by: string | null;
  stale_at: string | null; item_id: string | null; kind_code: ChatKindCode | null; created_at: string; updated_at: string;
};

// ------------------------------------------------------------------ who a subject is

const CHAT_ID = /^oc_[\w-]+$/;
const ID_FORM = /^[\w-]+$/;

type PersonRow = { email: string | null; name: string; cli_open_id: string | null; bot_open_id: string | null; user_id: string | null };

/** The Feishu row of a person by any of their ids. */
async function larkPerson(app: App, id: string) {
  return one<PersonRow>(app.db, "select email, name, cli_open_id, bot_open_id, user_id from lark_people where cli_open_id = ?1 or bot_open_id = ?1 or user_id = ?1 order by email is null limit 1", id);
}

const senderName = async (app: App, id: string) => (await one<{ name: string | null }>(app.db, "select max(sender_name) name from lark_messages where sender_id = ? and sender_name != ''", id))?.name ?? null;

/**
 * A person's key from a Feishu id (open_id of lark-cli or the bot, user_id): their email when it is
 * known, found the way their card's path is (personEmail), else one id of theirs: the address book's
 * lark-cli id when it has them (one row may carry the bot's id and user_id too), else the id itself.
 */
export async function personKey(app: App, openId: string): Promise<string> {
  const id = openId.trim();
  const p = await larkPerson(app, id);
  if (p?.email) return normalEmail(p.email)!;
  const name = p?.name || await senderName(app, id);
  const email = name ? (await personEmail(app, { id, name })).email : null;
  return normalEmail(email) ?? (p ? (p.cli_open_id ?? p.user_id ?? p.bot_open_id ?? id) : id);
}

/** Whether an id is someone the captured Feishu data knows: in the address book, or a person who wrote. */
async function knownPersonId(app: App, id: string) {
  return !!await larkPerson(app, id) || !!await one(app.db, "select 1 from lark_messages where sender_id = ? and sender_kind in ('user','owner') limit 1", id);
}

/** A person by their name, when the address book has exactly one person of that name (else null). */
async function personByName(app: App, name: string): Promise<string | null> {
  const n = name.trim();
  if (!n) return null;
  const { email, namesakes } = await personEmail(app, { name: n });
  if (email && !namesakes) return normalEmail(email);
  const rows = await all<PersonRow>(app.db, "select email, name, cli_open_id, bot_open_id, user_id from lark_people where name = ?", n);
  const id = rows.length === 1 ? rows[0].cli_open_id ?? rows[0].user_id ?? rows[0].bot_open_id : null;
  return id && !namesakes ? await personKey(app, id) : null;
}

/**
 * Every Feishu id a person's key stands for: the ids of the address-book rows with that email, and of
 * rows without an email that come out as the same person (seen by the bot under another app's id).
 * Facts written while an id had no email yet are stored under that id; reading goes by all of them.
 */
export async function personIds(app: App, key: string): Promise<string[]> {
  const ids = new Set<string>();
  const byEmail = key.includes("@");
  const rows = byEmail
    ? await all<PersonRow>(app.db, "select email, name, cli_open_id, bot_open_id, user_id from lark_people where lower(email) = ?", key)
    : await all<PersonRow>(app.db, "select email, name, cli_open_id, bot_open_id, user_id from lark_people where cli_open_id = ?1 or bot_open_id = ?1 or user_id = ?1", key);
  if (!byEmail) ids.add(key);
  const add = (r: PersonRow) => { for (const id of [r.cli_open_id, r.bot_open_id, r.user_id]) if (id) ids.add(id); };
  rows.forEach(add);
  if (byEmail)
    for (const name of new Set(rows.map((r) => r.name).filter(Boolean)))
      for (const r of await all<PersonRow>(app.db, "select email, name, cli_open_id, bot_open_id, user_id from lark_people where name = ? and email is null", name)) {
        const id = r.cli_open_id ?? r.user_id ?? r.bot_open_id;
        if (id && await personKey(app, id) === key) add(r);
      }
  return [...ids];
}

/** The subjects a person's facts may be stored under (their key, and each id of theirs); a chat's is itself. */
export async function subjectsOf(app: App, subject: string): Promise<string[]> {
  if (!subject.startsWith("person:")) return [subject];
  return [...new Set([subject, ...(await personIds(app, subject.slice(7))).map((id) => `person:${id}`)])];
}

const nameSlugOf = (name: string) => name.trim().replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "") || "未命名";

/**
 * The person a card page is about (`people/<名字>-<邮箱前缀>`, as work-state names it), as a subject,
 * or null when no captured Feishu person gives that path.
 */
export async function personOfPage(app: App, page: string): Promise<string | null> {
  let slug = page.trim().replace(/^personal:/, "").replace(/\.md$/, "").replace(/^\/+/, "");
  if (!slug.startsWith(`${PEOPLE_DIR}/`)) return null;
  slug = (await one<{ slug: string }>(app.db, "select slug from page_aliases where space_id = ? and alias = ?", WORK_STATE_SPACE, slug))?.slug ?? slug;
  const rest = slug.slice(PEOPLE_DIR.length + 1);
  if (!rest || rest.includes("/")) return null;
  const title = (await one<{ title: string }>(app.db, "select title from pages where space_id = ? and slug = ?", WORK_STATE_SPACE, slug))?.title?.trim();
  // The name is the title, or the part of the path before the tag (names may contain '-': try each cut).
  const names = new Set<string>(title ? [title] : []);
  const parts = rest.split("-");
  for (let i = parts.length; i >= 1; i--) names.add(parts.slice(0, i).join("-"));
  for (const name of names) {
    const rows = await all<{ email: string | null; cli_open_id: string | null; bot_open_id: string | null; user_id: string | null }>(app.db,
      "select email, cli_open_id, bot_open_id, user_id from lark_people where name = ?", name);
    for (const r of rows) {
      const id = r.cli_open_id ?? r.bot_open_id ?? r.user_id;
      if (await personSlug(app, { id, name, email: r.email }) !== slug) continue;
      const key = normalEmail(r.email) ?? (id ? await personKey(app, id) : null);
      if (key) return `person:${key}`;
    }
    // A path with a name and no tag, for one nobody else shares the name with.
    if (rest === nameSlugOf(name) && rows.length) {
      const id = rows[0].cli_open_id ?? rows[0].bot_open_id ?? rows[0].user_id;
      const key = normalEmail(rows[0].email) ?? (id ? await personKey(app, id) : null);
      if (key && await personSlug(app, { id, name, email: rows[0].email }) === slug) return `person:${key}`;
    }
  }
  return null;
}

/**
 * The stored form of a subject: `chat:<chat_id>`, or `person:<key>` from an email, a Feishu id, a
 * card's page (`person:people/<…>`) or a name nobody else in the address book has. `known`: the person
 * must be one the captured Feishu data knows (writing a fact; an id the model made up is refused).
 */
export async function canonicalSubject(app: App, raw: string, opts: { known?: boolean } = {}): Promise<{ subject: string; kind: "chat" | "person" }> {
  const m = /^(chat|person):(.+)$/.exec(raw.trim());
  if (!m) throw new HttpError(400, `subject 写成 chat:<群 id> 或 person:<open_id / 邮箱>：${raw}`);
  const v = m[2].trim();
  if (m[1] === "chat") {
    if (!CHAT_ID.test(v)) throw new HttpError(400, `群 id 要是 oc_ 开头的飞书会话 id：${v}`);
    return { subject: `chat:${v}`, kind: "chat" };
  }
  const unknown = () => new HttpError(400, `认不出这个人：${v}。用任务或 read_profile 里给的 person:<…>（open_id 或邮箱），同名不止一个时不能只写名字`);
  if (v.includes("@")) {
    const email = normalEmail(v)!;
    if (opts.known && !await one(app.db, "select 1 from lark_people where lower(email) = ? limit 1", email)) throw unknown();
    return { subject: `person:${email}`, kind: "person" };
  }
  if (v.startsWith(`${PEOPLE_DIR}/`) || v.startsWith(`personal:${PEOPLE_DIR}/`)) {
    const s = await personOfPage(app, v);
    if (!s) throw new HttpError(404, `认不出人物卡 ${v} 是谁；用他的 open_id`);
    return { subject: s, kind: "person" };
  }
  if (ID_FORM.test(v) && (!opts.known || await knownPersonId(app, v))) return { subject: `person:${await personKey(app, v)}`, kind: "person" };
  const byName = await personByName(app, v);
  if (!byName) throw unknown();
  return { subject: `person:${byName}`, kind: "person" };
}

/** A chat's name or a person's, when known (a chat's only to one who may see some of it). */
export async function subjectName(app: App, subject: string, readers: SourceReaders, scope?: string[] | null): Promise<string | null> {
  const [kind, key] = [subject.slice(0, subject.indexOf(":")), subject.slice(subject.indexOf(":") + 1)];
  const users = readerIds(readers);
  if (!users.length) return null;
  const unrestricted = !scope && users.length === 1 && await isOwner(app, users[0]);
  if (kind === "chat") {
    if (unrestricted) {
      const n = await chatName(app, key);
      return n && n !== key ? n : null;
    }
    // 同群可在别的空间有私密备注。单人限定空间和多人读取都只能取可见的副本。
    const uri = `lark:${key}`;
    const copies = await all<{ id: string; title: string }>(app.db,
      "select id, title from sources where kind='chat' and deleted_at is null and (uri=? or (uri>=? and uri<?)) order by updated_at desc",
      uri, `${uri}@`, `${uri}A`);
    for (const copy of copies) if (copy.title && copy.title !== key && await refsVisible(app, users, [`src:${copy.id}`], scope)) return copy.title;
    return null;
  }
  const title = await personName(app, key);
  if (title) return title;
  if (!contextActive("chats")) return null;
  if (unrestricted) return senderName(app, key);
  const copies = await all<{ source_id: string; name: string }>(app.db,
    "select source_id, max(sender_name) name from lark_messages where sender_id=? and sender_name!='' group by source_id order by source_id", key);
  for (const copy of copies) if (await refsVisible(app, users, [`src:${copy.source_id}`], scope)) return copy.name;
  return null;
}

/** 通讯录名字不依赖任何私聊里记录的发送者备注。 */
export async function personName(app: App, key: string) {
  const row = key.includes("@")
    ? await one<{ name: string }>(app.db, "select name from lark_people where lower(email) = ? and name != ''", key)
    : await larkPerson(app, key);
  return row?.name;
}

// ------------------------------------------------------------------ writing

export type ProfileFactInput = {
  subject: string; aspect: string; topic?: string | null; text: string; refs: string[]; revises?: string | null; reason?: string | null;
  kindCode?: ChatKindCode;
  /** An item the person works on or is key to. works_on also accepts a line. */
  itemId?: string | null;
};

const ASPECT_WORDS: Record<string, string> = { role: "角色", works_on: "在做", key_in: "关键人物", purpose: "用途", kind: "类型", topic: "在谈", driver: "在推" };

function checkAspect(kind: "chat" | "person", aspect: string, topic: string | null) {
  const allowed: readonly string[] = kind === "chat" ? CHAT_ASPECTS : PERSON_ASPECTS;
  if (aspect === "style") throw new HttpError(400, "怎么和一个人打交道（style）只写在本人的人物卡里，不进共享画像");
  if (!allowed.includes(aspect)) throw new HttpError(400, `${kind === "chat" ? "群" : "人"}的画像 aspect 只能是 ${allowed.join(" / ")}：${aspect}`);
  if (TOPIC_ASPECTS.has(aspect) && !topic) throw new HttpError(400, `aspect=${aspect} 要写 topic（在谈的话题，短语）`);
}

/** The item a person's work points at: one the writer may read, in the spaces the run may find items in, still open. */
async function checkFactItem(app: App, itemId: string, aspect: string, w: Writer) {
  const item = await findItem(app, itemId);
  const spaces = w.itemScope !== undefined ? w.itemScope : w.scope;
  if (!item || !await itemAccess(app, w.userId, item, "read") || (spaces && !spaces.includes(item.spaceId))) throw new HttpError(404, `事项不存在或这次不能读：${itemId}`);
  if (aspect === "key_in" && classify("items", item).length) throw new HttpError(400, "key_in 的 item_id 只接受普通事项");
  if (isClosed(item.status)) throw new HttpError(400, `事项 ${itemId} 已经结束（${item.status}），不算在做的事`);
}

/** The cited lines' captured messages (empty for a source that is not a chat). */
const linesOf = (app: App, r: LineRef) => all<{ chat_id: string; sender_id: string | null; sender_kind: string; mentions: string; content: string }>(app.db,
  "select chat_id, sender_id, sender_kind, mentions, content from lark_messages where source_id = ? and line between ? and ?", r.sourceId, r.from, r.to);

/** Whether the cited lines are this chat's. */
async function refInChat(app: App, r: LineRef, chatId: string) {
  if (await one(app.db, "select 1 from lark_messages where source_id = ? and line between ? and ? and chat_id = ? limit 1", r.sourceId, r.from, r.to, chatId)) return true;
  if (await one(app.db, "select 1 from lark_messages where source_id = ? and line between ? and ? limit 1", r.sourceId, r.from, r.to)) return false;
  const s = await one<{ uri: string }>(app.db, "select uri from sources where id = ?", r.sourceId);
  return !!s && (s.uri === `lark:${chatId}` || s.uri.startsWith(`lark:${chatId}@`));
}

/**
 * Whether the cited lines show this person: a message of theirs, one that @-s them or names them, or
 * any line of their private chat with the owner; in a document, lines that name them.
 */
async function refShowsPerson(app: App, r: LineRef, key: string, names: string[], same: (id: string | null) => boolean | Promise<boolean>) {
  const rows = await linesOf(app, r);
  if (rows.length) {
    for (const m of rows) {
      if (m.sender_kind !== "app" && await same(m.sender_id)) return true;
      if (await seqSome(json<{ id?: string }[]>(m.mentions, []), async (x) => await same(x.id ?? null))) return true;
      if (names.some((n) => m.content.includes(n))) return true;
    }
    const chat = rows[0].chat_id;
    if (!await one(app.db, "select 1 from lark_cursors where chat_id = ? and kind = 'p2p'", chat)) return false;
    return seqSome(await all<{ sender_id: string }>(app.db, "select distinct sender_id from lark_messages where chat_id = ? and sender_kind = 'user' and sender_id is not null limit 5", chat), async (x) => await same(x.sender_id));
  }
  const text = (await sourceText(app, r.sourceId)).split("\n").slice(r.from - 1, r.to).join("\n");
  return names.some((n) => text.includes(n)) || (key.includes("@") && text.includes(key.split("@")[0]));
}

/**
 * The host's check of what a fact cites (src/context/sources/roles/ingest.md 第 4 步): some cited line must be the chat's,
 * or show the person. What the fact says is the agent's call; only a citation of the wrong place is refused.
 */
async function checkRefsShowSubject(app: App, subject: string, refs: LineRef[], userId: string) {
  if (subject.startsWith("chat:")) {
    const chat = subject.slice(5);
    if (!await seqSome(refs, (r) => refInChat(app, r, chat))) throw new HttpError(400, `引用的行不在这个群（${chat}）里：群画像要引用这个群自己的消息`);
    return;
  }
  const key = subject.slice(7);
  const ids = await personIds(app, key);
  const names = [...new Set([await subjectName(app, subject, userId), ...await seqMap(ids, async (id) => (await larkPerson(app, id))?.name)].filter((n): n is string => !!n && n.trim().length >= 2))];
  const cache = new Map<string, boolean>(ids.map((id) => [id, true]));
  const same = async (id: string | null) => {
    if (!id) return false;
    let v = cache.get(id);
    if (v === undefined) cache.set(id, (v = await personKey(app, id) === key));
    return v;
  };
  if (!await seqSome(refs, (r) => refShowsPerson(app, r, key, names, same)))
    throw new HttpError(400, `引用的行里没有${names[0] ? `「${names[0]}」` : "这个人"}：人物画像要引用他自己说的话、@ 他或点到他名字的行（和他的私聊也算）`);
}

/** Facts of the same slot the writer may see: the one fact of a single aspect, or the one on the same topic or item. */
async function rivals(app: App, subjects: string[], aspect: string, topic: string | null, itemId: string | null, w: Writer): Promise<Row[]> {
  const norm = (t: string | null) => (t ?? "").trim().toLowerCase();
  const cache = new Map<string, boolean>();
  return seqFilter((await all<Row>(app.db, "select * from profile_facts where subject in (select value from json_each(?)) and aspect = ? and superseded_at is null and retracted = 0", JSON.stringify(subjects), aspect))
    .filter((r) => SINGLE_ASPECTS.has(aspect) || (!!topic && norm(r.topic) === norm(topic)) || (!!itemId && r.item_id === itemId)), (r) => refsVisible(app, w.userId, json<string[]>(r.refs, []), w.scope ?? null, cache));
}

const rowOf = (app: App, id: string) => one<Row>(app.db, "select * from profile_facts where id = ?", id);

/** The fact as it stands, for one who may see it (404 otherwise; 409 for one already revised or retracted). */
export async function currentFact(app: App, id: string, userId: string, scope: string[] | null = null): Promise<Row> {
  const r = await rowOf(app, id);
  if (!r || !await refsVisible(app, userId, json<string[]>(r.refs, []), scope)) throw new HttpError(404, `没有画像事实 ${id}`);
  if (r.superseded_at) throw new HttpError(409, `画像事实 ${id} 已被 ${r.superseded_by ?? "新的一条"} 修订，改最新那条`);
  if (r.retracted) throw new HttpError(409, `画像事实 ${id} 已标为有误`);
  return r;
}

/**
 * Add or revise a fact. The same fact said again (same subject, aspect, topic and text) is not a new
 * one: its references grow and it counts as fresh again. `revises`: a new row, the old one superseded.
 * A different word on what is already there (a chat's purpose or kind, a person's role, the same topic
 * or item) is refused with the fact there, to be revised instead of standing beside it.
 */
export async function writeProfileFact(app: App, input: ProfileFactInput, w: Writer): Promise<{ id: string; subject: string; action: "added" | "merged" | "revised" }> {
  const { subject, kind } = await canonicalSubject(app, input.subject, { known: true });
  const topic = input.topic?.trim() || null;
  const text = input.text.trim();
  if (!text) throw new HttpError(400, "text 不能为空");
  checkAspect(kind, input.aspect, topic);
  if (input.kindCode && input.aspect !== "kind") throw new HttpError(400, "kind_code 只用在 kind（群类型）");
  if (input.itemId && input.aspect !== "works_on" && input.aspect !== "key_in") throw new HttpError(400, "item_id 只用在 works_on 和 key_in");
  const lines = await checkLineRefs(app, input.refs, w);
  await checkRefsShowSubject(app, subject, lines, w.userId);
  const refs = lines.map((r) => r.ref);
  const subjects = await subjectsOf(app, subject);
  const at = now();
  if (input.revises) {
    const old = await currentFact(app, input.revises, w.userId, w.scope ?? null);
    if (!subjects.includes(old.subject)) throw new HttpError(400, `要修订的 ${old.id} 是 ${old.subject} 的，不是 ${subject} 的`);
    const itemId = input.itemId === undefined ? old.item_id : input.itemId;
    if (input.itemId) await checkFactItem(app, input.itemId, input.aspect, w);
    return tx(app.db, async () => {
      const id = newId("pf");
      await run(app.db, `insert into profile_facts(id,subject,aspect,topic,text,refs,run_id,"by",reason,revises,item_id,kind_code,created_at,updated_at) values(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        id, subject, input.aspect, topic, text, JSON.stringify(refs), w.runId, w.by, input.reason?.trim() || null, old.id, itemId ?? null, input.kindCode ?? null, at, at);
      const done = await run(app.db, "update profile_facts set superseded_at = ?, superseded_by = ?, updated_at = ? where id = ? and superseded_at is null", at, id, at, old.id);
      if (!Number(done.changes)) throw new HttpError(409, `画像事实 ${old.id} 刚被修订过，重读后再改`);
      await anchorHolder(app, `pf:${id}`);
      await indexItems(app, "profiles", [id, old.id]);
      return { id, subject, action: "revised" as const };
    });
  }
  const itemId = input.itemId ?? null;
  if (itemId) await checkFactItem(app, itemId, input.aspect, w);
  const same = await one<Row>(app.db, "select * from profile_facts where subject in (select value from json_each(?)) and aspect = ? and coalesce(topic,'') = ? and text = ? and superseded_at is null and retracted = 0",
    JSON.stringify(subjects), input.aspect, topic ?? "", text);
  if (same) {
    const merged = [...new Set([...json<string[]>(same.refs, []), ...refs])];
    await run(app.db, "update profile_facts set refs = ?, item_id = coalesce(?, item_id), kind_code = coalesce(?, kind_code), updated_at = ?, stale_at = null where id = ?",
      JSON.stringify(merged), itemId, input.kindCode ?? null, at, same.id);
    // Seen again as it is now: a cited passage that had changed is the one it rests on from here.
    await refreshAnchors(app, `pf:${same.id}`);
    await indexItems(app, "profiles", [same.id]);
    return { id: same.id, subject, action: "merged" };
  }
  const there = (await rivals(app, subjects, input.aspect, topic, itemId, w))[0];
  if (there)
    throw new HttpError(409, `${subject} 已有一条${ASPECT_WORDS[input.aspect] ?? input.aspect}：${there.id}「${truncate(there.text, 80)}」。说法变了就带 revises=${there.id} 和 reason 修订；只是又看到同一件事，照抄原文再交一次（补上引用）`);
  const id = newId("pf");
  await run(app.db, `insert into profile_facts(id,subject,aspect,topic,text,refs,run_id,"by",item_id,kind_code,created_at,updated_at) values(?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, subject, input.aspect, topic, text, JSON.stringify(refs), w.runId, w.by, itemId, input.kindCode ?? null, at, at);
  await anchorHolder(app, `pf:${id}`);
  await indexItems(app, "profiles", [id]);
  return { id, subject, action: "added" };
}

/** Mark a fact wrong: a row that keeps it, says why and who, and supersedes it. */
export async function retractProfileFact(app: App, id: string, reason: string, w: Writer): Promise<string> {
  if (!reason.trim()) throw new HttpError(400, "要写依据（reason）");
  const old = await currentFact(app, id, w.userId, w.scope ?? null);
  return tx(app.db, async () => {
    const fresh = newId("pf");
    const at = now();
    await run(app.db, `insert into profile_facts(id,subject,aspect,topic,text,refs,run_id,"by",reason,retracted,revises,item_id,created_at,updated_at) values(?,?,?,?,?,?,?,?,?,1,?,?,?,?)`,
      fresh, old.subject, old.aspect, old.topic, old.text, old.refs, w.runId, w.by, reason.trim(), old.id, old.item_id, at, at);
    const done = await run(app.db, "update profile_facts set superseded_at = ?, superseded_by = ?, updated_at = ? where id = ? and superseded_at is null", at, fresh, at, old.id);
    if (!Number(done.changes)) throw new HttpError(409, `画像事实 ${id} 刚被修订过，重读后再改`);
    await anchorHolder(app, `pf:${fresh}`);
    await indexItems(app, "profiles", [fresh, old.id]);
    return fresh;
  });
}

/** A person marks a fact wrong from the web: one who sees it and may write every space it cites. */
export async function retractProfileFactAs(app: App, id: string, userId: string, reason: string) {
  const r = await currentFact(app, id, userId);
  const spaces = await all<{ space_id: string }>(app.db, "select distinct space_id from sources where id in (select substr(value, 5, instr(value || '#', '#') - 5) from json_each(?))", r.refs);
  if (!spaces.length || await seqSome(spaces, async (s) => !await canWrite(app, userId, s.space_id))) throw new HttpError(403, "没有这条事实所引材料的写权限");
  return retractProfileFact(app, id, reason, { userId, runId: null, by: `user:${userId}` });
}

// ------------------------------------------------------------------ reading

/**
 * Whether a fact is no longer the current state: marked so, nothing new has cited it for its aspect's
 * time (STALE_AFTER_DAYS), or the item it points at is closed or gone.
 */
async function isStale(app: App, r: Row, at = Date.now()) {
  if (r.stale_at) return true;
  const days = STALE_AFTER_DAYS[r.aspect];
  if (days !== undefined && Date.parse(r.updated_at) < at - days * DAY) return true;
  if (!r.item_id) return false;
  const item = await findItem(app, r.item_id);
  return !item || isClosed(item.status);
}

async function toFact(app: App, r: Row, readers: SourceReaders, scope?: string[] | null): Promise<ProfileFact> {
  const item = await visibleFindingItem(app, r.item_id, readers, scope);
  return {
    id: r.id, aspect: r.aspect as ProfileAspect, ...(r.kind_code && { kindCode: r.kind_code }), topic: r.topic, text: r.text, refs: json<string[]>(r.refs, []),
    itemId: item?.id ?? null, updatedAt: r.updated_at, stale: await isStale(app, r), by: r.by,
  };
}

/**
 * A subject's current facts as a reader may see them (a person's under any id of theirs). Stale ones
 * are left out unless asked for (the web page shows them marked; a run is not given them).
 */
export async function profileFacts(app: App, readers: SourceReaders, subject: string, opts: { includeStale?: boolean; scope?: string[] | null } = {}): Promise<ProfileFact[]> {
  const cache = new Map<string, boolean>();
  const rows = await all<Row>(app.db, "select * from profile_facts where subject in (select value from json_each(?)) and superseded_at is null and retracted = 0 order by aspect, updated_at desc", JSON.stringify(await subjectsOf(app, subject)));
  const visible = await seqFilter(rows, r => refsVisible(app, readers, json<string[]>(r.refs, []), opts.scope ?? null, cache));
  return (await seqMap(visible, r => toFact(app, r, readers, opts.scope)))
    .filter((f) => opts.includeStale || !f.stale);
}

type VisibleProfile = {
  id: string; subject: string; space: string; type: "chat" | "person"; title: string;
  facts: Omit<ProfileFact, "by" | "itemId">[];
};

/**
 * 空间里的协作画像。缺少任何一份依据，或者混入另一个空间的资料，都不作为该空间的资料入口。
 * `spaces` 为空时是这些读者都能看的全部空间；`facts`：只看这几条事实。
 */
export async function spaceProfileRecords(app: App, readers: readonly string[], spaces: readonly string[] | null, { tag, facts }: { tag?: string; facts?: readonly string[] } = {}) {
  if (!readers.length || !contextActive("people") || !contextActive("sources")) return [];
  const permitted = await spacesWithCapabilityFor(app, readers, "sources.view");
  const within = spaces && permitted ? spaces.filter(s => permitted.includes(s)) : spaces ?? permitted;
  const scope = within && new Set(within);
  if (scope && !scope.size) return [];
  // A copied link names just one profile. Narrow the candidate subjects before reading the
  // sources. Keep all collisions and check scope, readers, current evidence and erasures below.
  let subjects: string[] = [];
  if (tag && scope?.size === 1) {
    const [space] = scope;
    const keys = await all<{ subject: string }>(app.db, "select distinct subject from profile_facts");
    subjects = keys.map(k => k.subject).filter(key => recordTag(space, "profiles", key) === tag);
    if (!subjects.length) return [];
  }
  const rows = await all<Row>(app.db, `select * from profile_facts f
    where (? = 1 or subject = ?)${facts ? " and f.id in (select value from json_each(?))" : ""} and superseded_at is null and retracted=0 and stale_at is null
      and not ${erasing("profile", "f.id")}
      and not exists(select 1 from cite_anchors a where a.holder='pf:' || f.id and a.state in ('changed','gone'))
    order by updated_at desc, id`, subjects.length === 1 ? 0 : 1, subjects[0] ?? "", ...(facts ? [JSON.stringify(facts)] : []));
  if (!rows.length) return [];
  // 材料只是换了行时，用锚点的现行位置查标注和打开依据。
  type Moved = { holder: string; source_id: string; line_start: number; line_end: number; cur_start: number; cur_end: number };
  const moved = new Map((await all<Moved>(app.db, `select holder,source_id,line_start,line_end,cur_start,cur_end
    from cite_anchors where holder in (select value from json_each(?)) and state='moved' and cur_start is not null and cur_end is not null`, JSON.stringify(rows.map(r => `pf:${r.id}`))))
    .map(a => [[a.holder, a.source_id, a.line_start, a.line_end].join("/"), a] as const));
  const pending = rows.flatMap(row => {
    if (row.subject.startsWith("chat:") && !contextActive("chats")) return [];
    if (row.item_id && !contextActive("items")) return [];
    const refs = json<string[]>(row.refs, []);
    const parsed = refs.map(parseLineRef);
    if (!parsed.length || !parsed.every(p => !!p)) return [];
    for (const ref of parsed) {
      const anchor = moved.get([`pf:${row.id}`, ref.sourceId, ref.from, ref.to].join("/"));
      if (anchor) {
        ref.from = anchor.cur_start;
        ref.to = anchor.cur_end;
        ref.ref = `src:${ref.sourceId}#L${ref.from}-L${ref.to}`;
      }
    }
    return [{ row, refs: parsed.map(p => p.ref), parsed }];
  });
  if (!pending.length) return [];
  // 先按本次范围和资料类别筛选，再批量核对所有读者的权限。群名只从命中的本空间证据里取。
  const wanted = [...new Set(pending.flatMap(f => f.parsed.map(p => p.sourceId)))];
  type Evidence = {
    id: string; space_id: string; kind: string; uri: string; title: string; meta: string;
    attention: string | null; attention_by: string | null; node_level: string | null; node_level_by: string | null;
  };
  const sources = new Map<string, Evidence>();
  for (let i = 0; i < wanted.length; i += 500) {
    const batch = wanted.slice(i, i + 500);
    // 加号让 SQLite 按编号取这几份：不加它会去翻所有空间可见的材料，几千份要一秒多，而搜索每次都走这里。
    const docs = await all<Evidence>(app.db,
      `select id, space_id, kind, uri, title, meta, attention, attention_by, node_level, node_level_by
       from sources s where id in (select value from json_each(?)) and deleted_at is null and +visibility='space'
       ${scope ? "and +space_id in (select value from json_each(?))" : ""}
       and not ${erasing("source", "s.id")}`,
      JSON.stringify(batch), ...(scope ? [JSON.stringify([...scope])] : []));
    for (const doc of docs) if (!closedClassOf("sources", doc) && effectiveLevel(doc).level !== "ignore")
      sources.set(doc.id, doc);
  }
  if (!sources.size) return [];
  const allowed = await readableSourceIdsFor(app, readers, [...sources.keys()]);
  const notes = await notesOf(app, [...allowed]);
  const profiles = new Map<string, VisibleProfile>();
  for (const { row, refs, parsed } of pending) {
    const evidence = parsed.map(r => {
      const source = allowed.has(r.sourceId) && sources.get(r.sourceId);
      if (!source || flagsFromMeta(source.meta).some(f => f.lineStart <= r.to && f.lineEnd >= r.from) ||
          notesOn(notes.get(r.sourceId), r.from, r.to).some(n => ["exclude", "outdated", "wrong"].includes(n.kind))) return;
      return source;
    });
    const space = evidence[0]?.space_id;
    if (!space || !evidence.every(r => r?.space_id === space)) continue;
    if (await isStale(app, row)) continue;
    if (row.item_id) {
      const item = await visibleFindingItem(app, row.item_id, readers, [space]);
      if (!item || item.spaceId !== space || item.visibility === "private" || closedClassOf("items", item)) continue;
    }
    const key = JSON.stringify([space, row.subject]);
    let profile = profiles.get(key);
    if (!profile) {
      const type = row.subject.startsWith("chat:") ? "chat" : "person";
      const chat = row.subject.slice(5);
      const title = type === "chat"
        ? evidence.find(r => r?.kind === "chat" && r.title && r.title !== chat && (r.uri === `lark:${chat}` || r.uri.startsWith(`lark:${chat}@`)))?.title
        : await personName(app, row.subject.slice(7));
      profile = { id: row.id, subject: row.subject, space, type, title: title || (type === "chat" ? "未命名群聊" : "未命名成员"), facts: [] };
      profiles.set(key, profile);
    }
    profile.facts.push({ id: row.id, aspect: row.aspect as ProfileAspect, topic: row.topic, text: row.text, refs, updatedAt: row.updated_at, stale: false });
  }
  return [...profiles.values()];
}

export async function spaceProfiles(app: App, user: string, space: string) {
  return (await spaceProfileRecords(app, [user], [space])).map(({ id, subject, type, title, facts }) => ({
    id, type, title, facts, href: recordHref(space, "profiles", title, subject),
  }));
}

export type ProfileMistake = { subject: string; aspect: string; topic: string | null; was: string; now: string | null; reason: string; by: string; at: string };

/**
 * What was once written wrong about these chats or people, newest first, as the reader may see it:
 * facts marked wrong (by a person on the web, or by a run that read the source again), and facts a
 * person revised. Handed to the next 整理 and the nightly write-up so the same mistake is not made again.
 */
export async function profileMistakes(app: App, subjects: string[], userId: string, scope: string[] | null = null, limit = 3): Promise<ProfileMistake[]> {
  if (!subjects.length || limit <= 0) return [];
  const all_ = [...new Set(await seqFlatMap(subjects, (s) => subjectsOf(app, s)))];
  const cache = new Map<string, boolean>();
  const rows = await all<Row & { old_text: string; old_refs: string }>(app.db,
    `select n.*, o.text old_text, o.refs old_refs from profile_facts n join profile_facts o on o.id = n.revises
      where n.subject in (select value from json_each(?)) and n.reason is not null and (n.retracted = 1 or n."by" like 'user:%')
      order by n.created_at desc limit 40`, JSON.stringify(all_));
  const out: ProfileMistake[] = [];
  for (const r of rows) {
    if (out.length >= limit) break;
    if (!await refsVisible(app, userId, json<string[]>(r.old_refs, []), scope, cache) || !await refsVisible(app, userId, json<string[]>(r.refs, []), scope, cache)) continue;
    out.push({ subject: r.subject, aspect: r.aspect, topic: r.topic, was: r.old_text, now: r.retracted ? null : r.text, reason: r.reason!, by: r.by, at: r.created_at });
  }
  return out;
}

/** One line for a task: what was written, what it is now or that it was wrong, and why. */
export const mistakeLine = (m: ProfileMistake, name?: string | null) =>
  `${name ? `${name} ` : ""}${m.subject} [${m.aspect}${m.topic ? `：${truncate(m.topic, 30)}` : ""}] 曾记成「${truncate(m.was, 80)}」→ ${m.now ? `改成「${truncate(m.now, 80)}」` : "标为有误"}：${truncate(m.reason, 80)}`;

/** A chat's or person's profile (the subject in any form canonicalSubject takes). */
export async function readProfile(app: App, readers: SourceReaders, rawSubject: string, opts: { includeStale?: boolean; scope?: string[] | null } = {}): Promise<Profile> {
  const { subject } = await canonicalSubject(app, rawSubject);
  return { subject, name: await subjectName(app, subject, readers, opts.scope), facts: await profileFacts(app, readers, subject, opts) };
}

// ------------------------------------------------------------------ for 整理's task (and other runs)

/** A chat's profile as a run of this person may see it (no stale facts). */
export async function chatProfile(app: App, chatId: string, userId: string, scope: string[] | null = null): Promise<Profile> {
  return readProfile(app, userId, `chat:${chatId}`, { scope });
}

/** Profiles of the people who wrote these lines (or any Feishu ids), only those with facts the reader may see. */
export async function speakerProfiles(app: App, openIds: string[], userId: string, scope: string[] | null = null): Promise<(Profile & { id: string })[]> {
  const out: (Profile & { id: string })[] = [];
  const seen = new Set<string>();
  for (const id of openIds) {
    const subject = `person:${await personKey(app, id)}`;
    if (seen.has(subject)) continue;
    seen.add(subject);
    const facts = await profileFacts(app, userId, subject, { scope });
    if (facts.length) out.push({ id, subject, name: await subjectName(app, subject, userId), facts });
  }
  return out;
}

/** The senders of a source's lines from `from` on (a batch of 整理), most active first. */
export async function speakersOf(app: App, sourceId: string, from = 1): Promise<string[]> {
  return (await all<{ sender_id: string }>(app.db,
    "select sender_id from lark_messages where source_id = ? and line >= ? and sender_kind in ('user','owner') and sender_id is not null group by sender_id order by count(*) desc limit 30",
    sourceId, from)).map((r) => r.sender_id);
}

/**
 * The id the main bot's settings name the owner by, read as stored (the Feishu module on or off, whether or not the
 * owner has written to the bot yet); never an extra bot's. Null when it names nobody.
 */
export const configuredOwnerId = (app: App): string | null => storedChannelSemantics("lark")?.ownerIds(app, OWNER).primary ?? null;

/** A person in a batch of 整理: how to write about them (`subject`), how much they took part, what is on record. */
export type BatchPerson = { id: string; subject: string; name: string | null; said: number; mentioned: number; facts: ProfileFact[] };

/**
 * The people of a batch (a source's lines from `from` on): who wrote and who was @-ed, each once
 * however many ids they appear under, with what the reader may see of their profile, those with none
 * too, so 整理 has the subject to write their first fact under. The owner is left out (their own
 * work is the nightly write-up's), and so are apps and ids nobody knows. Most involved first (a
 * message counts one, being @-ed two), at most `limit`.
 */
export async function batchPeople(app: App, sourceId: string, from: number, reader: {
  userId: string; scope?: string[] | null; speakers?: { to: number; lines?: number[] };
}, limit = 8): Promise<BatchPerson[]> {
  const { userId, speakers } = reader;
  // 轻判只看本批实际送判的行。同一群有几份副本时，发言人也按分给这份副本的行取。
  const lines = speakers?.lines ? `,${speakers.lines.join(",")},` : "";
  const params = [sourceId, from, speakers?.to ?? null, lines, lines];
  const said = await all<{ id: string; n: number }>(app.db,
    `select sender_id id, count(*) n from lark_messages where source_id = ? and line between ? and coalesce(?,line)
      and (?='' or ? like '%,' || line || ',%') and sender_kind = 'user' and sender_id is not null
      group by sender_id order by n desc limit 40`, ...params);
  const mentioned = speakers ? [] : await all<{ id: string; n: number }>(app.db,
    `select json_extract(j.value, '$.id') id, count(*) n from lark_messages m, json_each(m.mentions) j
      where m.source_id = ? and m.line >= ? and m.mentions != '[]' and json_extract(j.value, '$.id') is not null group by 1 order by n desc limit 40`, sourceId, from);
  // Someone's own space is read for them: like the owner, they are not one of the people of their own batch.
  const reads = (await one<{ user: string | null }>(app.db, "select p.owner_id user from sources s join spaces p on p.id = s.space_id where s.id = ? and p.kind = 'personal'", sourceId))?.user;
  const ownerIds = [configuredOwnerId(app), ...(reads ? await openIdsOf(app, reads, (await findUser(app, reads))?.email) : []), ...(await all<{ id: string }>(app.db,
    `select distinct sender_id id from lark_messages where source_id = ? and line between ? and coalesce(?,line)
      and (?='' or ? like '%,' || line || ',%') and sender_kind = 'owner' and sender_id is not null`,
    ...params)).map((r) => r.id)].filter((x): x is string => !!x);
  const owners = new Set(await seqMap(ownerIds, (id) => personKey(app, id)));
  const byKey = new Map<string, { id: string; said: number; mentioned: number }>();
  const add = async (id: string, k: "said" | "mentioned", n: number) => {
    const key = await personKey(app, id);
    if (owners.has(key)) return;
    const p = byKey.get(key) ?? { id, said: 0, mentioned: 0 };
    p[k] += n;
    byKey.set(key, p);
  };
  for (const r of said) await add(r.id, "said", r.n);
  for (const r of mentioned) if (await knownPersonId(app, r.id)) await add(r.id, "mentioned", r.n);
  return seqMap([...byKey.entries()]
    .sort((a, b) => b[1].said + 2 * b[1].mentioned - (a[1].said + 2 * a[1].mentioned))
    .slice(0, limit), async ([key, p]) => {
      const subject = `person:${key}`;
      return { id: p.id, subject, name: await subjectName(app, subject, userId), said: p.said, mentioned: p.mentioned, facts: await profileFacts(app, userId, subject, { scope: reader.scope ?? null }) };
    });
}

/** 查聊天材料对应的会话和直接挂载的事项。只在事项里引用、没挂为材料的会话也保留。 */
export async function chatSourceLinks(app: App, ids: string[]) {
  return all<{ id: string; uri: string; item_id: string | null }>(app.db,
    `select s.id, s.uri, m.item_id from sources s
      left join item_materials m on m.kind = 'source' and m.ref = s.id
      where s.kind = 'chat' and s.deleted_at is null and s.id in (select value from json_each(?))`, JSON.stringify(ids));
}

/** 工作线选群用。排除已知的私聊，每个群只取时间索引上的最后一条。 */
export async function lastGroupMessage(app: App, chatId: string) {
  const row = await one<{ latest: number | null }>(app.db,
    `select (select max(create_ms) from lark_messages where chat_id = ?) as latest
       where not exists (select 1 from lark_cursors where chat_id = ?
         and (chat_mode = 'p2p' or kind in ('p2p','bot','own-bot')))`, chatId, chatId);
  return row ? row.latest ?? 0 : null;
}

/**
 * The open items of this person a chat is tied to: the chat's sources are among an item's materials,
 * some current finding of the chat points at it, or the item came from lines of this chat (its
 * sources cite them), so 整理 can tie the owner's later reply to it (事项收尾 goes by that,
 * items/expiry.ts). Not an item the owner took the chat out of
 * (removed from its materials, or dropped from its 关注's list): that chat is not to be tied to it again.
 */
export async function chatOpenItems(app: App, chatId: string, userId: string): Promise<{ id: string; title: string }[]> {
  const sources = (await all<{ id: string }>(app.db, "select id from sources where kind = 'chat' and deleted_at is null and (uri = ?1 or uri like ?2)", `lark:${chatId}`, `lark:${chatId}@%`)).map((r) => r.id);
  const ids = new Set<string>([
    ...(await chatSourceLinks(app, sources)).flatMap(r => r.item_id ? [r.item_id] : []),
    ...(await all<{ item_id: string }>(app.db, "select distinct item_id from source_findings where chat_id = ? and item_id is not null and superseded_at is null and retracted = 0", chatId)).map((r) => r.item_id),
    ...(await all<{ id: string }>(app.db, `select i.id from items i where i.user_id = ? and i.status not in ('done','cancelled','expired')
        and exists(select 1 from json_each(i.source_refs) j, json_each(?) s where j.value = 'src:' || s.value or substr(j.value, 1, length(s.value) + 5) = 'src:' || s.value || '#')
      order by i.created_at desc limit 20`, userId, JSON.stringify(sources))).map((r) => r.id),
  ]);
  const out: { id: string; title: string }[] = [];
  for (const id of ids) {
    const item = await findItem(app, id);
    if (!item || isClosed(item.status) || item.userId !== userId || !await itemAccess(app, userId, item, "read")) continue;
    if (await one(app.db, "select 1 from item_chat_follow where item_id = ? and chat_id = ? and state = 'removed'", item.id, chatId) || (await chatFollowChoices(app, item.id)).dropped.has(chatId)) continue;
    out.push({ id: item.id, title: item.title });
  }
  return out;
}

/** The latest findings of a chat (or of one source), for the next batch to go on from. */
export async function lastFindings(app: App, where: { chat?: string; source?: string }, userId: string, limit = 20, scope: string[] | null = null): Promise<Finding[]> {
  return listFindings(app, userId, { ...where, limit, scope });
}

// What a run is told about the person at hand (personBrief) is sources/run-context.ts, with the chats and lines of work.
