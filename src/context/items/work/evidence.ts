import { can } from "../../../kernel/identity/permissions.ts";
import { sourceVisible } from "../../../kernel/identity/visibility.ts";
import { isHiddenPrivate } from "../../../kernel/identity/visibility/private.ts";
import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { readerAccess, readerSeesLines } from "../../../kernel/identity/chat-readers.ts";
import { accessibleSpaces, canReadConversation, OWNER, personalSpaceId } from "../../../core/users.ts";
import { HttpError, truncate } from "../../../core/util.ts";
import { entryCite, entryCiteClosed, entryCiteOpen, entryCiteText, type EntryCite } from "../../sources/shared/cites.ts";

/**
 * Whether a conversation belongs to the same chat as the one a run is answering (the conversation
 * itself, or another topic of the same group or private chat). The people in that chat already see
 * its messages, so the run may read and cite them although the group is filed in someone else's space.
 */
export async function inAnsweredChat(app: App, answering: string | null | undefined, conversationId: string) {
  if (!answering) return false;
  if (answering === conversationId) return true;
  const chat = (id: string) => one<{ channel: string; external_id: string | null }>(app.db, "select channel, external_id from conversations where id = ?", id);
  const a = await chat(answering), b = await chat(conversationId);
  return !!a?.external_id && !!b?.external_id && a.channel === b.channel && a.external_id.split("#")[0] === b.external_id.split("#")[0];
}

/** The conversation a run answers (its delivery thread), if any. */
export async function runConversation(app: App, runId: string | null | undefined) {
  if (!runId) return null;
  return (await one<{ c: string | null }>(app.db, "select coalesce(json_extract(input, '$.conversationId'), json_extract(input, '$.threadId')) c from runs where id = ?", runId))?.c ?? null;
}

/**
 * A share entry cited as `src:<entryId>` (sources/shared/cites.ts): its target space stands where an
 * original's own space would, the reader must read the original through it, and lines are the
 * original's. One revoked and one whose original was deleted are told apart, to whoever may read the
 * entry's space; a reader who may not read the entry cannot cite it.
 */
async function checkEntryRef(app: App, e: EntryCite, ref: string, userId: string, scope: string[] | null, allowed: string[] | null, lines: [string | undefined, string | undefined]) {
  const space = e.entry.spaceId;
  if ((scope && !scope.includes(space)) || (allowed && !allowed.includes(space)) || !await can(app, userId, "sources.view", space)) throw new HttpError(403, `无权引用空间 ${space} 的来源`);
  const closed = entryCiteClosed(e);
  if (closed) throw new HttpError(400, `${closed}：${ref}`);
  if (await entryCiteOpen(app, userId, e) === false) throw new HttpError(403, `无权引用 ${ref}`);
  const [a, b] = lines;
  if (a && (Number(b ?? a) < Number(a) || Number(b ?? a) > (await entryCiteText(app, e)).split("\n").length)) throw new HttpError(400, `来源行号越界：${ref}`);
}

/**
 * References may cross spaces only when both the caller and the item's owner can read them. Passing
 * `answering` (the run's conversation id, or null) says the caller is `userId` itself: it may then also
 * cite the chat it is answering and, over its usual spaces, the groups it reads beyond them
 * (auth/chat-readers.ts; a chat only on lines it may see).
 */
