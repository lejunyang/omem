import { seqEvery, seqFilter, seqSome } from "../../../../core/seq.ts";
import { createHash } from "node:crypto";
import type { App } from "../../../../core/app.ts";
import { all, one, run, dbTurn, dbAfter } from "../../../../core/db.ts";
import { resolveIdentity, userName, OWNER, getUser } from "../../../../core/users.ts";
import { HttpError, json, now, truncate } from "../../../../core/util.ts";
import { emitChannelEvents, type ChannelEvent } from "../../../../kernel/channels/events.ts";
import { SNAPSHOT_MAX, type SheetsCopy, keepSheetCopy, rowChanges, lineDiff, mentionsIn } from "../doc-events/sheets.ts";
import { botCall, type RecordChange, fieldSchemas, recordText } from "../doc-events/records.ts";

export { rowText, rowChanges, lineDiff, mentionsIn } from "../doc-events/sheets.ts";
export { type CellValue, clearFieldSchemasForTests, cellText } from "../doc-events/records.ts";

/**
 * Feishu document events through omem's bot (docs/v2/loops/rules.md “文档变化”): the bot subscribes to a
 * document (`POST /drive/v1/files/:token/subscribe`) and hears of its edits, multidimensional-table
 * record and field changes; comments that @ the bot or answer it come without subscribing. Each change
 * becomes a rule event (kind `doc`) with what changed, who changed it and whom it @-mentions.
 *
 * - Edits say only that someone edited: the document is read again (a captured one through the usual
 *   import, so its source stays current without the periodic check) and compared with what was there.
 * - Bursts of edits are one change: the event waits until the document has been quiet for a while.
 * - Feishu sends edit and table events only to the document's managers: a bot that is not one gets a
 *   refusal when subscribing, kept with the subscription so the rule page can say what to do.
 */

/** The events the bot handles here (lark-bot.ts registers them, lark-setup.ts checks the app subscribes to them). */
export const DOC_EVENTS = ["drive.file.edit_v1", "drive.file.bitable_record_changed_v1", "drive.file.bitable_field_changed_v1", "drive.notice.comment_add_v1"] as const;
/** What the bot needs for them: subscribing, reading comments, and the edit event itself. */
export const DOC_SCOPES = ["docs:event:subscribe", "docs:event.document_edited:read", "docs:document.comment:read", "base:record:read", "base:field:read", "drive:drive.metadata:readonly"];

const QUIET_MS = 90_000;
const MAX_WAIT_MS = 10 * 60_000;
const TEXT_MAX = 4000;

export type DocRef = { token: string; type: string; url: string; nodeToken?: string; title?: string };
type Sub = { file_token: string; file_type: string; link: string; node_token: string | null; title: string; source_id: string | null; space_id: string | null; bot: string; status: "ok" | "failed"; error: string | null; snapshot: string | null; attempted_at: string; subscribed_at: string | null; last_event_at: string | null; polled_at: string | null; modified_ms: number | null };

const PATH = /^\/(docx|docs|doc|sheets|base|wiki|file|slides)\/([A-Za-z0-9]+)/;
const TYPE_OF: Record<string, string> = { docx: "docx", docs: "doc", doc: "doc", sheets: "sheet", base: "bitable", file: "file", slides: "slides" };

function parseLink(link: string) {
  let u: URL;
  try {
    u = new URL(link.trim());
  } catch {
    throw new HttpError(400, `不是文档链接：${link}`);
  }
  const m = PATH.exec(u.pathname);
  if (!m) throw new HttpError(400, `只支持飞书文档、电子表格、多维表格和知识库页面的链接：${link}`);
  return { kind: m[1], token: m[2], url: `${u.protocol}//${u.host}/${m[1]}/${m[2]}` };
}

/** A document link → the file Feishu's events name: a knowledge-base page resolves to the document under it. */
export async function docRef(app: App, link: string): Promise<DocRef> {
  const p = parseLink(link);
  if (p.kind !== "wiki") return { token: p.token, type: TYPE_OF[p.kind], url: p.url };
  const known = await one<{ obj_token: string; obj_type: string; title: string }>(app.db, "select obj_token, obj_type, title from wiki_nodes where token = ? and obj_token != ''", p.token);
  if (known) return { token: known.obj_token, type: known.obj_type, url: p.url, nodeToken: p.token, title: known.title };
  const { wikiNode } = await import("./lark-wiki.ts");
  const node = await wikiNode(app, p.token);
  if (!node?.objToken) throw new HttpError(400, `读不到这个知识库页面下的文档：${link}`);
  return { token: node.objToken, type: node.objType, url: p.url, nodeToken: p.token, title: node.title };
}

/** Whether a rule's link names this document (its own token, or a knowledge-base page over it). */
export async function linkIsDoc(app: App, link: string, token: string) {
  let p: ReturnType<typeof parseLink>;
  try {
    p = parseLink(link);
  } catch {
    return link.trim() === token;
  }
  if (p.token === token) return true;
  if (await one(app.db, "select 1 from lark_doc_subscriptions where file_token = ? and (link = ? or node_token = ?)", token, p.url, p.token)) return true;
  return !!await one(app.db, "select 1 from wiki_nodes where token = ? and obj_token = ?", p.token, token);
}

