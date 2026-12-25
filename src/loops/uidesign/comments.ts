/**
 * Comments on a prototype (docs/v2/loops/ui-design.md §7): people say what to change right on the page. Four
 * ways in land in one table (`uidesign_comments`): the preview page's own overlay (comments-preview.ts,
 * a logged-in person or a key link's holder), the browser extension's “提给原型” (with the element's
 * computed styles), a reply under the version's message in Feishu (text and images, no place on the
 * page), and the web (`/api/uidesign/protos/:id/comments`, no place either).
 *
 * The comments that are still open go to the prototyper as one batch (`handOffComments`, “按批注改”):
 * the same session as any later request (protos.ts continueProto), the batch marked `doing`. The
 * prototyper marks each one done with a word on how, or asks the person who wrote it
 * (`uidesign_proto_comments` with `update`); when it hands the next version in, what it marked done is
 * recorded at that version and what it left goes back to `open` (`settleCommentBatch`), and the
 * version's message says which, plus the pending comments that were not part of that turn's batch.
 *
 * Who may: anyone who may read the prototype's space, and a key link's holder on the preview page, read
 * and add. Changing a comment's status (closing it) is for whoever wrote it, whoever started the
 * prototype, or the owner; a key link's holder may only rewrite what they wrote.
 */
import { seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { all, one, run, withinTx, dbAfter } from "../../core/db.ts";
import { getSpace } from "../../core/spaces.ts";
import { accessibleSpaces, OWNER, userName } from "../../core/users.ts";
import { HttpError, newId, now, truncate } from "../../core/util.ts";
import { repoProtoOf, sceneAddress, sceneValue } from "./protos/repo-proto.ts";
import { continueProto, getProto, protoOfRun, protoVersions, say, type UiProto } from "./protos/index.ts";
import { patchLines, patchSentence, type StylePatch } from "./patches.ts";

export type CommentStatus = "open" | "doing" | "done" | "dropped";
export type CommentSource = "preview" | "extension" | "lark" | "web";
export const COMMENT_STATUSES: CommentStatus[] = ["open", "doing", "done", "dropped"];

/** Where on the page: the element's text (its start), its box in page coordinates, the viewport, the page's path. */
export type CommentAnchor = {
  text?: string;
  rect?: { x: number; y: number; w: number; h: number };
  viewport?: { w: number; h: number };
  /** The page's path under the preview's base, query included. */
  path?: string;
};
export type CommentImage = { url: string; title?: string };

export type UiComment = {
  id: string;
  protoId: string;
  seq: number;
  version: number;
  scene: string | null;
  selector: string | null;
  anchor: CommentAnchor | null;
  shotId: string | null;
  body: string;
  images: CommentImage[];
  author: { userId: string | null; keyId: string | null; name: string };
  source: CommentSource;
  status: CommentStatus;
  batchRun: string | null;
  fixedIn: number | null;
  reply: string | null;
  replyAt: string | null;
  /** A style patch tweaked on the preview page (patches.ts); null for words only. */
  patch: StylePatch | null;
  createdAt: string;
  updatedAt: string;
};

type Row = {
  id: string; proto_id: string; space_id: string; seq: number; version: number; scene: string | null; selector: string | null; anchor: string | null; shot_id: string | null;
  body: string; images: string; author_user: string | null; author_key: string | null; author_name: string; source: CommentSource; status: CommentStatus;
  batch_run: string | null; fixed_in: number | null; reply: string | null; reply_at: string | null; patch?: string | null; created_at: string; updated_at: string;
};
const toComment = (r: Row): UiComment => ({
  id: r.id, protoId: r.proto_id, seq: r.seq, version: r.version, scene: r.scene, selector: r.selector, anchor: r.anchor ? (JSON.parse(r.anchor) as CommentAnchor) : null,
  shotId: r.shot_id, body: r.body, images: JSON.parse(r.images || "[]") as CommentImage[], author: { userId: r.author_user, keyId: r.author_key, name: r.author_name },
  source: r.source, status: r.status, batchRun: r.batch_run, fixedIn: r.fixed_in, reply: r.reply, replyAt: r.reply_at, patch: r.patch ? (JSON.parse(r.patch) as StylePatch) : null, createdAt: r.created_at, updatedAt: r.updated_at,
});

/**
 * Who is commenting: a person (logged in to omem, by the web, the extension or a preview ticket), the
 * holder of a preview's key link (with the name they gave), or someone in Feishu who is no user here.
 */
export type Commenter = { userId: string } | { keyId: string; name: string } | { larkName: string };

/** Said under each version's message: where people say what to change. */
export const COMMENT_HINT = "要改的地方：打开场景链接，点页面右下角的“批注”指着元素提；也可以直接回复这条消息（飞书里的回复记成这一版的批注）。攒够了让助手“按批注改”。";

const LIST_MAX = 300;
const BATCH_MAX = 50;

const readable = async (app: App, userId: string, p: Pick<UiProto, "spaceId" | "repoSpaceId">) => {
  if (userId === OWNER) return true;
  const spaces = await accessibleSpaces(app, userId);
  return !spaces || spaces.includes(p.spaceId) || spaces.includes(p.repoSpaceId);
};

/** The prototype as this commenter may see it: a key link only for the prototype its preview belongs to. */
async function protoFor(app: App, by: Commenter, id: string, preview?: string): Promise<UiProto> {
  const p = await getProto(app, id);
  if ("userId" in by) {
    if (!await readable(app, by.userId, p)) throw new HttpError(404, `没有这个原型：${id}`);
  } else if ("keyId" in by) {
    if (!preview || p.previewId !== preview) throw new HttpError(404, `没有这个原型：${id}`);
  }
  return p;
}

/** The prototype a preview belongs to (its preview page gets the comments overlay); null for any other preview. */
export async function protoByPreview(app: App, previewId: string): Promise<UiProto | null> {
  const r = await one<{ id: string }>(app.db, "select id from uidesign_protos where preview_id = ? and status <> 'dropped' order by updated_at desc limit 1", previewId);
  return r ? await getProto(app, r.id) : null;
}

/**
 * Which scene an address shows, by the repository's `sceneParam`: a path part (`/scene/{scene}`) at the
 * start of the page's path, or a query (`__mock=preset:{scene}`). `path` is under the preview's base,
 * query included. Null when it names none.
 */
export function sceneFromPath(path: string, sceneParam: string | undefined): string | null {
  if (!sceneParam || !sceneParam.includes("{scene}")) return null;
  const [rawPath, rawQuery = ""] = path.split("#")[0].split("?");
  const quote = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const decode = (s: string) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  if (sceneParam.startsWith("/")) {
    const tpl = "/" + sceneParam.replace(/^\/+|\/+$/g, "");
    const [before, after] = tpl.split("{scene}");
    const m = new RegExp(`^${quote(before)}([^/?#]+)${quote(after)}(?:/|$)`).exec("/" + rawPath.replace(/^\/+/, ""));
    return m ? decode(m[1]) : null;
  }
  // A query: the part holding {scene} is `key=value-pattern`.
  const part = sceneParam.replace(/^[?&]/, "").split("&").find((x) => x.includes("{scene}"));
  if (!part) return null;
  const eq = part.indexOf("=");
  if (eq < 0) return null;
  const key = part.slice(0, eq);
  const [before, after] = part.slice(eq + 1).split("{scene}");
  for (const kv of rawQuery.split("&")) {
    const i = kv.indexOf("=");
    if (i < 0 || decode(kv.slice(0, i).replace(/\+/g, " ")) !== key) continue;
    const value = decode(kv.slice(i + 1).replace(/\+/g, " "));
    if (value.startsWith(before) && value.endsWith(after) && value.length > before.length + after.length) return value.slice(before.length, value.length - after.length);
  }
  return null;
}

/** The scene a page of this prototype shows (by the repository's convention). */
export async function protoSceneOf(app: App, p: UiProto, path: string): Promise<string | null> {
  let param: string | undefined;
  try {
    param = repoProtoOf(await getSpace(app, p.repoSpaceId))?.sceneParam;
  } catch {
    return null;
  }
  return sceneFromPath(path, param);
}

/** The part of a preview address under its base (`/pv/<id>/refund/1?x` → `/refund/1?x`); null when it is no preview address. */
export function previewOfUrl(url: string): { preview: string; path: string } | null {
  let pathname = url;
  try {
    const u = new URL(url, "http://x");
    pathname = u.pathname + u.search;
  } catch {
    return null;
  }
  const m = /^\/pv\/([A-Za-z0-9_-]{1,64})(\/[^#]*)?$/.exec(pathname);
  if (!m) return null;
  return { preview: m[1], path: (m[2] ?? "/").replace(/^\/~\d{2,5}(?=\/|$)/, "") || "/" };
}

// ---- reading ------------------------------------------------------------------------------------

export type ListOpts = { version?: number; status?: CommentStatus; scene?: string };

/**
 * A prototype's comments, by number. `version`: what was said on that version, and, on the latest one,
 * what is still open or being changed from before and what that version fixed.
 */
export async function protoComments(app: App, p: UiProto, opts: ListOpts = {}): Promise<UiComment[]> {
  const rows = (await all<Row>(app.db, "select * from uidesign_comments where proto_id = ? order by seq limit ?", p.id, LIST_MAX)).map(toComment);
  return rows.filter((c) => {
    if (opts.status && c.status !== opts.status) return false;
    if (opts.scene && c.scene !== opts.scene) return false;
    if (opts.version === undefined) return true;
    if (c.version === opts.version || c.fixedIn === opts.version) return true;
    return opts.version === p.version && c.version < p.version && (c.status === "open" || c.status === "doing");
  });
}

export async function listComments(app: App, by: Commenter, protoId: string, opts: ListOpts & { preview?: string } = {}): Promise<UiComment[]> {
  return protoComments(app, await protoFor(app, by, protoId, opts.preview), opts);
}

export async function getComment(app: App, id: string): Promise<UiComment> {
  const r = await one<Row>(app.db, "select * from uidesign_comments where id = ?", id);
  if (!r) throw new HttpError(404, `没有这条批注：${id}`);
  return toComment(r);
}
async function commentBySeq(app: App, protoId: string, seq: number): Promise<UiComment | null> {
  const r = await one<Row>(app.db, "select * from uidesign_comments where proto_id = ? and seq = ?", protoId, seq);
  return r ? toComment(r) : null;
}

const mine = (by: Commenter, c: UiComment) => ("userId" in by ? c.author.userId === by.userId : "keyId" in by ? c.author.keyId === by.keyId : false);
/** May change its status (close it, reopen it, say it is done): whoever wrote it, whoever started the prototype, the owner. */
export function mayManage(p: UiProto, by: Commenter, c: UiComment): boolean {
  if (!("userId" in by)) return false;
  return by.userId === OWNER || by.userId === p.createdBy || c.author.userId === by.userId;
}
/** What a viewer may do with a comment, for the page and the web. */
export function commentView(p: UiProto, by: Commenter, c: UiComment) {
  return { ...c, mine: mine(by, c), canManage: mayManage(p, by, c) };
}

// ---- adding and changing --------------------------------------------------------------------------

export type AddInput = {
  body: string;
  version?: number;
  scene?: string | null;
  selector?: string | null;
  anchor?: CommentAnchor | null;
  shotId?: string | null;
  images?: CommentImage[];
  source: CommentSource;
  /** A style patch (checked by patches.ts checkPatch); its sentence is the body when no words were written. */
  patch?: StylePatch | null;
  /** The preview a key link's holder is on (checked against the prototype's). */
  preview?: string;
};

export async function addComment(app: App, by: Commenter, protoId: string, input: AddInput): Promise<UiComment> {
  const p = await protoFor(app, by, protoId, input.preview);
  if (p.status === "dropped") throw new HttpError(409, "这个原型已经放弃了，不再收批注");
  const words = input.body.trim();
  // A patch says itself: the sentence first, what the person added after it.
  const body = input.patch ? [patchSentence(input.patch), words].filter(Boolean).join("\n\n") : words;
  if (!body && !input.images?.length) throw new HttpError(400, "批注要写点什么");
  const version = input.version && input.version >= 1 && input.version <= p.version ? input.version : p.version;
  const author = "userId" in by
    ? { user: by.userId, key: null, name: by.userId === OWNER ? await userName(app, OWNER) : await userName(app, by.userId) }
    : "keyId" in by ? { user: null, key: by.keyId, name: by.name.trim().slice(0, 40) } : { user: null, key: null, name: by.larkName.trim().slice(0, 40) || "飞书用户" };
  if (!author.name) throw new HttpError(400, "先写上你的名字，大家才知道是谁提的");
  const anchor = input.anchor ? JSON.stringify(cleanAnchor(input.anchor)) : null;
  const id = newId("udc");
  const at = now();
  await run(app.db, `insert into uidesign_comments(id,proto_id,space_id,seq,version,scene,selector,anchor,shot_id,body,images,author_user,author_key,author_name,source,status,batch_run,fixed_in,reply,reply_at,patch,created_at,updated_at)
    select ?,?,?,coalesce(max(seq),0)+1,?,?,?,?,?,?,?,?,?,?,?,'open',null,null,null,null,?,?,? from uidesign_comments where proto_id = ?`,
    id, p.id, p.spaceId, version, input.scene?.trim().slice(0, 80) || null, input.selector?.trim().slice(0, 1000) || null, anchor, input.shotId ?? null,
    body.slice(0, 8000), JSON.stringify((input.images ?? []).slice(0, 10)), author.user, author.key, author.name, input.source, input.patch ? JSON.stringify(input.patch) : null, at, at, p.id);
  const comment = await getComment(app, id);
  if (comment.author.userId !== p.createdBy) queueCommentNotice(app, p.id, comment);
  return comment;
}

function cleanAnchor(a: CommentAnchor): CommentAnchor {
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v) : 0);
  return {
    ...(a.text ? { text: a.text.replace(/\s+/g, " ").trim().slice(0, 120) } : {}),
    ...(a.rect ? { rect: { x: n(a.rect.x), y: n(a.rect.y), w: n(a.rect.w), h: n(a.rect.h) } } : {}),
    ...(a.viewport ? { viewport: { w: n(a.viewport.w), h: n(a.viewport.h) } } : {}),
    ...(a.path ? { path: a.path.slice(0, 500) } : {}),
  };
}

export type CommentPatch = { status?: Exclude<CommentStatus, "doing">; body?: string };

/**
 * A person changes a comment: its status (whoever wrote it, started the prototype, or the owner) or
 * its words (only whoever wrote it). A key link's holder may only rewrite their own.
 */
export async function updateComment(app: App, by: Commenter, id: string, patch: CommentPatch, preview?: string): Promise<UiComment> {
  const c = await getComment(app, id);
  const p = await protoFor(app, by, c.protoId, preview);
  if (patch.body !== undefined) {
    if (!mine(by, c)) throw new HttpError(403, "只能改自己提的批注");
    if (!patch.body.trim()) throw new HttpError(400, "批注要写点什么");
    await run(app.db, "update uidesign_comments set body = ?, updated_at = ? where id = ?", patch.body.trim().slice(0, 8000), now(), id);
  }
  if (patch.status && patch.status !== c.status) {
    if (!mayManage(p, by, c)) throw new HttpError(403, "keyId" in by || "larkName" in by ? "访客只能看和提批注，不能改状态" : "只有提的人、原型的发起人或本人能改批注的状态");
    // Closed or reopened by a person: out of any batch; done by a person counts at the current version.
    await run(app.db, "update uidesign_comments set status = ?, batch_run = null, fixed_in = ?, updated_at = ? where id = ?",
      patch.status, patch.status === "done" ? p.version || null : null, now(), id);
  }
  return getComment(app, id);
}

const runActive = async (app: App, runId: string | null) => {
  if (!runId) return false;
  const s = (await one<{ status: string }>(app.db, "select status from runs where id = ?", runId))?.status;
  return s === "queued" || s === "running";
};

// ---- comment notices ------------------------------------------------------------------------------

const NOTICE_WINDOW_MS = 120_000;
const NOTICE_LINES = 3;
let noticeWindowMs = NOTICE_WINDOW_MS;
export function setCommentNoticeWindowForTests(ms: number | null) {
  noticeWindowMs = ms ?? NOTICE_WINDOW_MS;
}

type NoticeBatch = { count: number; authors: Set<string>; first: number[]; timer?: ReturnType<typeof setTimeout> };
const notices = new WeakMap<App, Map<string, NoticeBatch>>();

function clearCommentNotice(app: App, protoId: string) {
  const batches = notices.get(app);
  const timer = batches?.get(protoId)?.timer;
  if (timer) clearTimeout(timer);
  batches?.delete(protoId);
}

// These excerpts are quoted in Markdown, not interpreted as formatting or Feishu mentions.
const singleLine = (text: string) => text.replace(/\s+/g, " ").trim();
const literal = (text: string) => singleLine(text).replace(/([\\`*_~!\[\]])/g, "\\$1")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/@/g, "＠");
const noticeAuthor = (c: UiComment) => `${literal(c.author.name)}${c.author.keyId ? "（访客）" : ""}`;
const pendingCount = async (app: App, protoId: string) => Number((await one<{ n: number }>(app.db,
  "select count(*) as n from uidesign_comments where proto_id = ? and status = 'open'", protoId))?.n ?? 0);

function queueCommentNotice(app: App, protoId: string, comment: UiComment) {
  let batches = notices.get(app);
  if (!batches) {
    batches = new Map();
    notices.set(app, batches);
    app.events.once("close", () => { for (const id of notices.get(app)?.keys() ?? []) clearCommentNotice(app, id); });
  }
  let batch = batches.get(protoId);
  if (!batch) {
    batch = { count: 0, authors: new Set(), first: [] };
    batches.set(protoId, batch);
  }
  const { userId, keyId, name } = comment.author;
  const authorKey = userId ? `user:${userId}` : keyId ? `guest:${JSON.stringify([keyId, name])}` : `lark:${name}`;
  batch.authors.add(authorKey);
  batch.count++;
  if (batch.first.length < NOTICE_LINES) batch.first.push(comment.seq);
  // Anchor the window to the first comment so a steady stream cannot delay delivery indefinitely.
  if (!batch.timer) scheduleCommentNotice(app, protoId, batch, noticeWindowMs);
}

function scheduleCommentNotice(app: App, protoId: string, batch: NoticeBatch, delay: number) {
  batch.timer = setTimeout(() => {
    void dbAfter(() => flushCommentNotice(app, protoId, batch)).catch((e: Error) => {
      if (notices.get(app)?.get(protoId) === batch) clearCommentNotice(app, protoId);
      console.warn(`[omem] 原型的新批注提醒没发出：${e.message}`);
    });
  }, delay).unref();
}

async function flushCommentNotice(app: App, protoId: string, batch: NoticeBatch) {
  const p = await getProto(app, protoId);
  if (p.status === "dropped") { clearCommentNotice(app, protoId); return; }
  // A version hand-in consumes the batch. Retry only in case the run ends without one.
  if (await runActive(app, p.runId)) { scheduleCommentNotice(app, protoId, batch, noticeWindowMs); return; }
  clearCommentNotice(app, protoId);
  const examples = (await seqMap(batch.first, (seq) => commentBySeq(app, protoId, seq))).filter((c) => c !== null);
  if (!examples.length) return;
  const who = noticeAuthor(examples[0]);
  const authors = batch.authors.size > 1 ? `${who}等 ${batch.authors.size} 人` : who;
  const versions = examples.some((c) => c.scene) ? await protoVersions(app, protoId) : [];
  const lines = examples.map((c) => {
    const scene = c.scene ? versions.find((v) => v.seq === c.version)?.scenes.find((s) => s.name === c.scene) : undefined;
    const where = scene?.title && scene.title !== c.scene ? `${scene.title}（${c.scene}）` : c.scene;
    const text = Array.from(singleLine(c.body));
    const excerpt = text.length > 100 ? text.slice(0, 99).join("") + "…" : text.join("");
    return `- ${noticeAuthor(c)} · 第 ${c.version} 版 · ${where ? `场景 ${literal(where)}` : "未指定场景"}：${excerpt ? `“${literal(excerpt)}”` : "发了图片"}`;
  });
  const remaining = await pendingCount(app, protoId);
  await say(app, p, [
    `原型「${literal(p.title)}」：${authors}提了 ${batch.count} 条批注。`,
    lines.join("\n"),
    `现在有 ${remaining} 条批注待改。${remaining ? "可以在这里说“按批注改”。" : ""}`,
  ].filter(Boolean).join("\n\n"), { uidesignCommentNotice: true });
}

// ---- the batch to the prototyper -------------------------------------------------------------------

/** What the prototyper reads about one comment (the batch, the tool). */
export function commentLine(c: UiComment, opts: { long?: boolean } = {}): string {
  const where = [c.scene ? `场景 ${c.scene}` : "", c.selector ? `元素 \`${truncate(c.selector, 200)}\`` : "", c.anchor?.text ? `元素的文字“${truncate(c.anchor.text, 60)}”` : "", c.anchor?.path ? `页面 ${c.anchor.path}` : ""].filter(Boolean).join("，");
  const label: Record<CommentStatus, string> = { open: "待改", doing: "这一批在改", done: `改好了${c.fixedIn ? `（第 ${c.fixedIn} 版）` : ""}`, dropped: "关掉了" };
  const from = { preview: "预览页", extension: "浏览器扩展", lark: "飞书回复", web: "omem 网页" }[c.source];
  const lines = [
    `- #${c.seq}［${label[c.status]}］${c.author.name}（${from}，第 ${c.version} 版）${where ? `：${where}` : "：没有定位"}`,
    `  ${truncate(c.body, opts.long ? 4000 : 600).replace(/\n/g, "\n  ")}`,
  ];
  for (const img of c.images) lines.push(`  图片：${img.url}${img.title ? `（${img.title}）` : ""}`);
  if (c.patch) for (const l of patchLines(c.patch)) lines.push(`  ${l}`);
  if (c.shotId) lines.push(`  元素截图：产物 ${c.shotId}`);
  if (c.reply) lines.push(`  处理者的回话：${truncate(c.reply, 600)}`);
  return lines.join("\n");
}

/**
 * “按批注改”: the prototype's open comments go to its prototyper as one batch, in the same session
 * (continueProto checks who may and that it is not busy), and are marked `doing`. Comments of a batch
 * whose run ended without a version (failed, stopped) are open again and come along.
 */
export async function handOffComments(app: App, userId: string, protoId: string, note?: string): Promise<{ proto: UiProto; runId: string; comments: UiComment[] }> {
  const p = await getProto(app, protoId);
  if (!await readable(app, userId, p)) throw new HttpError(404, `没有这个原型：${protoId}`);
  for (const c of await protoComments(app, p, { status: "doing" })) if (!await runActive(app, c.batchRun)) await run(app.db, "update uidesign_comments set status = 'open', batch_run = null, updated_at = ? where id = ? and status = 'doing'", now(), c.id);
  const open = await protoComments(app, p, { status: "open" });
  if (!open.length) throw new HttpError(400, `原型「${p.title}」没有待改的批注`);
  const batch = open.slice(0, BATCH_MAX);
  const text = [
    `按批注改：下面 ${batch.length} 条批注是一批${open.length > batch.length ? `（共 ${open.length} 条待改，先交这 ${batch.length} 条）` : ""}，一起改完再交新一版。`,
    note?.trim() ? `发起的人补充：${note.trim()}` : "",
    batch.map((c) => commentLine(c)).join("\n"),
    batch.some((c) => c.patch && !c.patch.writeback) ? PATCH_HINT : "",
    "每条改完用 uidesign_proto_comments(proto, update=[{comment: 编号, status: \"done\", note: 一句怎么改的}]) 标上；拿不准、或者不打算改的，用 status \"ask\" 写一句问题或理由，留给提的人看。都过一遍以后用 uidesign_proto_snapshot 交新一版：标了 done 的记在新版本上，没标的退回待改。",
  ].filter(Boolean).join("\n\n");
  const r = await continueProto(app, userId, p.id, text);
  for (const c of batch) await run(app.db, "update uidesign_comments set status = 'doing', batch_run = ?, updated_at = ? where id = ? and status = 'open'", r.runId, now(), c.id);
  return { proto: r.proto, runId: r.runId, comments: await seqMap(batch, (c) => getComment(app, c.id)) };
}

/** Said with a batch that has style patches: how to write them back (the skill uidesign-prototype says more). */
export const PATCH_HINT = "带“样式补丁”的几条是设计同学在页面上直接调好的值，照着写回源码：找到决定这个元素样式的那条规则或组件属性（有源码位置先看那里；“改这一类”改共用的规则，“只改这一个”只改它自己的），值用补丁里写的 token 对应的变量或类名，不写字面量；补丁里标了“不在档位里”的值照写，并在 note 里说一句。改完用 uidesign_lint 查一遍，再用 uidesign_proto_comments 标 done。找不到落点、或者要改结构（换组件、挪元素）才能做到的，标 status \"cannot\" 并写一句为什么：宿主把它退成普通批注，等提的人再说。";

/** done: fixed, at the next version; ask: a question or reason left for whoever wrote it; cannot: a style patch that cannot be written back (it becomes an ordinary comment). */
export type ProtoCommentUpdate = { comment: number; status: "done" | "ask" | "cannot"; note: string };

/**
 * The prototyper (in a turn of this prototype) settles comments: done with a word on how (recorded at the
 * next version it hands in), or a question or reason left for whoever wrote it (the comment stays as it is).
 */
export async function prototyperUpdate(app: App, runId: string, protoId: string, updates: ProtoCommentUpdate[]): Promise<string[]> {
  const p = await protoOfRun(app, runId);
  if (p.id !== protoId) throw new HttpError(403, `这一轮是原型 ${p.id} 的，不能改别的原型的批注`);
  return seqMap(updates, async (u) => {
    const c = await commentBySeq(app, p.id, u.comment);
    if (!c) return `- #${u.comment}：没有这条批注`;
    if (c.status === "dropped") return `- #${u.comment}：已经关掉了，不用改`;
    const at = now();
    if (u.status === "cannot") {
      if (!c.patch) return `- #${u.comment}：这条不是样式补丁，用 ask 说明为什么不改`;
      // Back to an ordinary comment: open, out of the batch, the patch kept with why it did not go in.
      const patch: StylePatch = { ...c.patch, writeback: { state: "cannot", note: u.note.trim(), runId, at } };
      await run(app.db, "update uidesign_comments set status = 'open', batch_run = null, fixed_in = null, patch = ?, reply = ?, reply_at = ?, updated_at = ? where id = ?", JSON.stringify(patch), u.note.trim(), at, at, c.id);
      return `- #${u.comment}：写不回，已退成普通批注（补丁留着），等${c.author.name}再说`;
    }
    if (u.status === "done") {
      await run(app.db, "update uidesign_comments set status = 'done', fixed_in = null, reply = ?, reply_at = ?, updated_at = ? where id = ?", u.note.trim(), at, at, c.id);
      return `- #${u.comment}：标为改好，交下一版时记在那一版上`;
    }
    await run(app.db, "update uidesign_comments set reply = ?, reply_at = ?, updated_at = ? where id = ?", u.note.trim(), at, at, c.id);
    return `- #${u.comment}：已留话给${c.author.name}`;
  });
}

/**
 * When a version is handed in: comments the prototyper marked done (not yet at a version) are recorded at
 * it; those of this turn's batch it left are open again. The lines for the version's message, including
 * open comments outside the batch that no longer need a separate notice.
 */
export async function settleCommentBatch(app: App, protoId: string, runId: string, seq: number): Promise<string> {
  return withinTx(app.db, async () => {
    // Count before reopening the current batch so those comments are not counted twice in the message.
    const otherOpen = await pendingCount(app, protoId);
    clearCommentNotice(app, protoId);
    const done = (await all<Row>(app.db, "select * from uidesign_comments where proto_id = ? and status = 'done' and fixed_in is null order by seq limit ?", protoId, LIST_MAX)).map(toComment);
    const left = (await all<Row>(app.db, "select * from uidesign_comments where proto_id = ? and status = 'doing' and batch_run = ? order by seq limit ?", protoId, runId, LIST_MAX)).map(toComment);
    const at = now();
    for (const c of done) await run(app.db, "update uidesign_comments set fixed_in = ?, batch_run = null, updated_at = ? where id = ?", seq, at, c.id);
    for (const c of left) await run(app.db, "update uidesign_comments set status = 'open', batch_run = null, updated_at = ? where id = ?", at, c.id);
    // Style patches of this turn the prototyper could not write back (already open again, as ordinary comments).
    const cannot = (await all<Row>(app.db, "select * from uidesign_comments where proto_id = ? and status = 'open' and patch is not null order by seq limit ?", protoId, LIST_MAX))
      .map(toComment).filter((c) => c.patch?.writeback?.runId === runId);
    if (!done.length && !left.length && !cannot.length && !otherOpen) return "";
    const lines = ["**这一批批注**"];
    if (done.length) lines.push(`改了 ${done.length} 条：\n${done.map((c) => `- #${c.seq}（${c.author.name}）${truncate(c.body.split("\n")[0], 60)}${c.reply ? ` → ${truncate(c.reply, 120)}` : ""}`).join("\n")}`);
    if (cannot.length) lines.push(`样式补丁写不回 ${cannot.length} 条，退成普通批注（补丁留着）：\n${cannot.map((c) => `- #${c.seq}（${c.author.name}）${truncate(c.body.split("\n")[0], 60)}：${truncate(c.patch!.writeback!.note, 160)}`).join("\n")}`);
    if (left.length) lines.push(`没改 ${left.length} 条，退回待改：\n${left.map((c) => `- #${c.seq}（${c.author.name}）${truncate(c.body.split("\n")[0], 60)}：${c.reply ? truncate(c.reply, 160) : "处理者没说原因"}`).join("\n")}`);
    if (otherOpen) lines.push(`本轮批次之外还有 ${otherOpen} 条批注待改。可以说“按批注改”。`);
    return lines.join("\n\n");
  });
}

/** `uidesign_proto_comments`: the list the prototyper and the assistant read. */
export async function commentsText(app: App, userId: string, protoId: string, opts: ListOpts = {}): Promise<string> {
  const p = await getProto(app, protoId);
  if (!await readable(app, userId, p)) throw new HttpError(404, `没有这个原型：${protoId}`);
  const list = await protoComments(app, p, opts);
  const head = `原型「${p.title}」（${p.id}）${opts.version ? `第 ${opts.version} 版` : "全部版本"}${opts.status ? `、状态 ${opts.status}` : ""}的批注：${list.length} 条（当前第 ${p.version} 版）。`;
  if (!list.length) return `${head}\n\n批注从预览页右下角的“批注”、浏览器扩展的“提给原型”、在版本消息下回复（飞书）或 omem 网页提。`;
  const counts = COMMENT_STATUSES.map((s) => [s, list.filter((c) => c.status === s).length] as const).filter(([, n]) => n);
  return [head, counts.map(([s, n]) => `${{ open: "待改", doing: "在改", done: "改好了", dropped: "关掉了" }[s]} ${n}`).join("，"), list.map((c) => commentLine(c, { long: true })).join("\n")].join("\n\n");
}

// ---- Feishu: replies under a version's message ---------------------------------------------------

const LARK_KEY = (messageId: string) => `uidesign-lark:${messageId}`;

/**
 * After a version's message was sent (protos.ts say): what it became in Feishu, so a reply under it is
 * known as a comment on that version. Read from the conversation's latest messages (the channel notes
 * `larkMessageId` on the one it sent).
 */
export async function noteVersionMessage(app: App, p: UiProto, seq: number) {
  if (!p.conversationId) return;
  await withinTx(app.db, async () => {
    const rows = await all<{ meta: string }>(app.db, "select meta from messages where conversation_id = ? and role = 'assistant' order by created_at desc limit 5", p.conversationId);
    for (const r of rows) {
      let meta: Record<string, unknown>;
      try {
        meta = JSON.parse(r.meta || "{}");
      } catch {
        continue;
      }
      if (meta.uidesignProto !== p.id || meta.version !== seq || typeof meta.larkMessageId !== "string") continue;
      await run(app.db, "delete from kv where key = ?", LARK_KEY(meta.larkMessageId));
      await run(app.db, "insert into kv(key, value) values(?, ?)", LARK_KEY(meta.larkMessageId), JSON.stringify({ proto: p.id, version: seq }));
      return;
    }
  });
}

/** The prototype version a Feishu message is the message of (a reply's parent or its root). */
export async function versionOfLarkMessage(app: App, ...messageIds: (string | undefined)[]): Promise<{ proto: string; version: number } | null> {
  for (const id of messageIds) {
    if (!id) continue;
    const v = (await one<{ value: string }>(app.db, "select value from kv where key = ?", LARK_KEY(id)))?.value;
    if (v) return JSON.parse(v) as { proto: string; version: number };
  }
  return null;
}

/**
 * A reply in Feishu under a version's message, recorded as a `lark` comment on that version (no place on
 * the page). `userId`: the omem user the sender is, when they are one and may read the space; anyone
 * else in that chat is recorded by name. `images`: the reply's images, kept as artifacts of the prototype's latest run.
 */
export async function larkReplyComment(app: App, input: { messageId: string; parentId?: string; rootId?: string; userId: string | null; senderName: string; text: string; images?: { data: Uint8Array; name: string }[] }): Promise<UiComment | null> {
  const at = await versionOfLarkMessage(app, input.parentId, input.rootId);
  if (!at) return null;
  // Each bot in the chat hears the same reply: kept once.
  const seen = `uidesign-lark-reply:${input.messageId}`;
  if (await one(app.db, "select 1 from kv where key = ?", seen)) return null;
  await run(app.db, "insert into kv(key, value) values(?, ?)", seen, now());
  let p: UiProto;
  try {
    p = await getProto(app, at.proto);
  } catch {
    return null;
  }
  if (p.status === "dropped") return null;
  const by: Commenter = input.userId && await readable(app, input.userId, p) ? { userId: input.userId } : { larkName: input.senderName };
  const images: CommentImage[] = [];
  const holder = p.runId ?? p.holderRunId;
  if (holder && input.images?.length) {
    const { attachBytes } = await import("../../kernel/agent/run/artifacts.ts");
    for (const img of input.images.slice(0, 6)) {
      try {
        const art = await attachBytes(app, holder, img.data, img.name, { source: "check", by: "host", caption: `原型「${p.title}」第 ${at.version} 版的批注图片` });
        images.push({ url: art.url, title: img.name });
      } catch (e) {
        console.warn(`[omem] 批注的图片没存下：${(e as Error).message}`);
      }
    }
  }
  return addComment(app, by, p.id, { body: input.text, version: at.version, images, source: "lark" });
}

/** An image sent with a comment (the extension's element screenshot): kept as an artifact of the prototype's latest run. */
export async function storeCommentImage(app: App, p: UiProto, data: Uint8Array, name: string): Promise<{ id: string; url: string } | null> {
  const holder = p.runId ?? p.holderRunId;
  if (!holder) return null;
  const { attachBytes } = await import("../../kernel/agent/run/artifacts.ts");
  const art = await attachBytes(app, holder, data, name, { source: "check", by: "host", caption: `原型「${p.title}」的批注截图` });
  return { id: art.id, url: art.url };
}

/** For the version switcher: each version's scenes and the addresses they open at under the preview's base. */
export async function versionScenes(app: App, p: UiProto, base: string) {
  let param: string | undefined;
  try {
    param = repoProtoOf(await getSpace(app, p.repoSpaceId))?.sceneParam;
  } catch {
    param = undefined;
  }
  return (await protoVersions(app, p.id)).slice(-20).map((v) => ({
    seq: v.seq,
    note: truncate(v.note.split("\n")[0], 80),
    scenes: v.scenes.map((s) => ({ name: s.name, title: s.title ?? s.name, href: sceneAddress(base, s.path, sceneValue(s), param) })),
  }));
}