export async function validateItemRefs(app: App, refs: string[], userId: string, scope: string[] | null = null, answering?: string | null) {
  const allowed = await accessibleSpaces(app, userId);
  for (const ref of refs) {
    const m = /^(src|mem|msg):([A-Za-z0-9_-]+)(?:#L([1-9]\d*)(?:-L([1-9]\d*))?)?$/.exec(ref);
    if (!m || (m[1] !== "src" && m[3])) throw new HttpError(400, `来源格式错误：${ref}`);
    const row = m[1] === "src"
      ? await one<{ space_id: string; lines?: number }>(app.db, "select space_id, length(text)-length(replace(text,char(10),''))+1 as lines from sources where id=? and deleted_at is null", m[2])
      : m[1] === "mem"
        ? await one<{ space_id: string }>(app.db, "select space_id from memories where id=?", m[2])
        : await one<{ space_id: string; conversation_id: string }>(app.db, "select c.space_id, m.conversation_id from messages m join conversations c on c.id=m.conversation_id where m.id=?", m[2]);
    if (!row && m[1] === "src") {
      const e = await entryCite(app, m[2]);
      if (e) {
        await checkEntryRef(app, e, ref, userId, scope, allowed, [m[3], m[4]]);
        continue;
      }
    }
    if (!row) throw new HttpError(400, `来源不存在或已删除：${ref}`);
    if ("conversation_id" in row && await inAnsweredChat(app, answering, String(row.conversation_id))) continue;
    if (m[1] === "src" && answering !== undefined && userId !== OWNER && (!scope || scope.includes(personalSpaceId(userId)))
      && !(allowed && allowed.includes(row.space_id))) {
      const access = await readerAccess(app, userId, m[2]);
      if (access && readerSeesLines(access, m[3] ? Number(m[3]) : undefined, m[3] ? Number(m[4] ?? m[3]) : undefined)) continue;
    }
    if ((scope && !scope.includes(row.space_id)) || (allowed && !allowed.includes(row.space_id))) throw new HttpError(403, `无权引用空间 ${row.space_id} 的来源`);
    if (m[3] && (Number(m[4] ?? m[3]) < Number(m[3]) || Number(m[4] ?? m[3]) > ("lines" in row ? Number(row.lines) : 0))) throw new HttpError(400, `来源行号越界：${ref}`);
  }
}

/** Read the same range for the label and the excerpt. A chat reader may see only some lines. */
async function citedLines(app: App, userId: string, ref: string) {
  const m = /^src:([A-Za-z0-9_-]+)(?:#L([1-9]\d*)(?:-L?([1-9]\d*))?)?$/.exec(ref);
  if (!m) return null;
  const s = await one<{ title: string; kind: string; text: string; space_id: string }>(app.db, "select title, kind, text, space_id from sources where id = ? and deleted_at is null", m[1]);
  if (!s) return entryCitedLines(app, userId, m);
  const lines = s.text.split("\n");
  const from = Number(m[2] ?? 1);
  const to = m[2] ? Number(m[3] ?? m[2]) : Math.min(lines.length, 3);
  if (from > to || to > lines.length) return null;
  if (await sourceVisible(app, userId, m[1]) !== true) {
    const access = await readerAccess(app, userId, m[1]);
    if (!access || !readerSeesLines(access, from, to)) return null;
  }
  return { title: s.title, kind: s.kind, spaceId: s.space_id, lines: lines.slice(from - 1, to), numbered: !!m[2] };
}

/** A share entry's lines for a reader who reads its original through it, under the entry's space; null otherwise. */
async function entryCitedLines(app: App, userId: string, m: RegExpExecArray) {
  const e = await entryCite(app, m[1]);
  if (!e || await entryCiteOpen(app, userId, e) !== true) return null;
  const lines = (await entryCiteText(app, e)).split("\n");
  const from = Number(m[2] ?? 1);
  const to = m[2] ? Number(m[3] ?? m[2]) : Math.min(lines.length, 3);
  if (from > to || to > lines.length) return null;
  return { title: e.original!.title, kind: e.original!.kind, spaceId: e.entry.spaceId, lines: lines.slice(from - 1, to), numbered: !!m[2] };
}

/**
 * A short readable excerpt for a reference, so a reader sees what it says before opening it:
 * the cited lines of a source (chat lines without their time and message id), a memory, or a
 * conversation message. Null when the reference is unavailable to this reader.
 */
export async function refExcerpt(app: App, ref: string, max = 60, userId: string): Promise<{ title: string; text: string; spaceId: string } | null> {
  const m = /^(mem|msg):([A-Za-z0-9_-]+)$/.exec(ref);
  const clip = (s: string) => {
    const t = s.replace(/\s+/g, " ").trim();
    return t.length > max ? `${t.slice(0, max)}…` : t;
  };
  if (m?.[1] === "mem") {
    const r = await one<{ text: string; space_id: string }>(app.db, "select content as text, space_id from memories where id = ?", m[2]);
    return r && await can(app, userId, "memories.view", r.space_id) && !await isHiddenPrivate(app, userId, "memory", m[2]) ? { title: "记忆", text: clip(r.text), spaceId: r.space_id } : null;
  }
  if (m?.[1] === "msg") {
    const r = await one<{ text: string; role: string; space_id: string; user_id: string }>(app.db, "select m.text, m.role, c.space_id, c.user_id from messages m join conversations c on c.id = m.conversation_id where m.id = ?", m[2]);
    return r && await canReadConversation(app, userId, r) && await can(app, userId, "conversations.view") ? { title: r.role === "user" ? "本人说" : "助理说", text: clip(r.text), spaceId: r.space_id } : null;
  }
  const s = await citedLines(app, userId, ref);
  if (!s) return null;
  const picked = s.lines.map((l) =>
    s.kind === "chat"
      ? l
          .replace(/^\[[^\]]*\]\s*/, "") // [2026-10-19 07:02 · 话题 …]
          .replace(/\s*\((?:om|omt)_[\w-]+\)\s*$/, "") // trailing (om_…)
          .replace(/ ⏎ /g, " ")
      : l,
  );
  return { title: s.title, text: clip(picked.join(" ")), spaceId: s.spaceId };
}

/** Who said it where, which document, what record: the words a citation of `ref` is shown with. */
export async function refName(app: App, ref: string, userId: string): Promise<string | null> {
  if (!ref.startsWith("src:")) {
    const ex = await refExcerpt(app, ref, 200, userId);
    if (!ex) return null;
    if (ref.startsWith("mem:")) return "记下的记忆";
    return ex.title === "本人说" ? "你之前说的" : "助手之前说的";
  }
  const ex = await citedLines(app, userId, ref);
  if (!ex) return null;
  const title = truncate(ex.title.replace(/[[\]]/g, " ").trim(), 24);
  if (ex.kind !== "chat") return `《${title}》`;
  // A chat line reads `[time · topic] 小王: …` (the owner as `名字（本人）`).
  const lines = ex.numbered ? ex.lines : [];
  const who = [...new Set(lines.map((l) => /^\[[^\]]*\]\s*([^:：\n]{1,30}?)\s*[:：]/.exec(l.trim())?.[1]?.trim()).filter((x): x is string => !!x).map((x) => (/（本人）$/.test(x) ? "你" : x)))];
  return who.length ? `${who.slice(0, 2).join("、")}${who.length > 2 ? "等" : ""}在「${title}」说的` : `「${title}」里的消息`;
}
