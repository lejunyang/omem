import type { App } from "../core/app.ts";
import { all, one, run, tx } from "../core/db.ts";
import { HttpError, json, newId, now, truncate } from "../core/util.ts";
import { canWrite, normalEmail, OWNER } from "../core/users.ts";
import { isOwner } from "../auth/permissions.ts";
import { chatName } from "../agents/run-scope.ts";
import { PEOPLE_DIR, personCard, personEmail, personSlug, WORK_STATE_SPACE } from "../agents/work-state.ts";
import { findItem, isClosed } from "../items/store.ts";
import { itemAccess } from "../items/access.ts";
import { chatFollowChoices } from "../items/chat-follow-state.ts";
import { checkLineRefs, listFindings, refsVisible, type Finding, type Writer } from "./findings.ts";

/**
 * Profiles of chats and people (docs/v2/source-findings.md, 画像): one table of facts, each citing the
 * lines it rests on. A reader is given a fact only when every source it cites is one they may see, so
 * members and guests get the part they may see. A person is keyed by their Feishu email when known
 * (as their card's path is, agents/work-state.ts personSlug), else by their open_id; a chat by its id.
 * How the owner gets on with someone (`style`) is not a shared fact: it stays on the owner's card.
 */

export const CHAT_ASPECTS = ["purpose", "kind", "topic", "driver"] as const;
export const PERSON_ASPECTS = ["role", "works_on", "key_in"] as const;
export type ProfileAspect = (typeof CHAT_ASPECTS)[number] | (typeof PERSON_ASPECTS)[number];
/** Facts about a topic: they name it. */
export const TOPIC_ASPECTS: ReadonlySet<string> = new Set(["topic", "driver", "key_in"]);
/** What a chat is talking about lately goes stale when nothing new cites it for this long. */
export const STALE_DAYS = 14;
const STALE_ASPECTS: ReadonlySet<string> = new Set(["topic"]);

/** As the HTTP API and the tools give it (field names fixed by the API). */
export type ProfileFact = { id: string; aspect: ProfileAspect; topic: string | null; text: string; refs: string[]; updatedAt: string; stale: boolean; by: string };
export type Profile = { subject: string; name: string | null; facts: ProfileFact[] };

type Row = {
  id: string; subject: string; aspect: string; topic: string | null; text: string; refs: string; run_id: string | null; by: string;
  reason: string | null; retracted: number; revises: string | null; superseded_at: string | null; superseded_by: string | null;
  stale_at: string | null; created_at: string; updated_at: string;
};

// ------------------------------------------------------------------ who a subject is

const CHAT_ID = /^oc_[\w-]+$/;

/** The Feishu row of a person by any of their ids. */
function larkPerson(app: App, id: string) {
  return one<{ email: string | null; name: string }>(app.db, "select email, name from lark_people where cli_open_id = ?1 or bot_open_id = ?1 or user_id = ?1 order by email is null limit 1", id);
}

/**
 * A person's key from a Feishu id (open_id of lark-cli or the bot, user_id): their email when it is
 * known, found the way their card's path is (personEmail), else the id itself.
 */
export function personKey(app: App, openId: string): string {
  const id = openId.trim();
  const p = larkPerson(app, id);
  if (p?.email) return normalEmail(p.email)!;
  const name = p?.name || one<{ name: string }>(app.db, "select max(sender_name) name from lark_messages where sender_id = ? and sender_name != ''", id)?.name;
  const email = name ? personEmail(app, { id, name }).email : null;
  return normalEmail(email) ?? id;
}

const nameSlugOf = (name: string) => name.trim().replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "") || "未命名";

/**
 * The person a card page is about (`people/<名字>-<邮箱前缀>`, as work-state names it), as a subject,
 * or null when no captured Feishu person gives that path.
 */
