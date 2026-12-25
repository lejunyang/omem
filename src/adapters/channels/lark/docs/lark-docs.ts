import { seqFilter } from "../../../../core/seq.ts";
import { existsSync } from "node:fs";
import type { App } from "../../../../core/app.ts";
import { all, one, run, withinTx, dbTurn, dbAfter } from "../../../../core/db.ts";
import { notifyHost } from "../../../../kernel/asks/notify.ts";
import { json } from "../../../../core/util.ts";
import { accessibleSpaces, OWNER } from "../../../../core/users.ts";
import { hasStoredFile } from "../../../../kernel/db/stored-files.ts";
import { larkCli } from "../lark-cli.ts";
import { clearWikiLocationCache } from "./lark-wiki.ts";
import { type LarkDocMeta, normalizeDocUrl } from "./content.ts";
import {
  MISSING_PREFIX, UNATTRIBUTED_MISSING_KEY, refreshLarkWikiLocation, importLarkDocument, type Missing, isPermanent, missingList, saveMissing, missingQueues,
  missingDocs, tellUnreadable, canReadAs, readAs, withLarkDocReader, relinkParent,
} from "./import.ts";
import { docRules } from "./lark-doc-filter.ts";
import { LeftOut } from "../../../../kernel/identity/capture/rules.ts";
import { larkConfig } from "../module/config.ts";

export { type LarkDocMeta, normalizeDocUrl, readLarkDocument, csvRows, csvToTable, sheetCsv, boldAsHtml } from "./content.ts";
export {
  type LarkDocResult, refreshLarkWikiLocation, importLarkDocument, isPermanent, missingDocs, ignoreMissingDocs, unreadableReason,
  withLarkDocReader, relinkParent,
} from "./import.ts";
export { type MediaCost, newMediaCost, noteMediaCost, mediaDownloadState } from "./media.ts";
export { findLarkDoc } from "./links.ts";

/**
 * Feishu/Lark docs as originals, read through lark-cli with the reader's identity.
 *
 * `docs +fetch --doc-format markdown` returns Markdown with leftover DocxXML for
 * blocks Markdown has no form for. Everything that would need a Feishu login to
 * view is made local:
 * - images (`![](https://…/file/<token>)`, `<img src="<token>">`), whiteboards
 *   (thumbnail) and videos/attachments up to `lark.capture.docMediaMaxMB` are downloaded into
 *   files/ and referenced as `omem-file:<name>`; downloads are cached per token in
 *   the source's meta, so a re-read only fetches new media;
 * - embedded sheets become Markdown tables; bitables stay links;
 * - synced blocks are read from their source document;
 * - linked docs (`<cite>` and plain links) are imported into the same space (a knowledge-base
 *   document into the space its knowledge base is filed under, sources/kb-home.ts) and the
 *   link becomes `src:<id>`, `lark.capture.docLinkDepth` levels deep (at most
 *   `docMaxLinked` per doc); beyond that, links point at local copies when those exist.
 *   Unreadable docs stay Feishu links. The owner hears about their own failures once.
 *   Each reader's failures are retried with their own connection; only the
 *   link in the parent is rewritten, so the parent is not understood again.
 */

/**
 * Try the linked docs that could not be read before (every `docRetryHours`, at most `docRetryMax`
 * times; then they are given up quietly). A doc that can be read now is imported (and returned for
 * understanding); in each parent only the Feishu link is replaced by the local one, without marking
 * the parent for understanding again.
 */
