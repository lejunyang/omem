import { AsyncLocalStorage } from "node:async_hooks";
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { HttpError, json } from "../../../core/util.ts";
import type { RunKind } from "../../agent/run/run-kinds.ts";
import { runUser } from "../run-subjects.ts";

/**
 * “仅私下” (docs/v2/context/capture-privacy.md 第 2 节): a source, memory, page or item in someone's personal space with
 * `visibility = 'private'`. Only that person reads it, the instance's owner included among those who do not, and only
 * where the answer stays with them: their private chat with the assistant, the web. Everything that gives out rows of
 * these four tables goes through here, by SQL (`privateFilter`) or by id (`hiddenPrivate`, `privatelyHeld`).
 */
export type PrivateKind = "source" | "memory" | "page" | "item";
const TABLES: Record<PrivateKind, string> = { source: "sources", memory: "memories", page: "pages", item: "items" };

/** The run whose work is reading now, worked out once: does what it says stay with the person it works for? */
type Reading = { app: App; runId: string; alone?: boolean };
const current = new AsyncLocalStorage<Reading>();

/** What `work` reads is read for this run: its handler (agent/run/runs.ts) and its tool calls (agents/tools.ts). */
export const readingForRun = <T>(app: App, runId: string, work: () => T): T => current.run({ app, runId }, work);

/** Someone's web page or their private chat with the bot. A chat not known to be private counts as a group. */
function conversationAlone(app: App, id: string): boolean {
  const seen = new Set<string>();
  for (let at: string | null = id; at && !seen.has(at);) {
    seen.add(at);
    const c: { external_id: string | null; settings: string; parent_id: string | null } | undefined =
      one(app.db, "select external_id, settings, parent_id from conversations where id = ?", at);
    if (!c) return false;
    const { group } = json<{ group?: boolean }>(c.settings, {});
    if (group || (c.external_id && group !== false)) return false;
    // A delegation's or a follow-up's own thread reports back to the one it was started from.
    at = c.parent_id;
  }
  return true;
}

/**
 * Work on what someone else asked or said, answered (or drafted) to them; work handed over by another device; and
 * 近况, which every later turn is told, groups' included.
 */
const TO_OTHERS = new Set<string>(["guest", "mention", "first-look", "listen-triage", "problem-follow", "lark-command", "peer-work", "work-state"] satisfies RunKind[]);

/**
 * Who hears a run's answer: true when only the person it works for does. A conversation decides by itself; a run
 * without one belongs to the run that started it, and a background run on its own counts as theirs only while it
 * works in their personal space. Anything it may post elsewhere (a rule's chats, an answer under a group's message,
 * a reply to someone looking for them) makes it heard by others, and so does writing what is read again anywhere:
 * the weekly report, the state of a line that is not 仅私下 itself.
 */
export function answersAlone(app: App, runId: string): boolean {
  const seen = new Set<string>();
  for (let id = runId; !seen.has(id);) {
    seen.add(id);
    const r = one<{ kind: string; input: string; space_id: string | null; parent_id: string | null }>(
      app.db, "select kind, input, space_id, parent_id from runs where id = ?", id);
    if (!r || TO_OTHERS.has(r.kind)) return false;
    const input = json<{ conversationId?: string; threadId?: string; lark?: { chats?: string[] | null }; replyAt?: unknown; mention?: unknown; mode?: string; lineState?: string }>(r.input, {});
    if (input.lark?.chats?.length || input.replyAt || input.mention || r.kind === "brief" && input.mode === "weekly") return false;
    if (input.lineState && !privatelyHeld(app, "item", [input.lineState]).size) return false;
    const conversation = input.conversationId ?? input.threadId;
    if (conversation && !conversationAlone(app, conversation)) return false;
    if (r.parent_id) id = r.parent_id;
    else return !!conversation || !!r.space_id && !!one(app.db, "select 1 from spaces where id = ? and kind = 'personal' and owner_id = ?", r.space_id, runUser(app, id));
  }
  return false;
}

/** Whose 仅私下 content may be used now: this person's, or nobody's ("") while a run answers others. */
export function privateReader(app: App, userId: string) {
  const reading = current.getStore();
  return reading?.app === app && !(reading.alone ??= answersAlone(app, reading.runId)) ? "" : userId;
}

const OWN = "in (select id from spaces where kind = 'personal' and owner_id = ?)";
const oneOf = (column: string, values: readonly string[]) => (values.length ? `${column} in (${values.map(() => "?").join(",")})` : "1=0");

/** The 仅私下 rows among `ids` (undefined: all). A list too long to bind is matched against all of them, which are few. */
function kept(app: App, kind: PrivateKind, ids: string[] | undefined, more = "", ...params: string[]): Set<string> {
  if (ids && !ids.length) return new Set();
  const bound = ids && ids.length <= 500 ? ids : null, wanted = ids && !bound ? new Set(ids) : null;
  const rows = all<{ id: string }>(app.db, `select id from ${TABLES[kind]} where visibility = 'private' ${more} ${bound ? `and ${oneOf("id", bound)}` : ""}`, ...params, ...(bound ?? []));
  return new Set(rows.map(r => r.id).filter(id => !wanted || wanted.has(id)));
}

/** The condition itself, for a query built elsewhere; its one parameter is `privateReader`. */
export const privateRows = (alias: string) => `(${alias}.visibility <> 'private' or ${alias}.space_id ${OWN})`;

/** The condition that leaves out 仅私下 rows this person may not be given now; `alias` is the table's name in the query. */
export function privateFilter(app: App, userId: string, alias: string): { sql: string; params: [string] } {
  return { sql: privateRows(alias), params: [privateReader(app, userId)] };
}