export function personOfPage(app: App, page: string): string | null {
  let slug = page.trim().replace(/^personal:/, "").replace(/\.md$/, "").replace(/^\/+/, "");
  if (!slug.startsWith(`${PEOPLE_DIR}/`)) return null;
  slug = one<{ slug: string }>(app.db, "select slug from page_aliases where space_id = ? and alias = ?", WORK_STATE_SPACE, slug)?.slug ?? slug;
  const rest = slug.slice(PEOPLE_DIR.length + 1);
  if (!rest || rest.includes("/")) return null;
  const title = one<{ title: string }>(app.db, "select title from pages where space_id = ? and slug = ?", WORK_STATE_SPACE, slug)?.title?.trim();
  // The name is the title, or the part of the path before the tag (names may contain '-': try each cut).
  const names = new Set<string>(title ? [title] : []);
  const parts = rest.split("-");
  for (let i = parts.length; i >= 1; i--) names.add(parts.slice(0, i).join("-"));
  for (const name of names) {
    const rows = all<{ email: string | null; cli_open_id: string | null; bot_open_id: string | null; user_id: string | null }>(app.db,
      "select email, cli_open_id, bot_open_id, user_id from lark_people where name = ?", name);
    for (const r of rows) {
      const id = r.cli_open_id ?? r.bot_open_id ?? r.user_id;
      if (personSlug(app, { id, name, email: r.email }) !== slug) continue;
      const key = normalEmail(r.email) ?? (id ? personKey(app, id) : null);
      if (key) return `person:${key}`;
    }
    // A path with a name and no tag, for one nobody else shares the name with.
    if (rest === nameSlugOf(name) && rows.length) {
      const id = rows[0].cli_open_id ?? rows[0].bot_open_id ?? rows[0].user_id;
      const key = normalEmail(rows[0].email) ?? (id ? personKey(app, id) : null);
      if (key && personSlug(app, { id, name, email: rows[0].email }) === slug) return `person:${key}`;
    }
  }
  return null;
}

/**
 * The stored form of a subject: `chat:<chat_id>`, or `person:<key>` from an email, a Feishu id or a
 * card's page (`person:people/<…>`).
 */
export function canonicalSubject(app: App, raw: string): { subject: string; kind: "chat" | "person" } {
  const m = /^(chat|person):(.+)$/.exec(raw.trim());
  if (!m) throw new HttpError(400, `subject 写成 chat:<群 id> 或 person:<open_id / 邮箱>：${raw}`);
  const v = m[2].trim();
  if (m[1] === "chat") {
    if (!CHAT_ID.test(v)) throw new HttpError(400, `群 id 要是 oc_ 开头的飞书会话 id：${v}`);
    return { subject: `chat:${v}`, kind: "chat" };
  }
  if (v.includes("@")) return { subject: `person:${normalEmail(v)}`, kind: "person" };
  if (v.startsWith(`${PEOPLE_DIR}/`) || v.startsWith(`personal:${PEOPLE_DIR}/`)) {
    const s = personOfPage(app, v);
    if (!s) throw new HttpError(404, `认不出人物卡 ${v} 是谁；用他的 open_id`);
    return { subject: s, kind: "person" };
  }
  if (!/^[\w-]+$/.test(v)) throw new HttpError(400, `认不出这个人：${v}`);
  return { subject: `person:${personKey(app, v)}`, kind: "person" };
}

/** A chat's name or a person's, when known (a chat's only to one who may see some of it). */
export function subjectName(app: App, subject: string, userId: string = OWNER): string | null {
  const [kind, key] = [subject.slice(0, subject.indexOf(":")), subject.slice(subject.indexOf(":") + 1)];
  if (kind === "chat") {
    if (!isOwner(app, userId)) {
      const ids = all<{ id: string }>(app.db, "select id from sources where kind = 'chat' and deleted_at is null and (uri = ?1 or uri like ?2)", `lark:${key}`, `lark:${key}@%`).map((r) => r.id);
      if (!ids.some((id) => refsVisible(app, userId, [`src:${id}`]))) return null;
    }
    const n = chatName(app, key);
    return n && n !== key ? n : null;
  }
  const row = key.includes("@")
    ? one<{ name: string }>(app.db, "select name from lark_people where email = ? and name != ''", key)
    : larkPerson(app, key);
  return row?.name || one<{ name: string }>(app.db, "select max(sender_name) name from lark_messages where sender_id = ? and sender_name != ''", key)?.name || null;
}

// ------------------------------------------------------------------ writing

export type ProfileFactInput = { subject: string; aspect: string; topic?: string | null; text: string; refs: string[]; revises?: string | null; reason?: string | null };