export async function retryMissingDocs(app: App, opts: { force?: boolean } = {}) {
  const { docRetryHours, docRetryMax, docLinkDepth } = larkConfig(app).capture;
  const imported: { spaceId: string; id: string }[] = [];
  let tried = 0;
  const due = (m: Missing) => m.gaveUp !== "owner" && (opts.force
    || (!m.gaveUp && !isPermanent(m.error) && m.tries < docRetryMax && Date.now() - (m.lastTry ?? 0) >= docRetryHours * 3600_000));
  for (const q of await missingQueues(app)) {
    if (q.key === UNATTRIBUTED_MISSING_KEY) continue;
    const reader = q.key.slice(MISSING_PREFIX.length);
    for (const m of json<Missing[]>(q.value, [])) {
      if (!due(m) || !await canReadAs(app, reader, m.spaceId)) continue;
      const matches = (d: Missing) => d.spaceId === m.spaceId && d.url === m.url;
      // Claim before calling Feishu. Reload before saving to keep links added by concurrent imports.
      const claimedAt = await withinTx(app.db, async () => {
        const list = await missingList(app, q.key);
        const current = list.find(matches);
        if (!current || current.lastTry !== m.lastTry || !due(current)) return null;
        current.lastTry = Math.max(Date.now(), (current.lastTry ?? 0) + 1);
        await saveMissing(app, q.key, list);
        return current.lastTry;
      });
      if (claimedAt === null) continue;
      tried++;
      let error: string | undefined;
      try {
        const r = await readAs(app, reader, async () => {
          const { skip, scope, judge } = await docRules(app, reader), left = await skip(m.url);
          if (left) throw new LeftOut(left);
          return importLarkDocument(app, m.spaceId, m.url, { depth: Math.max(0, docLinkDepth - 1), force: true, unreadable: [], skip, scope, judge });
        });
        const current = (await missingList(app, q.key)).find(matches);
        const row = await one<{ title: string }>(app.db, "select title from sources where id = ?", r.id);
        if (current?.gaveUp !== "owner") {
          for (const parent of current?.parents ?? []) {
            const p = await one<{ space_id: string }>(app.db, "select space_id from sources where id = ?", parent);
            if (p && (await accessibleSpaces(app, reader))?.includes(p.space_id) !== false) await relinkParent(app, parent, m.url, r.id, row?.title ?? m.title);
          }
        }
        imported.push({ spaceId: m.spaceId, id: r.id });
      } catch (e) {
        // Left out by its reader since: no longer waited for.
        if (!(e instanceof LeftOut)) error = (e as Error).message.slice(0, 200);
      }
      await withinTx(app.db, async () => {
        const list = await missingList(app, q.key);
        const index = list.findIndex(matches);
        const current = list[index];
        if (!current || current.lastTry !== claimedAt || current.gaveUp === "owner") return;
        if (error === undefined) list.splice(index, 1);
        else {
          current.error = error;
          current.tries++;
          current.gaveUp = isPermanent(error) ? "gone" : current.tries >= docRetryMax ? "tries" : undefined;
        }
        await saveMissing(app, q.key, list);
      });
    }
  }
  return { tried, imported };
}

// ---- reading all docs again -------------------------------------------------------------

/** Docs captured before omem followed links were all given to it directly. */
const LINKS_FOLLOWED_SINCE = "2026-10-18T12:00:00Z";

/**
 * How many levels a doc follows when read again: what it was imported with. Docs from before that was
 * recorded: given directly if captured before links were followed at all, else reached as a link (0).
 */
async function storedDepth(app: App, id: string) {
  const r = await one<{ meta: string; captured_at: string }>(app.db, "select meta, captured_at from sources where id = ?", id);
  const d = json<Partial<LarkDocMeta>>(r?.meta, {}).depth;
  if (typeof d === "number") return d;
  return r && r.captured_at < LINKS_FOLLOWED_SINCE ? larkConfig(app).capture.docLinkDepth : 0;
}

const REFRESH_KEY = "lark_docs_refresh";

/** A refresh in progress, kept in the database so a restart picks it up where it stopped. */
type RefreshState = {
  metadataOnly?: boolean;
  startedAt: string;
  space?: string;
  total: number;
  /** Source ids still to read, in order. */
  todo: string[];
  done: number;
  failed: number;
  skipped: number;
  /** Space → ids that need understanding. */
  changed: Record<string, string[]>;
  errors: string[];
  unreadable: Missing[];
};

async function refreshState(app: App): Promise<RefreshState | null> {
  return json((await one<{ value: string }>(app.db, "select value from kv where key = ?", REFRESH_KEY))?.value, null);
}
async function saveRefresh(app: App, s: RefreshState | null) {
  if (!s) await run(app.db, "delete from kv where key = ?", REFRESH_KEY);
  else await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", REFRESH_KEY, JSON.stringify(s));
}

/**
 * Docs whose place in a knowledge base was never read, or was read before the tree kept nodes
 * (`wiki_nodes.checked_at` null: only what the old meta had, without the ancestors).
 */
export const UNCHECKED_SQL = `(json_extract(meta, '$.wikiMetadataCheckedAt') is null or (coalesce(json_extract(meta, '$.wikiNodeToken'), '') != ''
  and not exists (select 1 from wiki_nodes n where n.token = json_extract(sources.meta, '$.wikiNodeToken') and n.checked_at is not null)))`;