/** Whether a 仅私下 row of this space may be given to this person now. */
export const seesPrivateIn = (app: App, userId: string, spaceId: string) => !!one(app.db, `select 1 where ? ${OWN}`, spaceId, privateReader(app, userId));

/** Of these ids (or of all), the 仅私下 ones this person may not be given now. */
export function hiddenPrivate(app: App, userId: string, kind: PrivateKind, ids?: string[]): Set<string> {
  return kept(app, kind, ids, `and not space_id ${OWN}`, privateReader(app, userId));
}
export const isHiddenPrivate = (app: App, userId: string, kind: PrivateKind, id: string) => hiddenPrivate(app, userId, kind, [id]).size > 0;

/** A search hit's own row: a passage or a symbol goes by its source, unless a live share entry stands for it (`shared`). */
export function withoutPrivate<H extends { id?: string; type?: string; sourceId?: string }>(app: App, userId: string, hits: H[], shared?: (sourceId: string) => boolean): H[] {
  const ids = (kind: PrivateKind) => hits.flatMap(h => h.type === kind && h.id ? [h.id] : []);
  const own: Record<string, Set<string>> = Object.fromEntries((["page", "memory", "item"] as const).map(kind => [kind, hiddenPrivate(app, userId, kind, ids(kind))]));
  const sources = hiddenPrivate(app, userId, "source", [...new Set(hits.flatMap(h => h.sourceId && !shared?.(h.sourceId) ? [h.sourceId] : []))]);
  return hits.filter(h => !(h.id && own[h.type ?? ""]?.has(h.id)) && !(h.sourceId && sources.has(h.sourceId)));
}

/** The Feishu chats named here (`oc_…`, or by a message `om_…` omem has) that this person keeps 仅私下 and may not be given now. */
export function hiddenChats(app: App, userId: string, text: string): string[] {
  const named = (prefix: string) => [...new Set(text.match(new RegExp(`\\b${prefix}_[A-Za-z0-9]+`, "g")) ?? [])];
  const messages = named("om");
  const of = all<{ chat_id: string }>(app.db, `select distinct chat_id from lark_messages where ${oneOf("message_id", messages)}`, ...messages);
  const uris = [...new Set([...named("oc"), ...of.map(r => r.chat_id)])].map(c => `lark:${c}`);
  const own = all<{ id: string; uri: string }>(app.db, `select s.id, s.uri from sources s join spaces p on p.id = s.space_id and p.kind = 'personal' and p.owner_id = ?
    where s.visibility = 'private' and ${oneOf("s.uri", uris)}`, userId, ...uris);
  const hidden = hiddenPrivate(app, userId, "source", own.map(s => s.id));
  return own.filter(s => hidden.has(s.id)).map(s => s.uri.slice("lark:".length));
}

/** Of these ids, the ones set 仅私下, whoever asks: not to be copied into a link or sent to another server. */
export function privatelyHeld(app: App, kind: PrivateKind, ids: string[]): Set<string> {
  return kept(app, kind, ids);
}

/** The sources and memories references name (`src:<id>#L…`, `mem:<id>`), once each. */
export function namedIn(refs: readonly string[]) {
  const ids = (prefix: string) => [...new Set(refs.flatMap(r => new RegExp(`^${prefix}:([A-Za-z0-9_-]+)`).exec(r)?.[1] ?? []))];
  return { sources: ids("src"), memories: ids("mem") };
}

/** What is kept 仅私下 stays in its own space: nothing written elsewhere (a team's space, someone else's) may cite it. */
export function requireOwnSpace(app: App, spaceId: string, refs: readonly string[]) {
  const { sources, memories } = namedIn(refs);
  const away = (kind: PrivateKind, ids: string[]) => ids.length ? all<{ id: string }>(app.db, `select id from ${TABLES[kind]}
    where visibility = 'private' and space_id <> ? and ${oneOf("id", ids)}`, spaceId, ...ids) : [];
  const kept = [...away("source", sources).map(r => `src:${r.id}`), ...away("memory", memories).map(r => `mem:${r.id}`)];
  if (kept.length) throw new HttpError(422, `没有保存：${kept.join("、")} 设成了仅私下，只能写进它自己所在的个人空间。要给团队用，用 propose_promotion 提出来，由它的主人看过再提交。`);
}

/** What a run was handed or has read, for a write that names no material of its own. */
function materialOf(app: App, runId: string) {
  const handed = json<{ sourceIds?: string[] }>(one<{ input: string }>(app.db, "select input from runs where id = ?", runId)?.input ?? "{}", {}).sourceIds ?? [];
  const read = all<{ data: string }>(app.db, "select data from run_events where run_id = ? and type = 'source-read'", runId);
  return [...new Set([...handed, ...read.flatMap(r => json<{ source?: string }>(r.data, {}).source ?? [])])];
}

/**
 * Whether what is written into this space from these references is 仅私下 from the start: a personal space, and any of
 * the material is. References that name no material (a chat turn, nothing at all) go by what the run was handed or read.
 */
export function writtenPrivate(app: App, spaceId: string, refs: readonly string[], runId?: string | null): boolean {
  if (!one(app.db, "select 1 from spaces where id = ? and kind = 'personal'", spaceId)) return false;
  const { sources, memories } = namedIn(refs);
  const from = sources.length || memories.length || !runId ? sources : materialOf(app, runId);
  return privatelyHeld(app, "source", from).size > 0 || privatelyHeld(app, "memory", memories).size > 0;
}