function explainSubscribe(e: Error & { code?: number }) {
  if (e.code === 1069603 || /forbidden|1069603/i.test(e.message))
    return "机器人不是这篇的管理者：在文档右上角「…」→「添加文档应用」把 omem 的机器人加进来并给可管理权限（编辑和多维表格的变化飞书只发给文档管理者）";
  if (e.code === 1069604) return "文档不存在或已删除";
  if (/99991672|99991679|scope|permission/i.test(e.message)) return `机器人缺少订阅云文档事件的权限（${DOC_SCOPES.join("、")}）：设置 → 渠道 → 机器人权限与事件检查`;
  return e.message;
}

/** Subscribe the bot to one document's changes and keep the outcome (also when it fails). */
export async function subscribeDoc(app: App, ref: DocRef, opts: { sourceId?: string | null; spaceId?: string | null; bot?: string; link?: string } = {}) {
  const bot = opts.bot ?? "main";
  let status: Sub["status"] = "ok";
  let error: string | null = null;
  try {
    await botCall(bot, "POST", `/open-apis/drive/v1/files/${encodeURIComponent(ref.token)}/subscribe`, { params: { file_type: ref.type } });
  } catch (e) {
    status = "failed";
    error = explainSubscribe(e as Error & { code?: number });
  }
  const at = now();
  await run(
    app.db,
    `insert into lark_doc_subscriptions(file_token, file_type, link, node_token, title, source_id, space_id, bot, status, error, attempted_at, subscribed_at)
     values(?,?,?,?,?,?,?,?,?,?,?,?)
     on conflict(file_token) do update set file_type = excluded.file_type, link = case when excluded.link != '' then excluded.link else lark_doc_subscriptions.link end,
       node_token = coalesce(excluded.node_token, lark_doc_subscriptions.node_token), title = case when excluded.title != '' then excluded.title else lark_doc_subscriptions.title end,
       source_id = coalesce(excluded.source_id, lark_doc_subscriptions.source_id), space_id = coalesce(excluded.space_id, lark_doc_subscriptions.space_id), bot = excluded.bot,
       status = excluded.status, error = excluded.error, attempted_at = excluded.attempted_at, subscribed_at = coalesce(excluded.subscribed_at, lark_doc_subscriptions.subscribed_at)`,
    ref.token,
    ref.type,
    opts.link ?? ref.url,
    ref.nodeToken ?? null,
    ref.title ?? "",
    opts.sourceId ?? null,
    opts.spaceId ?? null,
    bot,
    status,
    error,
    at,
    status === "ok" ? at : null,
  );
  return { status, error };
}

/** The documents a rule lists (trigger.docs), subscribed when it is saved; one line each for the rule page. */
export async function subscribeRuleDocs(app: App, links: string[], spaceId?: string | null) {
  const out: { link: string; title: string; ok: boolean; error?: string }[] = [];
  for (const link of links) {
    try {
      const ref = await docRef(app, link);
      const r = await subscribeDoc(app, ref, { link: ref.url, spaceId: spaceId ?? null });
      // A document no source keeps: its text now, so the first edit (by event or by the scheduled check)
      // can already say what changed.
      if (["docx", "doc"].includes(ref.type) && !await sourceFor(app, ref.token) && !await one(app.db, "select 1 from lark_doc_subscriptions where file_token = ? and snapshot is not null", ref.token)) {
        const { readLarkDocument } = await import("./lark-docs.ts");
        const d = await readLarkDocument(ref.url).catch(() => null);
        if (d) await run(app.db, "update lark_doc_subscriptions set snapshot = ?, title = case when ? != '' then ? else title end where file_token = ?", d.markdown.slice(0, SNAPSHOT_MAX), d.title, d.title, ref.token);
      }
      // A spreadsheet's rows now: its first change can already be compared row by row.
      if (ref.type === "sheet" && !await one(app.db, "select 1 from lark_doc_subscriptions where file_token = ? and snapshot is not null", ref.token))
        await keepSheetCopy(app, ref.token).catch((e) => console.warn(`[omem] 读表格内容失败 ${link}：${(e as Error).message}`));
      const title = ref.title || (await one<{ title: string }>(app.db, "select title from lark_doc_subscriptions where file_token = ?", ref.token))?.title || "";
      out.push({ link, title, ok: r.status === "ok", ...(r.error ? { error: r.error } : {}) });
    } catch (e) {
      out.push({ link, title: "", ok: false, error: (e as Error).message });
    }
  }
  return out;
}

/** How the subscriptions stand (the rule page, the bot check). */
export async function docSubscriptions(app: App, links?: string[]) {
  const rows = await all<Sub>(app.db, "select * from lark_doc_subscriptions order by attempted_at desc limit 500");
  const pick = links?.length ? await seqFilter(rows, (r) => seqSome(links, (l) => linkIsDoc(app, l, r.file_token))) : rows;
  return pick.map((r) => ({ token: r.file_token, type: r.file_type, link: r.link, title: r.title, status: r.status, error: r.error, subscribedAt: r.subscribed_at, lastEventAt: r.last_event_at, sourceId: r.source_id }));
}