function checkAspect(kind: "chat" | "person", aspect: string, topic: string | null) {
  const allowed: readonly string[] = kind === "chat" ? CHAT_ASPECTS : PERSON_ASPECTS;
  if (aspect === "style") throw new HttpError(400, "怎么和一个人打交道（style）只写在本人的人物卡里，不进共享画像");
  if (!allowed.includes(aspect)) throw new HttpError(400, `${kind === "chat" ? "群" : "人"}的画像 aspect 只能是 ${allowed.join(" / ")}：${aspect}`);
  if (TOPIC_ASPECTS.has(aspect) && !topic) throw new HttpError(400, `aspect=${aspect} 要写 topic（在谈的话题，短语）`);
}

const rowOf = (app: App, id: string) => one<Row>(app.db, "select * from profile_facts where id = ?", id);

/** The fact as it stands, for one who may see it (404 otherwise; 409 for one already revised or retracted). */
export function currentFact(app: App, id: string, userId: string, scope: string[] | null = null): Row {
  const r = rowOf(app, id);
  if (!r || !refsVisible(app, userId, json<string[]>(r.refs, []), scope)) throw new HttpError(404, `没有画像事实 ${id}`);
  if (r.superseded_at) throw new HttpError(409, `画像事实 ${id} 已被 ${r.superseded_by ?? "新的一条"} 修订，改最新那条`);
  if (r.retracted) throw new HttpError(409, `画像事实 ${id} 已标为有误`);
  return r;
}

/**
 * Add or revise a fact. The same fact said again (same subject, aspect, topic and text) is not a new
 * one: its references grow and it counts as fresh again. `revises`: a new row, the old one superseded.
 */
export async function writeProfileFact(app: App, input: ProfileFactInput, w: Writer): Promise<{ id: string; subject: string; action: "added" | "merged" | "revised" }> {
  const { subject, kind } = canonicalSubject(app, input.subject);
  const topic = input.topic?.trim() || null;
  const text = input.text.trim();
  if (!text) throw new HttpError(400, "text 不能为空");
  checkAspect(kind, input.aspect, topic);
  const refs = (await checkLineRefs(app, input.refs, w)).map((r) => r.ref);
  const at = now();
  if (input.revises) {
    const old = currentFact(app, input.revises, w.userId, w.scope ?? null);
    if (old.subject !== subject) throw new HttpError(400, `要修订的 ${old.id} 是 ${old.subject} 的，不是 ${subject} 的`);
    return tx(app.db, () => {
      const id = newId("pf");
      run(app.db, `insert into profile_facts(id,subject,aspect,topic,text,refs,run_id,"by",reason,revises,created_at,updated_at) values(?,?,?,?,?,?,?,?,?,?,?,?)`,
        id, subject, input.aspect, topic, text, JSON.stringify(refs), w.runId, w.by, input.reason?.trim() || null, old.id, at, at);
      const done = run(app.db, "update profile_facts set superseded_at = ?, superseded_by = ?, updated_at = ? where id = ? and superseded_at is null", at, id, at, old.id);
      if (!Number(done.changes)) throw new HttpError(409, `画像事实 ${old.id} 刚被修订过，重读后再改`);
      return { id, subject, action: "revised" as const };
    });
  }
  const same = one<Row>(app.db, "select * from profile_facts where subject = ? and aspect = ? and coalesce(topic,'') = ? and text = ? and superseded_at is null and retracted = 0",
    subject, input.aspect, topic ?? "", text);
  if (same) {
    const merged = [...new Set([...json<string[]>(same.refs, []), ...refs])];
    run(app.db, "update profile_facts set refs = ?, updated_at = ?, stale_at = null where id = ?", JSON.stringify(merged), at, same.id);
    return { id: same.id, subject, action: "merged" };
  }
  const id = newId("pf");
  run(app.db, `insert into profile_facts(id,subject,aspect,topic,text,refs,run_id,"by",created_at,updated_at) values(?,?,?,?,?,?,?,?,?,?)`,
    id, subject, input.aspect, topic, text, JSON.stringify(refs), w.runId, w.by, at, at);
  return { id, subject, action: "added" };
}