export async function startRefresh(app: App, opts: { space?: string; limit?: number; metadataOnly?: boolean; ids?: string[]; unchecked?: boolean } = {}): Promise<RefreshState> {
  return withinTx(app.db, async () => {
    const rows = await all<{ id: string }>(
      app.db,
      `select id from sources where kind = 'doc' and deleted_at is null and json_extract(meta, '$.via') = 'lark-cli'
       ${opts.space ? "and space_id = ?" : ""} ${opts.ids?.length ? `and id in (${opts.ids.map(() => "?").join(",")})` : ""} ${opts.unchecked ? `and ${UNCHECKED_SQL}` : ""} order by updated_at desc limit ?`,
      ...(opts.space ? [opts.space] : []),
      ...(opts.ids?.length ? opts.ids : []),
      opts.limit ?? 100_000,
    );
    if (opts.metadataOnly) clearWikiLocationCache(app);
    const s: RefreshState = { metadataOnly: opts.metadataOnly, startedAt: new Date().toISOString(), space: opts.space, total: rows.length, todo: rows.map((r) => r.id), done: 0, failed: 0, skipped: 0, changed: {}, errors: [], unreadable: [] };
    await saveRefresh(app, s);
    return s;
  });
}

/**
 * Read the docs of a refresh one by one (old copies have Feishu image links; this makes them local).
 * Progress is saved after every doc. A doc already read during this refresh — imported as a link of an
 * earlier one — is skipped. What needs understanding: docs whose content changed in Feishu and newly
 * linked docs, not docs that only changed because their media became local.
 */
export async function continueRefresh(app: App, opts: { log?: (s: string) => void; stop?: () => boolean } = {}) {
  const s = await refreshState(app);
  if (!s) return null;
  while (s.todo.length) {
    if (opts.stop?.()) return s;
    const id = s.todo[0];
    const row = await one<{ space_id: string; uri: string; meta: string; deleted_at: string | null }>(app.db, "select space_id, uri, meta, deleted_at from sources where id = ?", id);
    const meta = json<Partial<LarkDocMeta>>(row?.meta, {});
    const reader = meta.capturedBy ?? OWNER;
    if (!row || row.deleted_at || !await canReadAs(app, reader, row.space_id)
      || ((s.metadataOnly ? meta.wikiMetadataCheckedAt : meta.fetchedAt) ?? "") >= s.startedAt) s.skipped++;
    else {
      try {
        if (s.metadataOnly) await readAs(app, reader, () => refreshLarkWikiLocation(app, id));
        else {
          const r = await readAs(app, reader, async () => importLarkDocument(app, row.space_id, meta.url ?? row.uri,
            { force: true, unreadable: s.unreadable, depth: await storedDepth(app, id) }));
          const after = json<Partial<LarkDocMeta>>((await one<{ meta: string }>(app.db, "select meta from sources where id = ?", r.id))?.meta, {}).revision;
          const ids = new Set(s.changed[row.space_id] ?? []);
          if (r.status !== "unchanged" && meta.revision && meta.revision !== after) ids.add(r.id);
          for (const x of r.related) ids.add(x);
          s.changed[row.space_id] = [...ids];
        }
        s.done++;
      } catch (e) {
        s.failed++;
        if (s.errors.length < 50) s.errors.push(`${row.uri}：${(e as Error).message}`);
        opts.log?.(`读取失败 ${row.uri}：${(e as Error).message}`);
      }
    }
    s.todo.shift();
    await saveRefresh(app, s);
    opts.log?.(`${s.total - s.todo.length}/${s.total}`);
  }
  await saveRefresh(app, null);
  return s;
}

/** Synchronous form for the CLI: start and read everything. */
export async function refreshLarkDocs(app: App, opts: { space?: string; limit?: number; log?: (s: string) => void } = {}) {
  await startRefresh(app, opts);
  const s = (await continueRefresh(app, { log: opts.log }))!;
  if (s.unreadable.length) await tellUnreadable(app, "重新读取飞书文档", null, s.unreadable);
  return { total: s.total, done: s.done, failed: s.failed, skipped: s.skipped, changed: Object.entries(s.changed).filter(([, ids]) => ids.length).map(([spaceId, ids]) => ({ spaceId, ids })) };
}

let refreshing: Promise<unknown> | null = null;
let stopRequested = false;