/**
 * Captured Feishu documents the bot has not tried yet, a batch at a time (the daily document check):
 * the ones it may subscribe to get their changes by event, and the periodic check leaves them.
 * A failed one is tried again after three days (the owner may have added the bot to it since), after
 * the ones never tried.
 */
export async function subscribeCapturedDocs(app: App, limit = 50) {
  const retryAfter = new Date(Date.now() - 3 * 86400_000).toISOString();
  const rows = await all<{ id: string; space_id: string; uri: string; meta: string }>(
    app.db,
    `select s.id, s.space_id, s.uri, s.meta from sources s
     where s.kind = 'doc' and s.deleted_at is null and json_extract(s.meta, '$.via') = 'lark-cli'
       and not exists (select 1 from lark_doc_subscriptions d where d.source_id = s.id and (d.status = 'ok' or d.attempted_at > ?))
     order by exists (select 1 from lark_doc_subscriptions d where d.source_id = s.id), s.updated_at desc limit ?`,
    retryAfter,
    limit,
  );
  let ok = 0;
  for (const r of rows) {
    const m = json<{ url?: string; documentId?: string; capturedBy?: string }>(r.meta, {});
    try {
      const p = parseLink(m.url ?? r.uri);
      // A captured knowledge-base page keeps the document id it read; no need to ask the wiki again.
      const { withLarkDocReader } = await import("./lark-docs.ts");
      const ref: DocRef | null = m.documentId ? { token: m.documentId, type: "docx", url: p.url, ...(p.kind === "wiki" ? { nodeToken: p.token } : {}) }
        : await withLarkDocReader(app, r.space_id, m, () => docRef(app, p.url));
      if (!ref) continue;
      if ((await subscribeDoc(app, ref, { sourceId: r.id, spaceId: r.space_id })).status === "ok") ok++;
    } catch {
      /* Not a link the bot can subscribe to: left for the periodic check. */
    }
  }
  return { tried: rows.length, subscribed: ok };
}

/** Subscribe again to what was refused (the bot may have been made a manager since); the newest first. */
export async function retryFailedSubscriptions(app: App, limit = 100) {
  const rows = await all<Sub>(app.db, "select * from lark_doc_subscriptions where status = 'failed' order by attempted_at desc limit ?", limit);
  let ok = 0;
  for (const r of rows) {
    const res = await subscribeDoc(app, { token: r.file_token, type: r.file_type, url: r.link, ...(r.node_token ? { nodeToken: r.node_token } : {}), title: r.title }, { sourceId: r.source_id, spaceId: r.space_id, bot: r.bot });
    if (res.status === "ok") ok++;
  }
  return { tried: rows.length, subscribed: ok };
}

const subOfLink = async (app: App, link: string) => {
  let p: ReturnType<typeof parseLink>;
  try {
    p = parseLink(link);
  } catch {
    return undefined;
  }
  return one<Sub>(app.db, "select * from lark_doc_subscriptions where link = ? or node_token = ? or file_token = ? limit 1", p.url, p.token, p.token);
};

/** The captured document a link points at, without asking Feishu; null when omem has not taken it in. */
export async function docSourceOf(app: App, link: string): Promise<string | null> {
  const sub = await subOfLink(app, link);
  if (sub) return (await sourceFor(app, sub.file_token, sub))?.id ?? null;
  let token: string;
  try {
    token = parseLink(link).token;
  } catch {
    return null;
  }
  return (await sourceFor(app, (await one<{ t: string | null }>(app.db, "select obj_token t from wiki_nodes where token = ?", token))?.t || token))?.id ?? null;
}

let polling = false;
/**
 * The documents enabled rules list that the bot cannot hear about by event (not their manager, or no
 * document event has arrived at all): every `pollMinutes` (default 30) the owner's read-only login asks
 * Feishu for their last edit time, and an edit since the last look is read and handed to the rules like
 * an event. The first look only notes the time. Called every minute (main.ts); returns how many changed.
 */
