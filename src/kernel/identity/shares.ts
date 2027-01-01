import { seqFind } from "../../core/seq.ts";
import { createHash, randomBytes } from "node:crypto";
import type { App } from "../../core/app.ts";
import { all, one, run, withinTx, dbTurn } from "../../core/db.ts";
import { canonicalSourceId } from "../../context/sources/links/duplicates.ts";
import { HttpError, json, newId, now } from "../../core/util.ts";
import { scopeFor } from "../../core/users.ts";
import { can, canReadRun, requirePerm } from "./permissions.ts";
import { activeAssignment, runSpaceLimit, runUser } from "./run-subjects.ts";
import { readPage } from "../../context/wiki/store.ts";
import { keptHere } from "./visibility.ts";
import { isHiddenPrivate, privatelyHeld, readingForRun, type PrivateKind } from "./visibility/private.ts";

/**
 * Read-only share links for what a message sent outside omem cites (docs/v2/architecture.md,
 * “分享链接”). A Feishu answer cannot point at omem's own sources, memories or pages, so the
 * cited parts are copied into a share when the message is sent and the message links to it:
 * `<webUrl>/#/share/<token>/<item>`. The share holds a snapshot of those items only (source lines
 * with a little context, a memory, a message, a wiki page or section) — reading it never touches
 * the rest of the database, so the unauthenticated route cannot reach anything else. Only the
 * token's SHA-256 is stored. No expiry unless `shares.expiryDays` says so; revoking (or expiring)
 * empties the snapshot.
 */

export type ShareItem = {
  /** Position in the share (the link's anchor). */
  i: number;
  /** The circled number the message shows for it (trailing citations only). */
  mark?: number;
  /** The citation's own words in the message. */
  label: string;
} & (
  | { kind: "source"; title: string; sourceKind: string; path: string; from: number | null; to: number | null; start: number; lines: string[]; total: number; format: "code" | "markdown" | "text" }
  | { kind: "memory"; title: string; text: string; status: string; createdAt: string }
  | { kind: "message"; title: string; text: string; at: string }
  | { kind: "page"; title: string; section: string | null; markdown: string }
  | { kind: "review"; title: string; verdict: string | null; summary: string; branches: { repo: string; branch: string; base: string | null }[]; findings: ReviewShareFinding[]; at: string }
);
/** One finding of a shared review: what it says and what the owner decided, without the run behind it. */
export type ReviewShareFinding = { n: number; severity: string; title: string; detail: string; suggestion: string; file: string | null; line: number | null; /** The copied code at the finding's own place, when it could be read. */ at: number | null; decision: "fix" | "later" | "wontfix"; note: string; resolution: string | null };
export type ShareRef = { ref: string; label: string };

/** At most this much of one source / page goes into a share. */
const MAX_LINES = 400;
const MAX_CHARS = 60_000;
const CONTEXT = 3;

const hash = (token: string) => createHash("sha256").update(token).digest("hex");
export const SHARE_TOKEN = /^[A-Za-z0-9_-]{43}$/;

function webBase(app: App) {
  return app.config.webUrl?.trim().replace(/\/+$/, "") || null;
}

const inScope = (scope: string[] | null, space: string) => scope === null || scope.includes(space);
const intersect = (scope: string[] | null, limit: string[] | null) => limit === null ? scope : limit.filter(s => inScope(scope, s));

