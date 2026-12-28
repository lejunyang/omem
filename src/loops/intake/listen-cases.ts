import type { App } from "../../core/app.ts";
import { NOT_MEETING } from "../../context/cases/records.ts";
import { all, one } from "../../core/db.ts";
import { accessibleSpaces, personalSpaceId } from "../../core/users.ts";
import { isToolOwner } from "../../kernel/identity/tools.ts";
import { can, isOwner } from "../../kernel/identity/permissions.ts";
import { readableSourceIds, sourceVisible } from "../../kernel/identity/visibility.ts";
import { json, truncate } from "../../core/util.ts";
import type { ListenContext } from "./listen.ts";

/**
 * The cases of 「关注」(reply_samples): someone asked something somewhere, the assistant did something
 * (a draft, a direct reply, nothing), the owner decided (sent, edited, dropped with a reason), replied
 * themselves, or corrected it later on the web. Cases are what the handlers, the screening and the
 * coach learn from: the nearest ones go into the prompts, listen-coach files them into scenes.
 */

/** Where listen-coach's lessons of a 关注 live (a work file in its space; the source tree shows 关注/ as folders). */
export function playbookPath(c: Pick<ListenContext, "name" | "id"> & Partial<Pick<ListenContext, "kind" | "playbookFile">>) {
  if (c.playbookFile) return c.playbookFile;
  if (c.kind === "situation") return `关注/情境-${c.id}/经验.md`;
  const name = c.name.replace(/[\\/:*?"<>|#\s]+/g, " ").trim().slice(0, 40) || c.id;
  return `关注/${name}/经验.md`;
}

/**
 * Where the lessons the owner showed by doing go (a demonstration organized by skill-from-demo,
 * remote/demos.ts): next to the 关注's 经验.md, one file per demonstration. listen-coach does not
 * rewrite them; the handlers read them with the lessons.
 */
export function demoLessonsDir(c: Pick<ListenContext, "name" | "id"> & Partial<Pick<ListenContext, "kind" | "playbookFile">>) {
  const path = playbookPath(c);
  return `${path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : path}/演示`;
}

type BookContext = Pick<ListenContext, "name" | "id" | "kind" | "spaceId" | "userId" | "playbookFile">;
/** 和写入者使用同一空间。目录名不是身份；情境的教练把主经验写在本人的空间。 */
export function playbookLocation(c: BookContext, demo = false) {
  return (!demo && (c.kind === "situation" || !isToolOwner(c.userId)) ? null : c.spaceId) ?? personalSpaceId(c.userId);
}
function visibleIn(spaces: readonly string[] | null, space: string) { return spaces === null || spaces.includes(space); }

/** 已处于可见空间还不够：工作文件也可能被改为 restricted，先过滤再取正文/标题/ID。 */
export async function readablePlaybookRow(app: App, c: BookContext, userId: string, readable: readonly string[] | null) {
  const space = playbookLocation(c);
  if (!visibleIn(readable, space) || !await can(app, userId, "sources.view", space)) return;
  const file = await one<{ id: string }>(app.db,
    "select id from sources where uri = ? and space_id = ? and deleted_at is null limit 1", `work/${playbookPath(c)}`, space);
  if (!file || await sourceVisible(app, userId, file.id) !== true) return;
  return one<{ id: string; text: string; updated_at: string }>(app.db, "select id, text, updated_at from sources where id = ?", file.id);
}

/** The demonstrated lessons of a 关注 (newest first), as text; empty when there are none. */
export async function demoLessonsOf(app: App, c: BookContext, max = 3000, readableGiven?: Awaited<ReturnType<typeof accessibleSpaces>>, userId = c.userId) {
  const readable = readableGiven === undefined ? await accessibleSpaces(app, c.userId) : readableGiven;
  const space = playbookLocation(c, true);
  if (!visibleIn(readable, space) || !await can(app, userId, "sources.view", space)) return "";
  const prefix = `work/${demoLessonsDir(c)}/`;
  // A range on uri, not LIKE: a 关注's name may hold `_` or `%`.
  const rows: { title: string; text: string }[] = [];
  // 只枚举这一目录的 ID；授权筛选在十条预算之前，不把整个空间的可见材料做一遍全量子查询。
  for (let offset = 0; rows.length < 10; offset += 32) {
    const candidates = await all<{ id: string }>(app.db, "select id from sources where space_id = ? and uri >= ? and uri < ? and kind = 'work' and deleted_at is null order by updated_at desc, id desc limit 32 offset ?", space, prefix, `${prefix}￿`, offset);
    if (!candidates.length) break;
    const allowed = await readableSourceIds(app, userId, candidates.map(r => r.id), space);
    for (const c of candidates) if (allowed.has(c.id)) {
      const row = await one<{ title: string; text: string }>(app.db, "select title, text from sources where id = ?", c.id);
      if (row) rows.push(row);
      if (rows.length === 10) break;
    }
    if (candidates.length < 32) break;
  }
  return rows.length ? truncate(rows.map((r) => `### ${r.title}\n\n${r.text.trim()}`).join("\n\n"), max) : "";
}

/**
 * The lessons listen-coach wrote for a 关注 (its work file), as text, followed by what the owner
 * demonstrated (`demos: false` leaves those out); empty when there are none yet.
 */
export async function playbookOf(app: App, c: BookContext, max = 4000, opts: { demos?: boolean; readable?: string[] | null; userId?: string } = {}) {
  const userId = opts.userId ?? c.userId;
  const readable = opts.readable === undefined ? await accessibleSpaces(app, userId) : opts.readable;
  const row = await readablePlaybookRow(app, c, userId, readable);
  const own = row ? row.text.trim() : "";
  const shown = opts.demos === false ? "" : await demoLessonsOf(app, c, Math.max(1000, Math.floor(max / 2)), readable, userId);
  const text = [own, shown ? `## 本人演示过的做法\n\n${shown}` : ""].filter(Boolean).join("\n\n");
  return text ? truncate(text, max) : "";
}

export { NOT_MEETING };

/** 案例可能合了几条消息。按完整编号找，回看历史时还要认出同一条答复生成的旧案例。 */
export async function casesForMessage(app: App, contextId: string, messageId: string, answerCaseId?: string) {
  const rows = await all<{ id: string; message_ids: string }>(app.db,
    "select id, message_ids from reply_samples where context_id = ? and (id = ? or instr(message_ids, ?) > 0) order by created_at desc",
    contextId, answerCaseId ?? null, JSON.stringify(messageId));
  return rows.map(row => ({ id: row.id, messageIds: json<string[]>(row.message_ids, []) }))
    .filter(row => row.id === answerCaseId || row.messageIds.includes(messageId));
}

export type CaseLite = {
  id: string; context_id: string | null; chat_id: string; chat_kind: string; chat_name: string; settled_at: string | null; asker_id: string | null; asker_name: string; ask: string;
  draft: string | null; decision: string | null; final: string | null; reason: string | null; owner_reply: string | null;
  verdict: string | null; note: string | null; scene: string | null; checked: string | null; created_at: string;
};

const grams = (s: string) => {
  const t = s.replace(/\s+/g, "").toLowerCase();
  const out = new Set<string>();
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
  return out;
};
function overlap(a: Set<string>, b: Set<string>) {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const g of a) if (b.has(g)) n++;
  return n / Math.min(a.size, b.size);
}

/**
 * The cases closest to a new message: of this 关注 (or all of this person's own; for the owner also those of the
 * members' 关注, as before: a caller asks only where all of them may be read, injection.ts globalCaseHistory), the same person and group
 * first, then by how alike the question reads, newer ahead of older. Only cases that teach something:
 * the owner decided, replied themselves, corrected it, or the assistant stayed quiet for a reason.
 */
export async function nearCases(app: App, to: { userId: string; contextId?: string | null; askerId?: string | null; askerName?: string | null; chatId?: string | null; text: string }, limit = 6): Promise<CaseLite[]> {
  const rows = await all<CaseLite>(
    app.db,
    `select id, context_id, chat_id, chat_kind, chat_name, settled_at, asker_id, asker_name, ask, draft, decision, final, reason, owner_reply, verdict, note, scene, checked, created_at
     from reply_samples where (decision is not null or owner_reply is not null or verdict is not null or settled_at is not null)
     and ${NOT_MEETING} and ${to.contextId ? "context_id = ?" : `(user_id = ?${await isOwner(app, to.userId) ? " or context_id is not null" : ""})`} order by created_at desc limit 400`,
    to.contextId || to.userId,
  );
  const q = grams(to.text);
  const nowMs = Date.now();
  const scored = rows.map((r) => {
    let s = overlap(q, grams(r.ask)) * 3;
    if (to.askerId && r.asker_id === to.askerId) s += 2;
    else if (to.askerName && r.asker_name && r.asker_name === to.askerName) s += 2;
    if (to.chatId && r.chat_id === to.chatId) s += 1;
    if (r.verdict || r.decision === "edited" || r.decision === "dropped" || r.decision === "disliked") s += 0.5;
    // A silence the owner let stand teaches less than a decision or their own reply.
    if (!r.decision && !r.owner_reply && !r.verdict) s -= 0.5;
    s -= Math.min(1, (nowMs - Date.parse(r.created_at)) / (60 * 86400_000));
    return { r, s };
  });
  return scored.sort((a, b) => b.s - a.s).slice(0, limit).map((x) => x.r);
}

const REASONS: Record<string, string> = { "no-need": "不用回", verbose: "太啰嗦", "no-conclusion": "没有结论", self: "本人自己回", "not-ours": "不该回", "owner-decides": "该本人来定", wrong: "结论不对或没依据", useless: "没帮上忙", unfit: "内容不合适", other: "其他" };
const DECIDED: Record<string, string> = { sent: "本人照发了", edited: "本人改了再发", dropped: "本人没发", auto: "自动发出", disliked: "自动发出后本人不满意", quiet: "助手没回", preempted: "草稿还没到本人就自己回了" };
const VERDICT: Record<string, string> = { "should-reply": "本人说该回", "should-not": "本人说不该回", wrong: "本人说回得不对" };

/** Cases as lines for a prompt: who asked what where, what the assistant did, what the owner made of it. */
export function casesText(cases: CaseLite[]) {
  return cases
    .map((c) => {
      if (c.chat_kind === "meeting") return `- [${c.id}] ${meetingCaseText(c)}`;
      const parts = [`${c.asker_name || "有人"}${c.chat_kind === "p2p" ? "私聊" : `在「${truncate(c.chat_name || c.chat_id, 20)}」`}${c.scene ? `（${c.scene}）` : ""}：${truncate(c.ask.replace(/\s+/g, " "), 160)}`];
      if (c.checked) parts.push(`助手查了：${truncate(c.checked, 120)}`);
      if (c.draft) parts.push(`助手拟的：${truncate(c.draft.replace(/\s+/g, " "), 160)}`);
      // The owner's sentence on a draft they did not send (有人找你's card) when there is no correction from the web carrying it.
      const said = c.decision === "dropped" && c.note && !c.verdict ? `：${truncate(c.note, 120)}` : "";
      if (c.decision) parts.push(`${DECIDED[c.decision] ?? c.decision}${c.reason ? `（${REASONS[c.reason] ?? c.reason}${said}）` : ""}${c.decision === "edited" && c.final ? `：${truncate(c.final.replace(/\s+/g, " "), 160)}` : ""}`);
      if (c.owner_reply) parts.push(`本人自己回了：${truncate(c.owner_reply.replace(/\s+/g, " "), 200)}`);
      if (c.verdict) parts.push(`${VERDICT[c.verdict] ?? c.verdict}${c.note ? `：${truncate(c.note, 120)}` : ""}`);
      if (!c.decision && !c.owner_reply && !c.verdict && c.settled_at) parts.push("本人没回");
      return `- [${c.id}] ${parts.join("；")}`;
    })
    .join("\n");
}

/** A meeting the 关注 asked about (listen-meetings.ts): which one, and whether the assistant went in. */
function meetingCaseText(c: CaseLite) {
  const did =
    c.decision === "sent" ? "本人让助手进会旁听"
    : c.decision === "auto" ? "助手直接进会旁听（关注设的是直接旁听）"
    : c.decision === "dropped" ? (c.reason === "never" ? "本人说这个会以后不用问" : "本人说这次不用旁听")
    : "本人没答";
  return `${c.ask}${c.asker_name ? `（${c.asker_name} 发起）` : ""}${c.scene ? `（${c.scene}）` : ""}：${did}${c.verdict ? `；${VERDICT[c.verdict] ?? c.verdict}${c.note ? `：${truncate(c.note, 120)}` : ""}` : ""}`;
}