export async function pollRuleDocs(app: App) {
  if (polling) return 0;
  polling = true;
  try {
    const { listRules, ownRuleRows } = await import("../../../../loops/rules/store.ts");
    // What a person's own rule lists is captured already (rules/members/personal.ts), and looked at for them the same way.
    const rules = [...await listRules(app, { enabledOnly: true }), ...await ownRuleRows(app, { enabledOnly: true })].filter((r) => r.trigger.event === "doc" && r.trigger.docs?.length);
    if (!rules.length) return 0;
    const byEvent = await docEventsArrive(app);
    const due = new Map<string, Sub>();
    for (const r of rules) {
      for (const link of r.trigger.docs!) {
        // A rule saved without its permission check (by the assistant, say) is subscribed here first.
        if (!await subOfLink(app, link)) await subscribeRuleDocs(app, [link], r.spaceId);
        const sub = await subOfLink(app, link);
        if (!sub || (sub.status === "ok" && byEvent)) continue;
        if (sub.polled_at && Date.now() - Date.parse(sub.polled_at) < (r.trigger.pollMinutes ?? 30) * 60_000) continue;
        due.set(sub.file_token, sub);
      }
    }
    if (!due.size) return 0;
    const { docMetas } = await import("./lark-docs.ts");
    const metas = await docMetas([...due.values()].map((s) => ({ token: s.file_token, type: s.file_type })));
    let changed = 0;
    for (const s of due.values()) {
      const m = metas.get(s.file_token);
      await run(app.db, "update lark_doc_subscriptions set polled_at = ?, modified_ms = coalesce(?, modified_ms) where file_token = ?", now(), m?.modifiedMs ?? null, s.file_token);
      if (!m || s.modified_ms === null || m.modifiedMs <= s.modified_ms) continue;
      changed++;
      // The editor is an open_id of the owner's lark-cli app: a name only when capture has seen them.
      const name = m.modifier ? (await one<{ name: string }>(app.db, "select name from lark_people where cli_open_id = ? and name != ''", m.modifier))?.name : undefined;
      await flush(app, s.file_token, { type: s.file_type, bot: s.bot, editors: new Set(), names: name ? [name] : [], polledIds: m.modifier ? [m.modifier] : [], records: new Map(), fields: [], first: Date.now(), polled: true }).catch((e) =>
        console.warn(`[omem] 处理定时检查到的文档改动失败 ${s.title || s.file_token}：${(e as Error).message}`),
      );
    }
    return changed;
  } finally {
    polling = false;
  }
}

/** Whether document events reach omem at all: one arrived in the last month (the app subscribes to them). */
export async function docEventsArrive(app: App) {
  return !!await one(app.db, "select 1 from lark_doc_subscriptions where last_event_at > ?", new Date(Date.now() - 30 * 86400_000).toISOString());
}

/** Captured documents whose changes come by event: the periodic update check leaves them (lark-docs.ts). */
export async function subscribedSourceIds(app: App) {
  return new Set((await all<{ source_id: string }>(app.db, "select source_id from lark_doc_subscriptions where status = 'ok' and source_id is not null")).map((r) => r.source_id));
}

// ---- events -----------------------------------------------------------------------------------------
type EventId = string | { open_id?: string; union_id?: string; user_id?: string };
const openIdOf = (id: EventId | undefined) => (typeof id === "string" ? id : id?.open_id) || "";

/** `names`: editors already known by name (a scheduled check); `polled`: found by that check, not an event. */
type Pending = { type: string; bot: string; editors: Set<string>; names?: string[]; polledIds?: string[]; records: Map<string, RecordChange>; fields: string[]; first: number; polled?: boolean; timer?: ReturnType<typeof setTimeout> };
const pending = new Map<string, Pending>();

/** One event from the bot's connection (lark-bot.ts). */
export async function onDocEvent(app: App, bot: string, type: string, data: any) {
  if (type === "drive.notice.comment_add_v1") return void dbTurn(() => onComment(app, bot, data)).catch((e) => console.warn(`[omem] 处理文档评论失败：${(e as Error).message}`));
  const token = String(data?.file_token ?? "");
  if (!token) return;
  await run(app.db, "update lark_doc_subscriptions set last_event_at = ? where file_token = ?", now(), token);
  const p: Pending = pending.get(token) ?? { type: String(data.file_type ?? "docx"), bot, editors: new Set<string>(), records: new Map(), fields: [], first: Date.now() };
  const operators: string[] = [];
  for (const id of [...((data.operator_id_list as EventId[] | undefined) ?? []), data.operator_id as EventId | undefined]) {
    const o = openIdOf(id);
    if (o) operators.push(o);
  }
  // A record's editor is who changed that record, not everyone who touched the table in the burst.
  if (type === "drive.file.bitable_record_changed_v1") addRecords(p, data, operators);
  else for (const o of operators) p.editors.add(o);
  if (type === "drive.file.bitable_field_changed_v1") {
    p.fields.push(...fieldLines(data));
    // The table's fields changed: read its field names again next time.
    fieldSchemas.delete(`${token}:${data.table_id ?? ""}`);
  }
  pending.set(token, p);
  clearTimeout(p.timer);
  // A burst of edits is one change: after it has been quiet a while, or at most this long after the first.
  const wait = Math.max(0, Math.min(QUIET_MS, p.first + MAX_WAIT_MS - Date.now()));
  p.timer = setTimeout(() => {
    pending.delete(token);
    void dbAfter(() => flush(app, token, p)).catch((e) => console.warn(`[omem] 处理文档变化失败 ${token}：${(e as Error).message}`));
  }, wait);
  p.timer.unref?.();
}

/** Tests: run what is waiting now. */
export async function flushDocEventsForTests(app: App) {
  const list = [...pending.entries()];
  pending.clear();
  for (const [token, p] of list) {
    clearTimeout(p.timer);
    await flush(app, token, p);
  }
}