/** Mark a fact wrong: a row that keeps it, says why and who, and supersedes it. */
export function retractProfileFact(app: App, id: string, reason: string, w: Writer): string {
  if (!reason.trim()) throw new HttpError(400, "要写依据（reason）");
  const old = currentFact(app, id, w.userId, w.scope ?? null);
  return tx(app.db, () => {
    const fresh = newId("pf");
    const at = now();
    run(app.db, `insert into profile_facts(id,subject,aspect,topic,text,refs,run_id,"by",reason,retracted,revises,created_at,updated_at) values(?,?,?,?,?,?,?,?,?,1,?,?,?)`,
      fresh, old.subject, old.aspect, old.topic, old.text, old.refs, w.runId, w.by, reason.trim(), old.id, at, at);
    const done = run(app.db, "update profile_facts set superseded_at = ?, superseded_by = ?, updated_at = ? where id = ? and superseded_at is null", at, fresh, at, old.id);
    if (!Number(done.changes)) throw new HttpError(409, `画像事实 ${id} 刚被修订过，重读后再改`);
    return fresh;
  });
}

/** A person marks a fact wrong from the web: one who sees it and may write every space it cites. */
export function retractProfileFactAs(app: App, id: string, userId: string, reason: string) {
  const r = currentFact(app, id, userId);
  const spaces = all<{ space_id: string }>(app.db, "select distinct space_id from sources where id in (select substr(value, 5, instr(value || '#', '#') - 5) from json_each(?))", r.refs);
  if (!spaces.length || spaces.some((s) => !canWrite(app, userId, s.space_id))) throw new HttpError(403, "没有这条事实所引原件的写权限");
  return retractProfileFact(app, id, reason, { userId, runId: null, by: `user:${userId}` });
}

// ------------------------------------------------------------------ reading

const staleBefore = () => new Date(Date.now() - STALE_DAYS * 86400_000).toISOString();

function toFact(r: Row, cut: string): ProfileFact {
  return {
    id: r.id, aspect: r.aspect as ProfileAspect, topic: r.topic, text: r.text, refs: json<string[]>(r.refs, []), updatedAt: r.updated_at,
    stale: !!r.stale_at || (STALE_ASPECTS.has(r.aspect) && r.updated_at < cut), by: r.by,
  };
}

/**
 * A subject's current facts as a reader may see them. Stale ones are left out unless asked for
 * (the web page shows them marked; a run is not given them).
 */
export function profileFacts(app: App, userId: string, subject: string, opts: { includeStale?: boolean; scope?: string[] | null } = {}): ProfileFact[] {
  const cut = staleBefore();
  const cache = new Map<string, boolean>();
  return all<Row>(app.db, "select * from profile_facts where subject = ? and superseded_at is null and retracted = 0 order by aspect, updated_at desc", subject)
    .filter((r) => refsVisible(app, userId, json<string[]>(r.refs, []), opts.scope ?? null, cache))
    .map((r) => toFact(r, cut))
    .filter((f) => opts.includeStale || !f.stale);
}

/** A chat's or person's profile (the subject in any form canonicalSubject takes). */
export function readProfile(app: App, userId: string, rawSubject: string, opts: { includeStale?: boolean; scope?: string[] | null } = {}): Profile {
  const { subject } = canonicalSubject(app, rawSubject);
  return { subject, name: subjectName(app, subject, userId), facts: profileFacts(app, userId, subject, opts) };
}

// ------------------------------------------------------------------ for 整理's task (and other runs)

/** A chat's profile as a run of this person may see it (no stale facts). */
export function chatProfile(app: App, chatId: string, userId: string = OWNER, scope: string[] | null = null): Profile {
  return readProfile(app, userId, `chat:${chatId}`, { scope });
}

/** Profiles of the people who wrote these lines (or any Feishu ids), only those with facts the reader may see. */
export function speakerProfiles(app: App, openIds: string[], userId: string = OWNER, scope: string[] | null = null): (Profile & { id: string })[] {
  const out: (Profile & { id: string })[] = [];
  const seen = new Set<string>();
  for (const id of openIds) {
    const subject = `person:${personKey(app, id)}`;
    if (seen.has(subject)) continue;
    seen.add(subject);
    const facts = profileFacts(app, userId, subject, { scope });
    if (facts.length) out.push({ id, subject, name: subjectName(app, subject, userId), facts });
  }
  return out;
}

/** The senders of a source's lines from `from` on (a batch of 整理), most active first. */
export function speakersOf(app: App, sourceId: string, from = 1): string[] {
  return all<{ sender_id: string }>(app.db,
    "select sender_id from lark_messages where source_id = ? and line >= ? and sender_kind in ('user','owner') and sender_id is not null group by sender_id order by count(*) desc limit 30",
    sourceId, from).map((r) => r.sender_id);
}