/**
 * Run (or resume) a refresh without waiting; the owner gets one notification when it is done,
 * including the linked docs that could not be read. `stop` cancels it after the current doc.
 */
export async function refreshInBackground(app: App, opts: { space?: string; limit?: number; stop?: boolean; resume?: boolean; metadataOnly?: boolean; ids?: string[]; unchecked?: boolean } = {}) {
  if (opts.stop) {
    stopRequested = !!refreshing;
    if (!refreshing) await saveRefresh(app, null);
    return { stopping: stopRequested };
  }
  if (refreshing) return { started: false, reason: "上一次刷新还没结束", progress: await refreshProgress(app) };
  if (!opts.resume || !await refreshState(app)) await startRefresh(app, opts);
  stopRequested = false;
  refreshing = dbTurn(() => continueRefresh(app, { stop: () => stopRequested }))
    .then(async (s) => dbAfter(async () => {
      if (!s) return;
      if (stopRequested) return saveRefresh(app, null);
      const { scheduleIngest } = await import("../../../../kernel/agent/jobs.ts");
      const changed = Object.entries(s.changed).filter(([, ids]) => ids.length);
      for (const [spaceId, ids] of changed) await scheduleIngest(app, spaceId, ids, "飞书文档有新内容或新链接的文档");
      lastResult = { ...s, todo: [], finishedAt: new Date().toISOString() };
      const n = changed.reduce((k, [, ids]) => k + ids.length, 0);
      await notifyHost(app, { title: `${s.metadataOnly ? "飞书目录更新" : "飞书文档重新读取"}完成：${s.done}/${s.total}`, body: s.metadataOnly ? `已更新 ${s.done} 篇目录，${s.failed} 篇未能完整读取。正文和附件保持不变，可重新预览归档。` : `${s.failed ? `${s.failed} 篇读取失败。` : ""}${s.skipped ? `${s.skipped} 篇在本次已作为链接读过，跳过。` : ""}有新内容或新导入的 ${n} 篇已交给整理。`, urgency: "later" });
      if (s.unreadable.length) await tellUnreadable(app, "重新读取飞书文档", null, s.unreadable);
    }))
    .catch((e) => console.warn("[omem] 刷新飞书文档失败：", (e as Error).message))
    .finally(() => (refreshing = null));
  return { started: true, progress: await refreshProgress(app) };
}

let lastResult: (RefreshState & { finishedAt: string }) | null = null;

export async function refreshProgress(app: App) {
  const s = await refreshState(app);
  if (s) return { metadataOnly: s.metadataOnly, space: s.space, running: !!refreshing, startedAt: s.startedAt, at: `${s.total - s.todo.length}/${s.total}`, done: s.done, failed: s.failed, skipped: s.skipped, errors: s.errors.slice(-10) };
  return lastResult ? { metadataOnly: lastResult.metadataOnly, space: lastResult.space, running: false, startedAt: lastResult.startedAt, finishedAt: lastResult.finishedAt, at: `${lastResult.total}/${lastResult.total}`, done: lastResult.done, failed: lastResult.failed, skipped: lastResult.skipped, errors: lastResult.errors.slice(-10) } : null;
}

/** At startup: a refresh interrupted by a restart carries on. */
export async function resumeRefresh(app: App) {
  const s = await refreshState(app);
  if (!s) return false;
  console.log(`[omem] 继续重新读取飞书文档：${s.total - s.todo.length}/${s.total}`);
  await refreshInBackground(app, { resume: true });
  return true;
}

// ---- checking for updates -----------------------------------------------------------------
const DAY = 86400_000;

/**
 * Feishu's own last-edit time (and who made it, an open_id in the acting app), 200 docs per call.
 * Keyed by token.
 */
export async function docMetas(tokens: { token: string; type: string }[]) {
  const out = new Map<string, { modifiedMs: number; modifier?: string }>();
  for (let i = 0; i < tokens.length; i += 200) {
    const batch = tokens.slice(i, i + 200);
    const v = await larkCli(["drive", "metas", "batch_query", "--data", JSON.stringify({ request_docs: batch.map((t) => ({ doc_token: t.token, doc_type: t.type === "docs" ? "doc" : t.type })) }), "--as", "user"], 60_000);
    for (const m of (v.data?.metas ?? []) as { doc_token?: string; latest_modify_time?: string; latest_modify_user?: string; request_doc_info?: { doc_token?: string } }[]) {
      const t = Number(m.latest_modify_time) * 1000;
      if (!t) continue;
      for (const k of [m.doc_token, m.request_doc_info?.doc_token]) if (k) out.set(k, { modifiedMs: t, ...(m.latest_modify_user ? { modifier: m.latest_modify_user } : {}) });
    }
  }
  return out;
}
async function lastEdits(tokens: { token: string; type: string }[]) {
  return new Map([...(await docMetas(tokens))].map(([k, v]) => [k, v.modifiedMs]));
}