const ACTION: Record<string, RecordChange["action"]> = { record_added: "added", record_deleted: "deleted", record_edited: "edited" };
type RawCell = { field_id: string; field_value: unknown; field_identity_value?: { users?: { name?: string; en_name?: string }[] } };
const cells = (list: RawCell[] | undefined) =>
  new Map(
    (list ?? []).map((f) => {
      const users = (f.field_identity_value?.users ?? []).map((u) => u.name || u.en_name || "").filter(Boolean);
      return [f.field_id, { value: f.field_value, ...(users.length ? { users } : {}) }] as const;
    }),
  );

/** The records of one record-changed event, merged with what the burst already has for each. */
function addRecords(p: Pending, data: any, operators: string[]) {
  const tableId = String(data.table_id ?? "");
  const revision = Number(data.revision) || undefined;
  for (const a of (data.action_list ?? []) as { record_id?: string; action?: string; before_value?: RawCell[]; after_value?: RawCell[] }[]) {
    const recordId = String(a.record_id ?? "");
    const action = ACTION[a.action ?? ""] ?? "edited";
    const key = `${tableId}:${recordId}`;
    const was = p.records.get(key);
    if (!was) {
      p.records.set(key, { tableId, recordId, action, before: cells(a.before_value), after: cells(a.after_value), editors: new Set(operators), heard: Date.now(), revision });
      continue;
    }
    // Added and then edited in the same burst is still a new record; deleted at any point is gone.
    if (action === "deleted") was.action = "deleted";
    for (const [k, v] of cells(a.before_value)) if (!was.before.has(k)) was.before.set(k, v);
    for (const [k, v] of cells(a.after_value)) was.after.set(k, v);
    for (const o of operators) was.editors.add(o);
    if (revision && (!was.revision || revision > was.revision)) was.revision = revision;
  }
}

/**
 * A spreadsheet changed: compare its rows with the last copy and make one event per new or changed row
 * (`doc:<token>:<sheet>:<hash of the row>`: the same row text fires once). The first time there is no
 * copy yet, so this one becomes the copy and nothing fires; so does a sheet whose header row changed.
 * A change that leaves every row as it was (formatting, say) fires nothing. null: unreadable.
 */
async function sheetRowEvents(app: App, token: string, p: Pending, sub: Sub, source: SourceRow | undefined, ownerId: (id: string) => boolean | Promise<boolean>): Promise<ChannelEvent[] | null> {
  const before = json<SheetsCopy | null>(sub.snapshot ?? "null", null);
  const after = await keepSheetCopy(app, token);
  if (!before?.sheets) return [];
  const editors = [...(await Promise.all([...p.editors].map((id) => dbTurn(() => personOf(app, p.bot, id))))), ...(p.names ?? []).map((name) => ({ name, email: null }))];
  const ids = [...p.editors, ...(p.polledIds ?? [])];
  const byOwner = ids.length ? await seqEvery(ids, ownerId) : undefined;
  const doc: NonNullable<ChannelEvent["doc"]> = { token, type: p.type, title: source?.title ?? sub.title ?? "", url: sub.link || (source ? json<{ url?: string }>(source.meta, {}).url ?? source.uri : ""), ...(source ? { location: locationOf(source.meta), space: source.space_id, sourceId: source.id } : sub.space_id ? { space: sub.space_id } : {}) };
  const out: ChannelEvent[] = [];
  for (const [id, now_] of Object.entries(after.sheets)) {
    const was = before.sheets[id];
    if (!was || was.header !== now_.header) continue;
    for (const c of rowChanges(was.rows, now_.rows)) {
      const notes = [now_.more ? `（这个工作表只比对了前 ${now_.rows.length} 行）` : "", p.polled ? "（定时检查发现的改动：机器人订阅不了这篇）" : ""].filter(Boolean).join("");
      out.push({
        key: `doc:${token}:${id}:${createHash("sha1").update(c.text).digest("hex").slice(0, 16)}`,
        kind: "doc",
        at: now(),
        doc,
        change: {
          kind: "edit",
          text: truncate(`${c.action === "added" ? "新增" : "改动"}「${now_.title}」第 ${c.row} 行：${c.text}${notes}`, TEXT_MAX),
          added: c.text,
          action: c.action,
          row: c.row,
          sheet: now_.title,
          ...(editors[0] ? { editor: editors.map((x) => x.name).join("、"), editorEmail: editors[0].email } : {}),
          ...(p.editors.size ? { editorId: [...p.editors][0] } : {}),
          mentions: [],
          mentionsOwner: false,
          mentionsBot: false,
          heardAt: new Date(p.first).toISOString(),
          ...(byOwner === undefined ? {} : { byOwner }),
        },
        via: "doc",
        bot: p.bot,
      });
    }
  }
  return out;
}