/** A delayed delivery cannot re-use a past delegation or fall back to the initiator. */
export async function citationAccess(app: App, runId: string) {
  const row = await one<{ kind: string; input: string; space_id: string | null; user_id: string | null; beneficiary_id: string | null; identity_id: string | null }>(app.db,
    "select kind,input,space_id,user_id,beneficiary_id,identity_id from runs where id=?", runId);
  if (!row) return null;
  const user = row.user_id ?? await runUser(app, runId);
  const live = activeAssignment(runId);
  const userId = live?.beneficiaryId ?? user;
  const reader = live?.identityId ?? user;
  if ((row.beneficiary_id ?? user) !== userId || (row.identity_id ?? user) !== reader) return null;
  let scope = await runSpaceLimit(app, runId);
  if (userId !== user) scope = await scopeFor(app, userId, scope);
  // Guest runs and older rows can carry the only copy of their limit in input.
  const spaces = json<{ spaces?: unknown }>(row.input, {}).spaces;
  if (Array.isArray(spaces)) scope = intersect(scope, spaces.filter((s): s is string => typeof s === "string"));
  else if (row.kind === "guest") return null;
  return { userId, reader, scope, space: row.space_id, grant: live?.grantId };
}

/** 快照和纯文字标签只保留链接文字。路径可能含有未分享的标题，不查目标，也不把它加入分享。 */
export function readableLabels(text: string) {
  if (!/omem:|\.md/i.test(text)) return text;
  return text
    .replace(/\[((?:\\.|[^\[\]\\\n]|\[[^\[\]\n]*\])*)\]\([ \t]*(?:<([^>\n]+)>|((?:[^\s()<>]|\([^\s()]*\))+))(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?[ \t]*\)/g,
      (raw, label: string, angle: string, plain: string) => {
        const href = angle ?? plain;
        return /^omem:/i.test(href) || (!/^(?:[a-z][\w+.-]*:|\/)/i.test(href) && /^[^?#]+\.md(?:[?#]|$)/i.test(href)) ? label : raw;
      })
    .replace(/<omem:\/\/[^<>\s]+>|omem:\/\/[^\s<>()\]，。；]+/gi, "（内部引用）");
}

/** Internal references inside shared text are not followable: keep their words only. */
export function stripRefs(md: string) {
  return readableLabels(md.replace(/!\[([^\]]*)\]\((?!https?:)[^)]*\)/g, (_a, alt: string) => (alt ? `（图片：${alt}）` : "（图片）")))
    .replace(/\[([^\]]*)\]\((?:src|mem|msg|wiki):[^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\(#\/[^)]*\)/g, "$1")
    .replace(/\[\[([^\]|]+?)\|([^\]]+)\]\]/g, "$2")
    .replace(/\[\[([^\]]+)\]\]/g, (_a, t: string) => t.split(/[:/]/).pop() ?? t)
    .replace(/(^|[^\w/])(?:src|mem|msg):[A-Za-z0-9_-]{6,}(?:#L\d+(?:-L?\d+)?)?/g, "$1")
    .replace(/\s*\((?:om|omt)_[\w-]+\)\s*$/gm, "");
}

function clipLines(lines: string[]) {
  const out: string[] = [];
  let size = 0;
  for (const l of lines.slice(0, MAX_LINES)) {
    if (size + l.length > MAX_CHARS) break;
    out.push(l);
    size += l.length + 1;
  }
  return out;
}

async function sourceItem(app: App, scope: string[] | null, id: string, from: number | null, to: number | null) {
  // A merged duplicate's old id resolves to the copy that was kept (sources/duplicates.ts).
  const s = await one<{ title: string; kind: string; uri: string; text: string; space_id: string }>(app.db, "select title, kind, uri, text, space_id from sources where id = ? and deleted_at is null", await canonicalSourceId(app, id));
  if (!s || !inScope(scope, s.space_id)) return null;
  // Seen by fewer people than its space, or by what Feishu allows each: not copied into a link anyone opens.
  if (await keptHere(app, await canonicalSourceId(app, id))) return null;
  const all = s.text ? s.text.split("\n") : [];
  const total = all.length;
  const a = from ? Math.min(Math.max(1, from), Math.max(1, total)) : null;
  const b = a ? Math.min(total, Math.max(a, to ?? a)) : null;
  let start = a ? Math.max(1, a - CONTEXT) : 1;
  // A table cut in the middle loses its header: start from the table's first row.
  if (a && /^\s*\|/.test(all[a - 1] ?? "")) {
    let t = a;
    while (t > 1 && a - t < 40 && /^\s*\|/.test(all[t - 2] ?? "")) t--;
    start = Math.min(start, t);
  }
  const end = b ? Math.min(total, b + CONTEXT) : total;
  const format: "code" | "text" | "markdown" = s.kind === "code" ? "code" : s.kind === "chat" || s.kind === "conversation" ? "text" : "markdown";
  const raw = all.slice(start - 1, end);
  const lines = clipLines(format === "code" ? raw : raw.map(stripRefs));
  return { kind: "source" as const, title: readableLabels(s.title), sourceKind: s.kind, path: /^https?:/.test(s.uri) || s.uri.startsWith("lark:") ? "" : s.uri, from: a, to: b, start, lines, total, format };
}

/** The page a `[[…]]` names: in the space it says, else the run's own, else the first that has it. */
async function findPage(app: App, scope: string[] | null, target: string, runSpace: string | null) {
  const [where, section] = target.split("#");
  const [maybeSpace, maybeSlug] = where.includes(":") ? where.split(":") : [null, where];
  const slug = (maybeSlug ?? "").trim();
  if (!slug) return null;
  const spaces = maybeSpace ? [maybeSpace] : [runSpace, ...((await all<{ id: string }>(app.db, "select id from spaces")).map((r) => r.id))].filter((s): s is string => !!s);
  for (const space of spaces) {
    if (!inScope(scope, space)) continue;
    try {
      const page = await readPage(app, space, slug);
      // 旧空间可能已被合并。快照只取本次运行有权查看的实际目标。
      if (!inScope(scope, page.spaceId)) continue;
      return { page, slug, section };
    } catch {}
  }
  return null;
}

async function pageItem(app: App, scope: string[] | null, target: string, runSpace: string | null) {
  const found = await findPage(app, scope, target, runSpace);
  if (!found || (await privatelyHeld(app, "page", [found.page.id])).size) return null;
  const { page, slug, section } = found;
  let body = page.body;
  if (section) {
    const lines = body.split("\n");
    const at = lines.findIndex((l) => /^#{1,6}\s/.test(l) && l.replace(/^#+\s*/, "").trim() === section.trim());
    if (at >= 0) {
      const level = /^#+/.exec(lines[at])![0].length;
      let end = lines.findIndex((l, i) => i > at && /^#{1,6}\s/.test(l) && /^#+/.exec(l)![0].length <= level);
      if (end < 0) end = lines.length;
      body = lines.slice(at, end).join("\n");
    }
  }
  const title = String((page.meta as { title?: string }).title ?? slug.split("/").pop() ?? slug);
  return { kind: "page" as const, title: readableLabels(title), section: section ? readableLabels(section) : null, markdown: clipLines(stripRefs(body).split("\n")).join("\n").trim() };
}

/**
 * Something cited from a personal space is not copied into a link anyone could open: the citation goes to its own page
 * in omem, which asks for a login and shows it to whoever may read it there (docs/v2/context/capture-privacy.md 2.1).
 * `undefined`: not in a personal space. Null: there, but not this run's to cite (outside its spaces, or 仅私下 in an
 * answer others hear).
 */
async function personalPage(app: App, userId: string, scope: string[] | null, ref: string, runSpace: string | null): Promise<string | null | undefined> {
  const at = async (kind: PrivateKind, id: string, space: string | undefined, path: string) =>
    !space || !await one(app.db, "select 1 from spaces where id = ? and kind = 'personal'", space) ? undefined
      : inScope(scope, space) && !await isHiddenPrivate(app, userId, kind, id) ? path : null;
  let m: RegExpExecArray | null;
  if ((m = /^src:([A-Za-z0-9_-]+)(?:#L(\d+)(?:-L?(\d+))?)?$/.exec(ref))) {
    const id = await canonicalSourceId(app, m[1]);
    const s = await one<{ space_id: string }>(app.db, "select space_id from sources where id = ? and deleted_at is null", id);
    return at("source", id, s?.space_id, `/sources/${id}${m[2] ? `?from=${m[2]}&to=${m[3] ?? m[2]}` : ""}`);
  }
  if ((m = /^mem:([A-Za-z0-9_-]+)$/.exec(ref)))
    return at("memory", m[1], (await one<{ space_id: string }>(app.db, "select space_id from memories where id = ?", m[1]))?.space_id, `/memory?id=${m[1]}`);
  if ((m = /^msg:([A-Za-z0-9_-]+)$/.exec(ref))) {
    const c = await one<{ id: string; space_id: string }>(app.db, "select c.id, c.space_id from messages m join conversations c on c.id = m.conversation_id where m.id = ?", m[1]);
    return at("source", "", c?.space_id, `/ask/${c?.id}`);
  }
  const found = ref.startsWith("wiki:") ? await findPage(app, scope, ref.slice(5), runSpace) : null;
  return found ? await at("page", found.page.id, found.page.spaceId, `/wiki/${found.page.spaceId}/${found.page.slug.split("/").map(encodeURIComponent).join("/")}`) : undefined;
}

type Snapshot = ShareItem extends infer T ? (T extends ShareItem ? Omit<T, "i" | "label" | "mark"> : never) : never;
async function snapshot(app: App, scope: string[] | null, ref: string, runSpace: string | null): Promise<Snapshot | null> {
  let m: RegExpExecArray | null;
  if ((m = /^src:([A-Za-z0-9_-]+)(?:#L(\d+)(?:-L?(\d+))?)?$/.exec(ref))) return sourceItem(app, scope, m[1], m[2] ? Number(m[2]) : null, m[3] ? Number(m[3]) : m[2] ? Number(m[2]) : null);
  if ((m = /^mem:([A-Za-z0-9_-]+)$/.exec(ref))) {
    const r = await one<{ text: string; space_id: string; status: string; kind: string; created_at: string }>(app.db, "select content as text, space_id, status, kind, created_at from memories where id = ?", m[1]);
    if (!r || !inScope(scope, r.space_id) || (await privatelyHeld(app, "memory", [m[1]])).size) return null;
    return { kind: "memory", title: "记忆", text: stripRefs(r.text), status: r.status, createdAt: r.created_at };
  }
  if ((m = /^msg:([A-Za-z0-9_-]+)$/.exec(ref))) {
    const r = await one<{ text: string; role: string; space_id: string; created_at: string }>(app.db, "select m.text, m.role, c.space_id, m.created_at from messages m join conversations c on c.id = m.conversation_id where m.id = ?", m[1]);
    if (!r || !inScope(scope, r.space_id)) return null;
    return { kind: "message", title: r.role === "user" ? "本人说" : "助理说", text: stripRefs(r.text).slice(0, MAX_CHARS), at: r.created_at };
  }
  if ((m = /^wiki:(.+)$/.exec(ref))) return pageItem(app, scope, m[1], runSpace);
  return null;
}

/**
 * Copy what these references point at into a share, ready to be saved; null when there is no web
 * address to link to, or nothing could be shared (missing, or outside what the run could read).
 * What is in a personal space is linked at its own page instead (personalPage).
 * The links are known before saving so the caller can number what it shows; `save` writes it.
 */
export async function prepareShare(app: App, input: { refs: ShareRef[]; runId: string; origin?: string }) {
  const base = webBase(app);
  if (!base || !input.refs.length) return null;
  const access = await citationAccess(app, input.runId);
  if (!access || !await can(app, access.userId, "share.external")) return null;
  const { userId, space: runSpace, scope, grant } = access;
  const items: ShareItem[] = [];
  const index = new Map<string, number>();
  const pages = new Map<string, string>();
  await readingForRun(app, input.runId, async () => {
    for (const r of input.refs) {
      if (index.has(r.ref) || pages.has(r.ref)) continue;
      const own = await personalPage(app, userId, scope, r.ref, runSpace);
      if (own) pages.set(r.ref, `${base}/#${own}`);
      const item = own === undefined ? await snapshot(app, scope, r.ref, runSpace) : null;
      if (!item) continue;
      index.set(r.ref, items.length);
      items.push({ ...item, i: items.length, label: readableLabels(r.label) } as ShareItem);
    }
  });
  if (!items.length && !pages.size) return null;
  const token = randomBytes(32).toString("base64url");
  const url = `${base}/#/share/${token}`;
  return {
    url,
    link: (ref: string) => pages.get(ref) ?? (index.has(ref) ? `${url}/${index.get(ref)}` : null),
    /** Write it, when anything was copied; `marks` are the numbers the message shows for these refs, `title` its first line. */
    async save(marks: Map<string, number> = new Map(), title = "") {
      if (!items.length) return null;
      const current = await citationAccess(app, input.runId);
      if (!current || current.userId !== userId || current.grant !== grant || !await can(app, userId, "share.external") ||
          (current.scope && (!scope || scope.some(s => !inScope(current.scope, s))))) throw new HttpError(403, "这次分享的权限已变更");
      for (const [ref, i] of index) if (marks.has(ref)) items[i].mark = marks.get(ref);
      const id = newId("sh");
      const days = app.config.shares.expiryDays;
      const created = now();
      const expires = days > 0 ? new Date(Date.parse(created) + days * 86400_000).toISOString() : null;
      await run(
        app.db,
        "insert into shares(id, token_hash, user_id, run_id, origin, title, items, created_at, expires_at) values(?,?,?,?,?,?,?,?,?)",
        id, hash(token), userId, input.runId, input.origin ?? "", readableLabels(title).slice(0, 120), JSON.stringify(items), created, expires,
      );
      return id;
    },
  };
}

/** A code location the way reviews write it: `repo/path/file.ts`, `…:12`, `…:12-30` (web/src/lib/markdown.ts). */
const CODE_REF = /^((?:[\w.@~-]+\/)*[\w.@~-]+\.[\w]{1,8})(?::L?(\d+)(?:[-–]L?(\d+))?)?$/;
/** Lines of code around a cited range in a shared review, and at most this many in all. */
const CODE_CONTEXT = 12, CODE_LINES = 240, MAX_EVIDENCE = 120;

/**
 * A review's conclusion for someone outside omem (a colleague who wrote the branch, a reviewer): its
 * verdict, the lead's summary and every finding still standing in the latest round, with the owner's
 * decision. What the findings cite comes along, so the reader can open it: the code lines on the
 * reviewed branch (with some lines around them), and the sources, memories and pages the sharer may
 * read (never a restricted source). A citation in the text becomes `#ev-<n>`, the copied item n; one
 * that cannot be copied keeps its words only. A snapshot like any share: no run, no transcript; revocable.
 */
export async function shareReview(app: App, runId: string, userId: string, limit: string[] | null = null) {
  const base = webBase(app);
  if (!base) throw new HttpError(400, "omem 没有配置对外网址（设置 → 设备 → 网页地址），分享链接打不开");
  async function allowed(id: string) {
    await requirePerm(app, userId, "share.external");
    if (!await canReadRun(app, userId, id)) throw new HttpError(403, "看不了这次运行");
    const access = await citationAccess(app, id);
    if (!access || (access.space && !inScope(limit, access.space))) throw new HttpError(403, "本次任务不能分享这次评审");
    return scopeFor(app, userId, intersect(access.scope, limit));
  }
  const rootScope = await allowed(runId);
  const r = await one<{ id: string; kind: string; title: string; output: string; input: string; finished_at: string | null; created_at: string; space_id: string | null }>(app.db, "select id, kind, title, output, input, finished_at, created_at, space_id from runs where id = ?", runId);
  if (!r || r.kind !== "code") throw new HttpError(404, "没有这次评审");
  const out = json<{ codeChain?: { rounds: string[] }; reviewLead?: { summary?: string }; verdict?: string; reviewStage?: string; pendingReview?: unknown }>(r.output, {});
  // The latest round that has a review: a round still being coded has none yet.
  const rounds = out.codeChain?.rounds ?? [r.id];
  const last = await seqFind([...rounds].reverse(), (id) => one(app.db, "select 1 from reviews where code_run_id = ? limit 1", id));
  if (!last) throw new HttpError(409, "这次评审还没有结论");
  const lastOut = last === r.id ? out : json<typeof out>((await one<{ output: string }>(app.db, "select output from runs where id = ?", last))?.output, {});
  const reviews = await all<{ id: string; verdict: string }>(app.db, "select id, verdict from reviews where code_run_id = ?", last);
  // A failed check carries no verdict. With no conclusion yet, an empty finding list cannot mean approval.
  if (out.pendingReview || lastOut.pendingReview || lastOut.verdict === "awaiting-review" || (lastOut.reviewStage && lastOut.reviewStage !== "done") ||
      !reviews.some(r => r.verdict !== "failed")) throw new HttpError(409, "这次评审还没有结论，请在评审完成后分享");
  const rows = await all<{ id: number; severity: string; title: string; detail: string; suggestion: string; owner_suggestion: string | null; file_path: string | null; line: number | null; state: string; merged_into: number | null; decision: string | null; decision_note: string | null; resolution: string | null }>(app.db,
    `select id, severity, title, detail, suggestion, owner_suggestion, file_path, line, state, merged_into, decision, decision_note, resolution from review_findings where review_id in (${reviews.map(() => "?").join(",")}) and merged_into is null and state in ('open', 'accepted') order by case severity when 'blocker' then 0 when 'major' then 1 when 'minor' then 2 else 3 end, id`, ...reviews.map((x) => x.id));

  // ---- evidence: copied once per place, numbered from 1 (0 is the review itself)
  const scope = last === runId ? rootScope : intersect(rootScope, await allowed(last));
  const { readRunFile } = await import("../agent/run/run-file.ts");
  const files = new Map<string, Promise<{ path: string; lines: string[] } | null>>();
  const fileOf = (path: string) => {
    if (!files.has(path)) files.set(path, dbTurn(() => readRunFile(app, last, { path }, userId)).then(async (f) => {
      if (!inScope(scope, f.space) || (f.sourceId && await keptHere(app, f.sourceId)) || f.size > 2 * 1024 * 1024) return null;
      const bytes = f.bytes();
      return bytes.subarray(0, 8000).includes(0) ? null : { path: `${f.space}/${f.path}`, lines: bytes.toString("utf8").split(/\r?\n/) };
    }).catch(() => null));
    return files.get(path)!;
  };
  const evidence: ShareItem[] = [];
  const index = new Map<string, number>();
  async function cite(ref: string, label: string): Promise<number | null> {
    if (index.has(ref)) return index.get(ref)!;
    if (evidence.length >= MAX_EVIDENCE) return null;
    let item: Snapshot | null = null;
    const m = CODE_REF.exec(ref);
    if (m && !/^(?:src|mem|msg|wiki):/.test(ref)) {
      const f = await fileOf(m[1]);
      if (f) {
        const total = f.lines.length;
        const from = m[2] ? Math.min(Math.max(1, Number(m[2])), Math.max(1, total)) : null;
        const to = from ? Math.min(total, Math.max(from, Number(m[3] ?? m[2]))) : null;
        const start = from ? Math.max(1, from - CODE_CONTEXT) : 1;
        const end = to ? Math.min(total, to + CODE_CONTEXT, start + CODE_LINES - 1) : Math.min(total, CODE_LINES);
        item = { kind: "source", title: f.path.split("/").pop() ?? f.path, sourceKind: "code", path: f.path, from, to, start, lines: clipLines(f.lines.slice(start - 1, end)), total, format: "code" };
      }
    } else item = await snapshot(app, scope, ref, r!.space_id);
    if (!item) return null;
    const i = evidence.length + 1;
    index.set(ref, i);
    evidence.push({ ...item, i, label: readableLabels(label) } as ShareItem);
    return i;
  }
  /** The text with each citation it can copy pointing at the copy, the rest as plain words. */
  async function linked(md: string) {
    const found: { at: number; len: number; label: string; ref: string }[] = [];
    for (const m of md.matchAll(/(?<!!)\[([^\]]*)\]\(([^)\s]+)\)/g)) {
      let href = m[2];
      try { href = decodeURIComponent(href); } catch {}
      if (/^(?:https?:|mailto:|#)/i.test(href)) continue;
      found.push({ at: m.index!, len: m[0].length, label: m[1], ref: href });
    }
    let text = "", pos = 0;
    for (const f of found) {
      const n = await cite(f.ref, f.label || f.ref);
      text += md.slice(pos, f.at) + (n ? `[${f.label || f.ref}](#ev-${n})` : f.label);
      pos = f.at + f.len;
    }
    return stripRefs(text + md.slice(pos));
  }

  const decisionOf = (f: (typeof rows)[number]) => (f.decision ?? (f.state === "accepted" || ["blocker", "major"].includes(f.severity) ? "fix" : "later")) as ReviewShareFinding["decision"];
  const findings: ReviewShareFinding[] = [];
  for (const [k, f] of rows.entries()) {
    const at = f.file_path ? await cite(`${f.file_path}${f.line ? `:${f.line}` : ""}`, `${f.file_path}${f.line ? `:${f.line}` : ""}`) : null;
    findings.push({ n: k + 1, severity: f.severity, title: stripRefs(f.title), detail: (await linked(f.detail)).slice(0, 8000), suggestion: (await linked(f.owner_suggestion?.trim() || f.suggestion)).slice(0, 4000), file: f.file_path, line: f.line, at, decision: decisionOf(f), note: stripRefs(f.decision_note ?? ""), resolution: f.resolution });
  }
  const input = json<{ branches?: Record<string, string | { branch: string; base?: string }>; base?: string }>(r.input, {});
  const branches = Object.entries(input.branches ?? {}).map(([repo, b]) => typeof b === "string" ? { repo, branch: b, base: input.base ?? null } : { repo, branch: b.branch, base: b.base ?? input.base ?? null });
  const summary = await linked(lastOut.reviewLead?.summary ?? "");
  const current = last === runId ? await allowed(runId) : intersect(await allowed(runId), await allowed(last));
  if (current && (!scope || scope.some(s => !current.includes(s)))) throw new HttpError(403, "这次分享的权限已变更");
  const title = readableLabels(r.title);
  const item: ShareItem = { i: 0, label: title, kind: "review", title, verdict: findings.some((f) => f.decision === "fix") ? "changes-requested" : "approved", summary, branches, findings, at: r.finished_at ?? r.created_at };
  const token = randomBytes(32).toString("base64url");
  const id = newId("sh");
  const days = app.config.shares.expiryDays;
  const created = now();
  const expires = days > 0 ? new Date(Date.parse(created) + days * 86400_000).toISOString() : null;
  await run(app.db, "insert into shares(id, token_hash, user_id, run_id, origin, title, items, created_at, expires_at) values(?,?,?,?,?,?,?,?,?)",
    id, hash(token), userId, r.id, "review", `评审：${title}`.slice(0, 120), JSON.stringify([item, ...evidence]), created, expires);
  const url = `${base}/#/share/${token}`;
  // Each finding opens at its own place on the page (`…/f<n>`, web Share.vue).
  return { id, url, findings: findings.length, links: new Map(rows.map((f, k) => [f.id, `${url}/f${k + 1}`])), evidence: evidence.length, expiresAt: expires };
}

/**
 * What the share page shows; null when the token is unknown, revoked or expired.
 * @apart It counts a view, or empties what has expired: nothing is decided by the count.
 */
export async function readShare(app: App, token: string) {
  if (!SHARE_TOKEN.test(token)) return null;
  const r = await one<{ id: string; title: string; items: string; created_at: string; expires_at: string | null; revoked_at: string | null }>(app.db, "select id, title, items, created_at, expires_at, revoked_at from shares where token_hash = ?", hash(token));
  if (!r || r.revoked_at) return null;
  if (r.expires_at && Date.parse(r.expires_at) <= Date.now()) {
    await run(app.db, "update shares set items = '[]' where id = ?", r.id);
    return null;
  }
  await run(app.db, "update shares set views = views + 1, viewed_at = ? where id = ?", now(), r.id);
  return { title: r.title, createdAt: r.created_at, expiresAt: r.expires_at, items: json<ShareItem[]>(r.items, []) };
}

export type ShareSummary = { id: string; runId: string | null; messageId: string | null; origin: string; title: string; labels: string[]; createdAt: string; expiresAt: string | null; revokedAt: string | null; expired: boolean; views: number; viewedAt: string | null };
type Row = { id: string; run_id: string | null; message_id: string | null; origin: string; title: string; created_at: string; expires_at: string | null; revoked_at: string | null; views: number; viewed_at: string | null; labels: string | null };

const PAGE_SIZE = 200;

/** The last share ID stays valid after revocation. Resolve its time in this account only. */
export async function listShares(app: App, userId: string, limit = PAGE_SIZE, cursor?: string): Promise<ShareSummary[]> {
  const edge = cursor === undefined ? undefined : await one<{ created_at: string }>(app.db, "select created_at from shares where user_id = ? and id = ?", userId, cursor);
  if (cursor !== undefined && !edge) throw new HttpError(400, "分享列表的翻页位置无效，请刷新后重试");
  const at = edge?.created_at ?? "9999";
  // Bound the scan on shares_user even for later pages. Only the labels leave the database, never the snapshot or token hash.
  return (await all<Row>(app.db, `select id, run_id, message_id, origin, title, created_at, expires_at, revoked_at, views, viewed_at,
    (select json_group_array(json_extract(j.value, '$.label')) from json_each(shares.items) j) labels
    from shares where user_id = ? and created_at <= ? and (created_at < ? or id < ?)
    order by created_at desc, id desc limit ?`, userId, at, at, cursor ?? "", limit)).map((r) => ({
    id: r.id,
    runId: r.run_id,
    messageId: r.message_id,
    origin: r.origin,
    title: r.title,
    labels: json<string[]>(r.labels ?? "[]", []).filter(Boolean),
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    revokedAt: r.revoked_at,
    expired: !!r.expires_at && Date.parse(r.expires_at) <= Date.now(),
    views: r.views,
    viewedAt: r.viewed_at,
  }));
}

export async function sharePage(app: App, userId: string, cursor?: string) {
  const shares = await listShares(app, userId, PAGE_SIZE + 1, cursor);
  const hasMore = shares.length > PAGE_SIZE;
  if (hasMore) shares.pop();
  return { shares, hasMore, nextCursor: hasMore ? shares[PAGE_SIZE - 1].id : null };
}

/** Revoke: the link stops working and its copied content is dropped. */
export async function revokeShare(app: App, id: string, userId: string) {
  await withinTx(app.db, async () => {
    const r = await one<{ id: string }>(app.db, "select id from shares where id = ? and user_id = ?", id, userId);
    if (!r) throw new HttpError(404, "分享不存在");
    await run(app.db, "update shares set revoked_at = coalesce(revoked_at, ?), items = '[]' where id = ?", now(), id);
  });
}

/** The Feishu message a run's answer went out as, once it is known. */
export async function attachShareMessage(app: App, runId: string, messageId: string) {
  await run(app.db, "update shares set message_id = ? where run_id = ? and message_id is null", messageId, runId);
}