/**
 * When a doc is due for a check: at each of `docRecheckDays` after its last change (7 days, a month, …),
 * once. A doc not changed for longer than the last step is no longer checked. Docs never checked are due.
 */
export function docDue(meta: Partial<LarkDocMeta>, now: number, steps: number[]) {
  const last = Date.parse(meta.modifiedAt ?? meta.changedAt ?? meta.fetchedAt ?? "");
  if (!meta.checkedAt || !last) return true;
  const checked = Date.parse(meta.checkedAt);
  return steps.some((d) => last + d * DAY <= now && checked < last + d * DAY);
}

/**
 * Check docs for updates: ask Feishu for the last-edit time of the docs that are due, and read again only
 * those edited since they were read. Returns what changed, for understanding.
 */
export async function checkLarkDocs(app: App, opts: { force?: boolean; log?: (s: string) => void; progress?: (p: { checked: number; edited: number; read: number }) => void } = {}) {
  const steps = [...larkConfig(app).capture.docRecheckDays].sort((a, b) => a - b);
  const now = Date.now();
  const rows = await all<{ id: string; space_id: string; uri: string; meta: string; updated_at: string }>(
    app.db,
    "select id, space_id, uri, meta, updated_at from sources where kind = 'doc' and deleted_at is null and json_extract(meta, '$.via') = 'lark-cli'",
  );
  // Documents whose changes arrive as events (lark-doc-events.ts) are read when they change, once
  // events have been seen to arrive at all (the app may not subscribe to them yet).
  const { subscribedSourceIds, docEventsArrive } = await import("./lark-doc-events.ts");
  const byEvent = await docEventsArrive(app) ? await subscribedSourceIds(app) : new Set<string>();
  const due = (await seqFilter(rows
    .map((r) => ({ ...r, m: json<Partial<LarkDocMeta>>(r.meta, {}) }))
    .filter((r) => !r.m.ruleCapture)
    .map((r) => ({ ...r, reader: r.m.capturedBy ?? OWNER }))
    .filter((r) => opts.force || (!byEvent.has(r.id) && docDue(r.m, now, steps))), (r) => canReadAs(app, r.reader, r.space_id)))
    .map((r) => ({ ...r, ...normalizeDocUrl(r.m.url ?? r.uri) }));
  if (!due.length) return { checked: 0, edited: 0, changed: [] as { spaceId: string; ids: string[] }[] };
  const groups = new Map<string, typeof due>();
  for (const d of due) {
    const group = groups.get(d.reader) ?? [];
    group.push(d);
    groups.set(d.reader, group);
  }
  const edits = new Map<string, Map<string, number>>();
  for (const [reader, docs] of groups) {
    try {
      edits.set(reader, await readAs(app, reader, () => lastEdits(docs)));
    } catch (e) {
      if (reader === OWNER) throw e;
      opts.log?.(`成员的飞书文档检查失败：${(e as Error).message}`);
    }
  }
  const stampOf = (d: (typeof due)[number]) => {
    const at = edits.get(d.reader)?.get(d.token);
    return { checkedAt: new Date().toISOString(), ...(at ? { modifiedAt: new Date(at).toISOString() } : {}) };
  };
  const stamp = async (d: (typeof due)[number]) => {
    await withinTx(app.db, async () => {
      const cur = json<Partial<LarkDocMeta>>((await one<{ meta: string }>(app.db, "select meta from sources where id = ?", d.id))?.meta, {});
      await run(app.db, "update sources set meta = ? where id = ?", JSON.stringify({ ...cur, ...stampOf(d) }), d.id);
    });
  };
  // Not edited since it was read: just note the check. Edited ones are read again below, one by one.
  const edited = await seqFilter(due, async (d) => {
    const checked = edits.get(d.reader);
    if (!checked) return false;
    const at = checked.get(d.token);
    if (at && at > Date.parse(d.m.modifiedAt ?? d.m.fetchedAt ?? d.updated_at)) return true;
    await stamp(d);
    return false;
  });
  opts.progress?.({ checked: due.length, edited: edited.length, read: 0 });
  const changed = new Map<string, Set<string>>();
  let read = 0;
  for (const d of edited) {
    try {
      const r = await withLarkDocReader(app, d.space_id, d.m, async () => importLarkDocument(app, d.space_id, d.url, { depth: await storedDepth(app, d.id) }));
      if (!r) continue;
      const ids = changed.get(d.space_id) ?? new Set();
      if (r.status !== "unchanged") ids.add(r.id);
      for (const x of r.related) ids.add(x);
      changed.set(d.space_id, ids);
      await stamp(d);
      opts.log?.(`有更新：${d.uri}`);
    } catch (e) {
      // Left unstamped: tried again next time.
      opts.log?.(`读取失败 ${d.uri}：${(e as Error).message}`);
    }
    opts.progress?.({ checked: due.length, edited: edited.length, read: ++read });
  }
  return { checked: due.length, edited: edited.length, changed: [...changed].filter(([, ids]) => ids.size).map(([spaceId, ids]) => ({ spaceId, ids: [...ids] })) };
}