function fieldLines(data: any): string[] {
  return ((data.action_list ?? []) as { action?: string; field_id?: string; before_value?: { name?: string }; after_value?: { name?: string } }[]).map((a) => {
    const label = a.action === "field_added" ? "新增字段" : a.action === "field_deleted" ? "删除字段" : "修改字段";
    const name = a.after_value?.name ?? a.before_value?.name ?? a.field_id ?? "";
    return `${label}「${name}」${a.before_value?.name && a.after_value?.name && a.before_value.name !== a.after_value.name ? `（原名「${a.before_value.name}」）` : ""}`;
  });
}

/** Who a bot-side open_id is: a user of omem, someone seen in Feishu, or what the contacts API says. */
async function personOf(app: App, bot: string, openId: string): Promise<{ name: string; email: string | null }> {
  const known = await resolveIdentity(app, "lark", openId);
  if (known) return { name: await userName(app, known), email: (await getUser(app, known)).email ?? null };
  const seen = await one<{ name: string; email: string | null }>(app.db, "select name, email from lark_people where bot_open_id = ? and name != ''", openId);
  if (seen) return seen;
  try {
    const d = await botCall(bot, "GET", `/open-apis/contact/v3/users/${encodeURIComponent(openId)}`, { params: { user_id_type: "open_id" } });
    const u = d.user ?? {};
    if (u.name) {
      const email = u.enterprise_email || u.email || null;
      // Kept as someone the main bot knows by this id, so an agent can @ the editor (lark_send mentions).
      if (bot === "main") {
        const { rememberPerson } = await import("../identity/lark-people.ts");
        await rememberPerson(app, { name: String(u.name), email, botOpenId: openId, userId: u.user_id ? String(u.user_id) : null });
      }
      return { name: String(u.name), email };
    }
  } catch {
    /* The name stays unknown; the id stands in. */
  }
  return { name: openId, email: null };
}

async function whoIsOwner(app: App) {
  const { ownerOpenId } = await import("../lark-personal.ts");
  const { larkOwnerOpenId } = await import("../messages/lark-send.ts");
  const ids = new Set([await ownerOpenId().catch(() => undefined), larkOwnerOpenId(app, "main")].filter((x): x is string => !!x));
  return { ids, name: (await getUser(app, OWNER)).name };
}
async function botNames(app: App) {
  return new Set([(await one<{ value: string }>(app.db, "select value from kv where key = 'lark_bot_name'"))?.value, (await one<{ value: string }>(app.db, "select value from kv where key = 'lark_bot_open_id'"))?.value].filter((x): x is string => !!x));
}

type SourceRow = { id: string; space_id: string; uri: string; title: string; text: string; meta: string };

/** The omem copy of a document, when one is captured. */
async function sourceFor(app: App, token: string, sub?: Sub) {
  if (sub?.source_id) {
    const s = await one<SourceRow>(app.db, "select id, space_id, uri, title, text, meta from sources where id = ? and deleted_at is null", sub.source_id);
    if (s) return s;
  }
  return one<SourceRow>(
    app.db,
    "select id, space_id, uri, title, text, meta from sources where kind = 'doc' and deleted_at is null and (json_extract(meta, '$.documentId') = ? or uri like ?) order by updated_at desc limit 1",
    token,
    `%/${token}`,
  );
}

function locationOf(meta: string) {
  const m = json<{ wikiPath?: string; wikiSpaceName?: string }>(meta, {});
  return m.wikiPath ?? m.wikiSpaceName ?? undefined;
}

/**
 * A burst of changes to one document is over: read what changed and hand it to the rules. A
 * multidimensional table's records go one event each (`doc:<token>:<table>:<record>:<action>`, an edit
 * also keyed by its revision or burst so a later edit fires again; an added record fires once), field
 * changes as one more; any other document is one event for the burst.
 */