/**
 * The open items of this person a chat is tied to: the chat's sources are among an item's materials,
 * some current finding of the chat points at it, or the item came from lines of this chat (its
 * sources cite them), so 整理 can tie the owner's later reply to it (事项收尾 goes by that,
 * items/expiry.ts). Not an item the owner took the chat out of
 * (removed from its materials, or dropped from its 关注's list): that chat is not to be tied to it again.
 */
export function chatOpenItems(app: App, chatId: string, userId: string = OWNER): { id: string; title: string }[] {
  const sources = all<{ id: string }>(app.db, "select id from sources where kind = 'chat' and deleted_at is null and (uri = ?1 or uri like ?2)", `lark:${chatId}`, `lark:${chatId}@%`).map((r) => r.id);
  const ids = new Set<string>([
    ...all<{ item_id: string }>(app.db, "select distinct item_id from item_materials where kind = 'source' and ref in (select value from json_each(?))", JSON.stringify(sources)).map((r) => r.item_id),
    ...all<{ item_id: string }>(app.db, "select distinct item_id from source_findings where chat_id = ? and item_id is not null and superseded_at is null and retracted = 0", chatId).map((r) => r.item_id),
    ...all<{ id: string }>(app.db, `select i.id from items i where i.user_id = ? and i.status not in ('done','cancelled','expired')
        and exists(select 1 from json_each(i.source_refs) j, json_each(?) s where j.value = 'src:' || s.value or substr(j.value, 1, length(s.value) + 5) = 'src:' || s.value || '#')
      order by i.created_at desc limit 20`, userId, JSON.stringify(sources)).map((r) => r.id),
  ]);
  const out: { id: string; title: string }[] = [];
  for (const id of ids) {
    const item = findItem(app, id);
    if (!item || isClosed(item.status) || (item.userId ?? OWNER) !== userId || !itemAccess(app, userId, item, "read")) continue;
    if (one(app.db, "select 1 from item_chat_follow where item_id = ? and chat_id = ? and state = 'removed'", item.id, chatId) || chatFollowChoices(app, item.id).dropped.has(chatId)) continue;
    out.push({ id: item.id, title: item.title });
  }
  return out;
}

/** The latest findings of a chat (or of one source), for the next batch to go on from. */
export function lastFindings(app: App, where: { chat?: string; source?: string }, userId: string = OWNER, limit = 20, scope: string[] | null = null): Finding[] {
  return listFindings(app, userId, { ...where, limit, scope });
}

// ------------------------------------------------------------------ the person at hand, for a run

const ASPECT_WORDS: Record<string, string> = { role: "角色", works_on: "在做", key_in: "关键人物" };
const factWords = (f: ProfileFact) => `${ASPECT_WORDS[f.aspect] ?? f.aspect}${f.topic ? `（${f.topic}）` : ""}：${f.text}`;

/**
 * What a run is told about a person it is dealing with, in one line. The owner's own runs: their card
 * (agents/work-state.ts personLine), plus the shared facts the card does not mention yet. Anyone else's
 * run (a member's, one answering a guest) never gets the owner's card: only the shared facts this reader
 * may see in the run's spaces (`scope`). Empty when there is nothing.
 */
export function personBrief(app: App, who: { id?: string | null; name?: string | null }, reader: { userId: string; guest?: boolean; scope?: string[] | null }, limit = 3): string {
  const id = who.id?.trim();
  const facts = id ? profileFacts(app, reader.userId, `person:${personKey(app, id)}`, { scope: reader.scope ?? null }) : [];
  if (reader.userId !== OWNER || reader.guest) return facts.slice(0, limit).map(factWords).join("；");
  const card = personCard(app, who);
  const line = card ? `${card.summary ? truncate(card.summary, 120) : card.title}（人物卡 personal:${card.slug}）` : "";
  const extra = facts.filter((f) => !card || (!card.body.includes(f.id) && !card.body.includes(f.text))).slice(0, limit);
  return [line, extra.length ? `${card ? "卡片之外，" : ""}整理记下的：${extra.map(factWords).join("；")}` : ""].filter(Boolean).join("；");
}