let checking: Promise<unknown> | null = null;
let checkProgress: { startedAt: string; finishedAt?: string; checked?: number; edited?: number; read?: number; error?: string } | null = null;

/** `checkLarkDocs` without waiting; what changed goes to understanding. */
export function checkInBackground(app: App, opts: { force?: boolean } = {}) {
  if (checking) return { started: false, reason: "上一次检查还没结束", progress: checkProgress };
  const p: NonNullable<typeof checkProgress> = { startedAt: new Date().toISOString() };
  checkProgress = p;
  checking = dbTurn(() => checkLarkDocs(app, { ...opts, progress: (x) => Object.assign(p, x) }))
    .then(async (r) => dbAfter(async () => {
      if (!r.changed.length) return;
      const { scheduleIngest } = await import("../../../../kernel/agent/jobs.ts");
      for (const c of r.changed) await scheduleIngest(app, c.spaceId, c.ids, "飞书文档有更新");
    }))
    .catch((e) => {
      p.error = (e as Error).message;
      console.warn("[omem] 检查飞书文档更新失败：", p.error);
    })
    .finally(() => {
      p.finishedAt = new Date().toISOString();
      checking = null;
    });
  return { started: true };
}

/** Where Feishu docs stand: refresh progress, docs still pointing at Feishu media, local media, unreadable links, checks. */
export async function larkDocsStatus(app: App) {
  const docs = await all<{ text: string; meta: string }>(app.db, "select text, meta from sources where kind = 'doc' and deleted_at is null and json_extract(meta, '$.via') = 'lark-cli'");
  const remote = /\]\(https?:\/\/[\w.-]+\/file\/|<img\s(?![^>]*omem-file:)|<(?:whiteboard|source|sheet)\b/;
  const media = new Set<string>();
  let failedMedia = 0;
  const metas = docs.map((d) => json<Partial<LarkDocMeta>>(d.meta, {}));
  for (const m of metas) for (const f of Object.values(m.media ?? {})) f ? media.add(f) : failedMedia++;
  const steps = larkConfig(app).capture.docRecheckDays;
  const missing = await missingDocs(app, { all: true });
  return {
    docs: docs.length,
    withoutLocalMedia: docs.filter((d) => remote.test(d.text)).length,
    neverLocalized: metas.filter((m) => !m.media).length,
    mediaFiles: media.size,
    missingMediaFiles: (await seqFilter([...media], async (f) => !await hasStoredFile(app, f))).length,
    failedMedia,
    unreadableLinks: {
      retrying: missing.filter((m) => !m.gaveUp).length,
      gaveUpAfterTries: missing.filter((m) => m.gaveUp === "tries").length,
      dismissed: missing.filter((m) => m.gaveUp === "owner").length,
      deletedOrNotDocx: missing.filter((m) => m.gaveUp === "gone").length,
      readerUnknown: missing.filter((m) => m.gaveUp === "reader").length,
    },
    updateChecks: { dueNow: metas.filter((m) => docDue(m, Date.now(), steps)).length, neverChecked: metas.filter((m) => !m.checkedAt).length },
    refresh: await refreshProgress(app),
    check: checkProgress ? { running: !!checking, ...checkProgress } : null,
  };
}