async function flush(app: App, token: string, p: Pending): Promise<ChannelEvent[]> {
  const sub = await one<Sub>(app.db, "select * from lark_doc_subscriptions where file_token = ?", token);
  const source = await sourceFor(app, token, sub);
  const owner = await whoIsOwner(app);
  const ownerId = async (id: string) => owner.ids.has(id) || await resolveIdentity(app, "lark", id) === OWNER;
  if (p.records.size || p.fields.length) {
    const doc: NonNullable<ChannelEvent["doc"]> = { token, type: p.type, title: source?.title ?? sub?.title ?? "", url: sub?.link || (source ? json<{ url?: string }>(source.meta, {}).url ?? source.uri : ""), ...(source ? { location: locationOf(source.meta), space: source.space_id, sourceId: source.id } : sub?.space_id ? { space: sub.space_id } : {}) };
    const events: ChannelEvent[] = [];
    for (const r of p.records.values()) {
      const editors = await Promise.all([...r.editors].map((id) => dbTurn(() => personOf(app, p.bot, id))));
      events.push({
        key: `doc:${token}:${r.tableId}:${r.recordId}:${r.action}${r.action === "edited" ? `:${r.revision ?? r.heard}` : ""}`,
        kind: "doc",
        at: now(),
        doc,
        change: {
          kind: "record",
          text: truncate(await recordText(app, p.bot, token, r), TEXT_MAX),
          recordId: r.recordId,
          tableId: r.tableId,
          action: r.action,
          ...(editors[0] ? { editor: editors[0].name, editorEmail: editors[0].email } : {}),
          mentions: [],
          mentionsOwner: false,
          mentionsBot: false,
          heardAt: new Date(r.heard).toISOString(),
          ...(r.editors.size ? { editorId: [...r.editors][0], byOwner: await seqEvery([...r.editors], ownerId) } : {}),
        },
        via: "doc",
        bot: p.bot,
      });
    }
    if (p.fields.length) {
      const editors = await Promise.all([...p.editors].map((id) => dbTurn(() => personOf(app, p.bot, id))));
      events.push({
        key: `doc:${token}:fields:${p.first}`,
        kind: "doc",
        at: now(),
        doc,
        change: { kind: "field", text: truncate(p.fields.join("\n"), TEXT_MAX), ...(editors[0] ? { editor: editors.map((x) => x.name).join("、"), editorEmail: editors[0].email } : {}), mentions: [], mentionsOwner: false, mentionsBot: false, heardAt: new Date(p.first).toISOString(), ...(p.editors.size ? { editorId: [...p.editors][0], byOwner: await seqEvery([...p.editors], ownerId) } : {}) },
        via: "doc",
        bot: p.bot,
      });
    }
    for (const e of events) await emitChannelEvents(app, [e]);
    return events;
  }
  if (p.type === "sheet" && sub) {
    const rows = await sheetRowEvents(app, token, p, sub, source, ownerId).catch((err) => {
      console.warn(`[omem] 读表格内容失败 ${sub.title || token}：${(err as Error).message}`);
      return null;
    });
    if (rows) {
      for (const e of rows) await emitChannelEvents(app, [e]);
      return rows;
    }
  }
  let title = source?.title ?? sub?.title ?? "";
  const url = sub?.link || (source ? json<{ url?: string }>(source.meta, {}).url ?? source.uri : "");
  let added: string[] = [];
  let removed: string[] = [];
  if (["docx", "doc", "wiki"].includes(p.type)) {
    if (source) {
      // The captured copy is read again (what the periodic check would have done) and compared.
      const before = source.text;
      const { importLarkDocument, withLarkDocReader } = await import("./lark-docs.ts");
      const meta = json<{ url?: string; capturedBy?: string }>(source.meta, {});
      const r = await withLarkDocReader(app, source.space_id, meta, () => importLarkDocument(app, source.space_id, meta.url ?? source.uri));
      if (!r) return [];
      const after = await one<SourceRow>(app.db, "select id, space_id, uri, title, text, meta from sources where id = ?", r.id);
      title = after?.title ?? title;
      ({ added, removed } = lineDiff(before, after?.text ?? before));
      if (r.status !== "unchanged" || r.related.length) {
        const { scheduleIngest } = await import("../../../../kernel/agent/jobs.ts");
        await scheduleIngest(app, source.space_id, [...new Set([r.id, ...r.related])], "飞书文档有改动");
      }
    } else if (sub?.link) {
      // A document only a rule watches: its last text is kept with the subscription.
      const { readLarkDocument } = await import("./lark-docs.ts");
      const d = await readLarkDocument(sub.link);
      title = d.title || title;
      ({ added, removed } = sub.snapshot === null ? { added: [], removed: [] } : lineDiff(sub.snapshot, d.markdown));
      await run(app.db, "update lark_doc_subscriptions set snapshot = ?, title = ? where file_token = ?", d.markdown.slice(0, SNAPSHOT_MAX), title, token);
    }
  }
  const editors = [...(await Promise.all([...p.editors].map((id) => dbTurn(() => personOf(app, p.bot, id))))), ...(p.names ?? []).map((name) => ({ name, email: null }))];
  const bots = await botNames(app);
  const tags = mentionsIn(added.join("\n"));
  const mentionNames = await Promise.all(tags.map(async (t) => dbTurn(async () => t.name ?? (t.id ? (await personOf(app, p.bot, t.id)).name : ""))));
  const text =
    [added.length ? `新增：\n${added.join("\n")}` : "", removed.length ? `删掉：\n${removed.join("\n")}` : ""].filter(Boolean).join("\n\n") ||
    // Spreadsheets and tables are not read here, captured or not: only that they changed is known.
    (["sheet", "bitable"].includes(p.type) ? "（表格有改动，不比对单元格内容）" :
    source || sub?.snapshot ? "（格式或图片等改动，文字没有变化）" : sub?.link && ["docx", "doc"].includes(p.type) ? "（内容有改动；之前没有这篇的内容，从下一次改动起能说出改了什么）" : "（内容有改动；这篇没有存在 omem 里，读不到具体改了什么）");
  const e: ChannelEvent = {
    key: `doc:${token}:${Date.now()}`,
    kind: "doc",
    at: now(),
    doc: { token, type: p.type, title, url, ...(source ? { location: locationOf(source.meta), space: source.space_id, sourceId: source.id } : sub?.space_id ? { space: sub.space_id } : {}) },
    change: {
      kind: "edit",
      text: truncate(p.polled ? `${text}\n（定时检查发现的改动：机器人订阅不了这篇）` : text, TEXT_MAX),
      ...(added.length ? { added: truncate(added.join("\n"), TEXT_MAX) } : {}),
      ...(editors[0] ? { editor: editors.map((x) => x.name).join("、"), editorEmail: editors[0].email } : {}),
      mentions: [...new Set(mentionNames.filter(Boolean))],
      mentionsOwner: tags.some((t) => (t.id && owner.ids.has(t.id)) || (!!t.name && t.name === owner.name)),
      mentionsBot: tags.some((t) => (t.id && bots.has(t.id)) || (!!t.name && bots.has(t.name))),
      heardAt: new Date(p.first).toISOString(),
      ...(p.editors.size ? { editorId: [...p.editors][0] } : {}),
      ...(p.editors.size || p.polledIds?.length ? { byOwner: await seqEvery([...p.editors, ...(p.polledIds ?? [])], ownerId) } : {}),
    },
    via: "doc",
    bot: p.bot,
  };
  await emitChannelEvents(app, [e]);
  return [e];
}

/**
 * A comment or reply that reached the bot (someone @-mentioned it, or answered it): read the comment and
 * hand it to the rules. No subscription is needed for these; the app must subscribe to the event.
 */
async function onComment(app: App, bot: string, data: any) {
  const meta = data?.notice_meta ?? {};
  const token = String(meta.file_token ?? "");
  const type = String(meta.file_type ?? "docx");
  const commentId = String(data?.comment_id ?? "");
  if (!token || !commentId) return;
  const from = openIdOf(meta.from_user_id);
  const { larkBotInfo } = await import("../messages/lark-send.ts");
  if (from && from === larkBotInfo(bot)?.openId) return;
  let text = "";
  const mentioned: string[] = [];
  try {
    const d = await botCall(bot, "GET", `/open-apis/drive/v1/files/${encodeURIComponent(token)}/comments/${encodeURIComponent(commentId)}`, { params: { file_type: type, user_id_type: "open_id" } });
    const replies = (d.reply_list?.replies ?? []) as { reply_id?: string; content?: { elements?: any[] } }[];
    const reply = replies.find((r) => r.reply_id === data.reply_id) ?? replies.at(-1);
    for (const el of reply?.content?.elements ?? []) {
      if (el.type === "text_run") text += el.text_run?.text ?? "";
      else if (el.type === "docs_link") text += el.docs_link?.url ?? "";
      else if (el.type === "person" && el.person?.user_id) {
        mentioned.push(el.person.user_id);
        text += `@${(await personOf(app, bot, el.person.user_id)).name}`;
      }
    }
    if (d.quote) text = `${text}\n（评论的原文：${truncate(String(d.quote), 300)}）`;
  } catch (e) {
    text = `（读不到评论内容：${(e as Error).message}）`;
  }
  let title = (await one<{ title: string }>(app.db, "select title from lark_doc_subscriptions where file_token = ?", token))?.title ?? "";
  let url = "";
  try {
    const m = await botCall(bot, "POST", "/open-apis/drive/v1/metas/batch_query", { data: { request_docs: [{ doc_token: token, doc_type: type }], with_url: true } });
    const meta0 = m.metas?.[0];
    title = meta0?.title ?? title;
    url = meta0?.url ?? "";
  } catch {
    /* Title and link stay unknown: the comment still counts. */
  }
  const source = await sourceFor(app, token);
  // A comment on a document only a rule watches has no source: the subscription's space files it, as edits do.
  const subSpace = source ? null : (await one<{ space_id: string | null }>(app.db, "select space_id from lark_doc_subscriptions where file_token = ?", token))?.space_id ?? null;
  const author = from ? await personOf(app, bot, from) : null;
  const owner = await whoIsOwner(app);
  const names = await Promise.all(mentioned.map(async (id) => dbTurn(async () => (await personOf(app, bot, id)).name)));
  const e: ChannelEvent = {
    key: `doc-comment:${commentId}:${data.reply_id ?? ""}`,
    kind: "doc",
    at: now(),
    doc: { token, type, title: title || source?.title || "", url: url || (source ? json<{ url?: string }>(source.meta, {}).url ?? source.uri : ""), ...(source ? { location: locationOf(source.meta), space: source.space_id, sourceId: source.id } : subSpace ? { space: subSpace } : {}) },
    change: {
      kind: "comment",
      text: truncate(text.trim(), TEXT_MAX),
      ...(author ? { editor: author.name, editorEmail: author.email, editorId: from, byOwner: owner.ids.has(from) || await resolveIdentity(app, "lark", from) === OWNER } : {}),
      mentions: [...new Set(names)],
      mentionsOwner: mentioned.some((id) => owner.ids.has(id)),
      mentionsBot: !!data.is_mentioned,
      commentId,
    },
    via: "doc",
    bot,
  };
  await emitChannelEvents(app, [e]);
}
