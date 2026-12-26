import type { App } from "../../core/app.ts";
import { all, one, run, tx } from "../../core/db.ts";
import { HttpError, json, newId, now } from "../../core/util.ts";
import { hiddenPrivateFor, privateFilterFor } from "../../kernel/identity/visibility/readers.ts";
import { privateFilter, writtenPrivate } from "../../kernel/identity/visibility/private.ts";
import { cleanAsks } from "../search/asks.ts";
import { terms } from "../search/tokenize.ts";
import { textIndex } from "../search/text-index.ts";
import { anchorHolder } from "../sources/links/cite-anchors.ts";

export type MemoryKind = "fact" | "agreement" | "preference" | "experience" | "person" | "decision";
export type Memory = {
  id: string;
  spaceId: string;
  kind: MemoryKind;
  subject: string;
  content: string;
  status: "active" | "superseded" | "retracted";
  validFrom: string | null;
  validTo: string | null;
  supersededBy: string | null;
  supersedes: string | null;
  sourceRefs: string[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  /** Backend/model/effort that produced the memory, and the run (quality tracing). */
  agentProfile?: string | null;
  model?: string | null;
  effort?: string | null;
  runId?: string | null;
  /** Agent spec this procedural memory belongs to; null = shared in the space. */
  agent?: string | null;
  tags?: string[];
  asks?: string[];
  /** Folder path inside the space ("工作/项目A"); "" = not filed yet. */
  folder: string;
  reviewedAt?: string | null;
  reviewVerdict?: string | null;
  reviewNote?: string | null;
  /** Set only while it is 仅私下 (src/kernel/identity/visibility/private.ts). */
  visibility?: "private";
};
type Row = {
  id: string;
  space_id: string;
  kind: string;
  subject: string;
  content: string;
  status: string;
  valid_from: string | null;
  valid_to: string | null;
  superseded_by: string | null;
  supersedes: string | null;
  source_refs: string;
  created_by: string;
  created_at: string;
  updated_at: string;
  agent_profile: string | null;
  model: string | null;
  effort: string | null;
  run_id: string | null;
  agent: string | null;
  tags: string | null;
  asks: string;
  folder: string | null;
  reviewed_at: string | null;
  review_verdict: string | null;
  review_note: string | null;
  visibility: string;
};
const toMemory = (r: Row): Memory => ({
  id: r.id,
  spaceId: r.space_id,
  kind: r.kind as MemoryKind,
  subject: r.subject,
  content: r.content,
  status: r.status as Memory["status"],
  validFrom: r.valid_from,
  validTo: r.valid_to,
  supersededBy: r.superseded_by,
  supersedes: r.supersedes,
  sourceRefs: json(r.source_refs, []),
  createdBy: r.created_by,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  agentProfile: r.agent_profile,
  model: r.model,
  effort: r.effort,
  runId: r.run_id,
  agent: r.agent,
  tags: json(r.tags, []),
  asks: json(r.asks, []),
  folder: r.folder ?? "",
  reviewedAt: r.reviewed_at,
  reviewVerdict: r.review_verdict,
  reviewNote: r.review_note,
  ...(r.visibility === "private" ? { visibility: "private" as const } : {}),
});

async function index(app: App, id: string, spaceId: string, subject: string, content: string, asks: string[] = [], tags: string[] = []) {
  await (await textIndex(app)).put("memory", [{ id, spaceId, titleTerms: terms([subject, ...asks, ...tags].join(" ")), bodyTerms: terms(content) }]);
}

/** Rebuild one stored memory's full-text row (merging libraries). */
export async function reindexMemory(app: App, id: string) {
  const m = await one<{ space_id: string; subject: string; content: string; asks: string; tags: string }>(app.db, "select space_id, subject, content, asks, tags from memories where id = ?", id);
  if (m) await index(app, id, m.space_id, m.subject, m.content, json(m.asks, []), json(m.tags, []));
}

export async function getMemory(app: App, id: string): Promise<Memory> {
  const r = await one<Row>(app.db, "select * from memories where id = ?", id);
  if (!r) throw new HttpError(404, `记忆不存在：${id}`);
  return toMemory(r);
}

export type RememberInput = {
  spaceId: string;
  kind: MemoryKind;
  subject?: string;
  content: string;
  sourceRefs?: string[];
  validFrom?: string | null;
  createdBy?: "agent" | "user";
  /** Set for memories about or for one person (their preferences); null = shared knowledge of the space. */
  userId?: string | null;
  agentProfile?: string | null;
  model?: string | null;
  effort?: string | null;
  runId?: string | null;
  agent?: string | null;
  tags?: string[];
  asks?: string[];
  folder?: string;
};

export async function remember(app: App, input: RememberInput): Promise<Memory> {
  const m = await tx(app.db, () => rememberInTransaction(app, input));
  await app.emit({ type: "changed", entity: "memory", id: m.id, spaceId: input.spaceId });
  return m;
}

/** Synchronous write boundary; the caller owns the transaction and its completion. */
export async function rememberInTransaction(app: App, input: RememberInput): Promise<Memory> {
  const id = newId("m");
  const at = now();
  await run(
    app.db,
    "insert into memories(id,space_id,kind,subject,content,status,valid_from,source_refs,created_by,created_at,updated_at,user_id,agent_profile,model,effort,run_id,agent,tags,folder,reviewed_at,review_verdict,reviewed_by,asks) values(?,?,?,?,?,'active',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    id,
    input.spaceId,
    input.kind,
    input.subject ?? "",
    input.content,
    input.validFrom ?? at,
    JSON.stringify(input.sourceRefs ?? []),
    input.createdBy ?? "agent",
    at,
    at,
    input.userId ?? null,
    input.agentProfile ?? null,
    input.model ?? null,
    input.effort ?? null,
    input.runId ?? null,
    input.agent ?? null,
    JSON.stringify(cleanTags(input.tags)),
    input.folder ?? "",
    // What the owner writes needs no review.
    input.createdBy === "user" ? at : null,
    input.createdBy === "user" ? "keep" : null,
    input.createdBy === "user" ? "user" : null,
    JSON.stringify(cleanAsks(input.asks, input.subject ?? "", 5)),
  );
  // Written from something 仅私下, it is so too; a preference says what the person wants, wherever it was heard.
  if (input.kind !== "preference" && await writtenPrivate(app, input.spaceId, input.sourceRefs ?? [], input.runId)) await run(app.db, "update memories set visibility='private', visibility_at=? where id=?", at, id);
  await reindexMemory(app, id);
  await anchorHolder(app, `mem:${id}`);
  return getMemory(app, id);
}

/**
 * A correction never overwrites: the old memory stays readable, marked
 * superseded and linked to its replacement, so "what did we agree before"
 * and "what holds now" are both answerable.
 */
export async function supersede(app: App, oldId: string, input: Omit<RememberInput, "spaceId" | "kind"> & { kind?: MemoryKind; reason?: string }): Promise<Memory> {
  const m = await tx(app.db, () => supersedeInTransaction(app, oldId, input));
  await app.emit({ type: "changed", entity: "memory", id: m.id, spaceId: m.spaceId });
  return m;
}

/** Same-space correction in the caller's transaction, preserving the original inheritance rules. */
export async function supersedeInTransaction(app: App, oldId: string, input: Omit<RememberInput, "spaceId" | "kind"> & { kind?: MemoryKind; reason?: string }): Promise<Memory> {
  const old = await getMemory(app, oldId);
  if (old.status !== "active") throw new HttpError(409, `记忆 ${oldId} 已不是当前有效状态（${old.status}），请先读取最新版本：${old.supersededBy ?? ""}`);
  const id = newId("m");
  const at = now();
  await run(
    app.db,
    "insert into memories(id,space_id,kind,subject,content,status,valid_from,supersedes,source_refs,created_by,created_at,updated_at,agent_profile,model,effort,run_id) values(?,?,?,?,?,'active',?,?,?,?,?,?,?,?,?,?)",
    id,
    old.spaceId,
    input.kind ?? old.kind,
    input.subject ?? old.subject,
    input.content,
    input.validFrom ?? at,
    oldId,
    JSON.stringify(input.sourceRefs ?? []),
    input.createdBy ?? "agent",
    at,
    at,
    input.agentProfile ?? null,
    input.model ?? null,
    input.effort ?? null,
    input.runId ?? null,
  );
  // A correction keeps whose memory it was, its agent scope, tags and folder; the owner's own edits need no review.
  await run(app.db, "update memories set user_id = o.user_id, agent = o.agent, tags = o.tags, folder = o.folder from (select user_id, agent, tags, folder from memories where id = ?) o where memories.id = ?", oldId, id);
  if (input.createdBy === "user") await run(app.db, "update memories set reviewed_at = ?, review_verdict = 'keep', reviewed_by = 'user' where id = ?", at, id);
  await run(app.db, "update memories set status='superseded', valid_to=?, superseded_by=?, updated_at=? where id=?", input.validFrom ?? at, id, at, oldId);
  // …and its range: the person's own choice, else 仅私下 when the old version was or what corrects it is.
  if ((input.kind ?? old.kind) !== "preference") await run(app.db, "update memories set visibility = case when o.visibility_by is null and ? = 1 then 'private' else o.visibility end, visibility_by = o.visibility_by, visibility_at = o.visibility_at from (select visibility, visibility_by, visibility_at from memories where id = ?) o where memories.id = ?",
    Number(await writtenPrivate(app, old.spaceId, input.sourceRefs ?? [], input.runId)), oldId, id);
  await run(app.db, "update memories set asks=? where id=?", JSON.stringify(cleanAsks(input.asks ?? old.asks, input.subject ?? old.subject, 5)), id);
  await reindexMemory(app, id);
  await anchorHolder(app, `mem:${id}`);
  return getMemory(app, id);
}

async function applyRetraction(app: App, id: string, reason: string) {
  const at = now();
  const result = await run(app.db, "update memories set status='retracted', valid_to=?, updated_at=?, content = content || ? where id=? and status='active'",
    at, at, reason ? `\n（撤回原因：${reason}）` : "", id);
  return { changed: result.changes, memory: await getMemory(app, id) };
}

export async function retract(app: App, id: string, reason = "") {
  const { changed, memory } = await applyRetraction(app, id, reason);
  if (changed) await app.emit({ type: "changed", entity: "memory", id, spaceId: memory.spaceId });
  return memory;
}

/** Retraction without dispatching an event before the caller's transaction finishes. */
export async function retractInTransaction(app: App, id: string, reason = "") {
  return (await applyRetraction(app, id, reason)).memory;
}

export function cleanTags(tags?: string[]) {
  return [...new Set((tags ?? []).map((t) => t.trim().replace(/^#/, "")).filter(Boolean))].slice(0, 12);
}

export async function updateMemoryText(app: App, id: string, patch: { content?: string; subject?: string; kind?: MemoryKind; tags?: string[]; asks?: string[] }) {
  const m = await getMemory(app, id);
  await run(
    app.db,
    "update memories set content=?, subject=?, kind=?, tags=?, asks=?, updated_at=?, created_by='user', reviewed_at=?, review_verdict='keep', reviewed_by='user', embedding=null where id=?",
    patch.content ?? m.content,
    patch.subject ?? m.subject,
    patch.kind ?? m.kind,
    JSON.stringify(patch.tags ? cleanTags(patch.tags) : (m.tags ?? [])),
    JSON.stringify(cleanAsks(patch.asks ?? m.asks, patch.subject ?? m.subject, 5)),
    now(),
    now(),
    id,
  );
  if ((patch.kind ?? m.kind) === "preference" && m.visibility) await run(app.db, "update memories set visibility='space', visibility_by=null, visibility_at=? where id=?", now(), id);
  await reindexMemory(app, id);
  await anchorHolder(app, `mem:${id}`);
  await app.emit({ type: "changed", entity: "memory", id, spaceId: m.spaceId });
  return getMemory(app, id);
}

/** Retrieval metadata leaves the version, review verdict and body vector intact. */
export async function addMemoryAsks(app: App, id: string, asks: string[]) {
  const m = await getMemory(app, id);
  return replaceMemoryAsks(app, id, [...(m.asks ?? []), ...asks]);
}

/** Replace questions without editing or creating a version of the memory itself. */
export async function replaceMemoryAsks(app: App, id: string, asks: string[]) {
  const m = await getMemory(app, id);
  const merged = cleanAsks(asks, m.subject, 5);
  if (JSON.stringify(merged) === JSON.stringify(m.asks ?? [])) return m;
  await run(app.db, "update memories set asks=?, updated_at=? where id=?", JSON.stringify(merged), now(), id);
  await reindexMemory(app, id);
  await app.emit({ type: "changed", entity: "memory", id, spaceId: m.spaceId });
  return getMemory(app, id);
}

/** `viewer`: who the list is given to (仅私下 ones only to their own person, src/kernel/identity/visibility/private.ts); left out by upkeep that shows it to nobody. */
export async function listMemories(app: App, opts: { viewer?: string | readonly string[]; ids?: string[]; spaceId?: string; /** only these spaces (what someone other than the owner can read) */ spaceIds?: string[]; status?: string; kind?: string; subject?: string; tag?: string; /** that folder and everything under it; null = not filed */ folder?: string | null; agent?: string | readonly string[] | null; /** "visible" (default): shared + that spec; "own": that spec only */ agentScope?: "own" | "visible"; review?: "pending" | "keep" | "rewrite" | "retract"; limit?: number; offset?: number }) {
  const where: string[] = [];
  const params: string[] = [];
  if (opts.ids) {
    if (!opts.ids.length) return [];
    where.push(`id in (${opts.ids.map(() => "?").join(",")})`);
    params.push(...opts.ids);
  }
  if (opts.viewer) {
    const own = await privateFilterFor(app, typeof opts.viewer === "string" ? [opts.viewer] : opts.viewer, "memories");
    where.push(own.sql);
    params.push(...own.params);
  }
  if (opts.folder === null) where.push("folder = ''");
  else if (opts.folder) where.push("(folder = ? or folder like ? escape '\\')"), params.push(opts.folder, opts.folder.replace(/[\\%_]/g, "\\$&") + "/%");
  if (opts.tag) where.push("exists (select 1 from json_each(memories.tags) where value = ?)"), params.push(opts.tag);
  // agent: a spec name, or several; null = shared only; undefined = everything.
  // agentScope="own" narrows a named agent to its own memories (the spec page).
  if (opts.agent === null) where.push("agent is null");
  else if (opts.agent) {
    const names = [opts.agent].flat(), own = `agent in (${names.map(() => "?").join(",")})`;
    where.push(opts.agentScope === "own" ? own : `(agent is null or ${own})`);
    params.push(...names);
  }
  if (opts.review === "pending") where.push("reviewed_at is null and created_by = 'agent'");
  else if (opts.review) where.push("review_verdict = ?"), params.push(opts.review);
  if (opts.spaceId) where.push("space_id = ?"), params.push(opts.spaceId);
  if (opts.spaceIds) where.push(opts.spaceIds.length ? `space_id in (${opts.spaceIds.map(() => "?").join(",")})` : "0"), params.push(...opts.spaceIds);
  if (opts.status && opts.status !== "all") where.push("status = ?"), params.push(opts.status);
  if (opts.kind) where.push("kind = ?"), params.push(opts.kind);
  if (opts.subject) where.push("subject like ?"), params.push(`%${opts.subject}%`);
  return (await all<Row>(app.db, `select * from memories ${where.length ? "where " + where.join(" and ") : ""} order by updated_at desc, id desc limit ? offset ?`, ...params, opts.limit ?? 200, opts.offset ?? 0)).map(toMemory);
}

/** The full chain of versions that a memory belongs to, oldest first; for `viewer`, without the ones kept from them (仅私下). */
export async function memoryHistory(app: App, id: string, viewer?: string | readonly string[]): Promise<Memory[]> {
  // A pull can bring in a second correction of the same predecessor. Walk both ways from
  // the requested row: going back to the root and following its latest link can take the other branch.
  const current = await getMemory(app, id);
  const seen = new Set([id]);
  const walk = async (link: "supersedes" | "supersededBy") => {
    const out: Memory[] = [];
    for (let next = current[link]; next && !seen.has(next);) {
      const row = await one<Row>(app.db, "select * from memories where id = ? and space_id = ?", next, current.spaceId);
      if (!row) break;
      seen.add(next);
      const m = toMemory(row);
      out.push(m);
      next = m[link];
    }
    return out;
  };
  const chain = [...(await walk("supersedes")).reverse(), current, ...await walk("supersededBy")];
  const hidden = viewer ? await hiddenPrivateFor(app, typeof viewer === "string" ? [viewer] : viewer, "memory", chain.map(m => m.id)) : null;
  return hidden?.size ? chain.filter(m => !hidden.has(m.id)) : chain;
}

/** Tags of active memories in one space, in these spaces, or everywhere, as `viewer` may see them. */
export async function memoryTags(app: App, spaceId?: string, spaceIds?: string[], viewer?: string) {
  const spaces = spaceId ? [spaceId] : spaceIds;
  const own = viewer ? await privateFilter(app, viewer, "memories") : { sql: "1=1", params: [] };
  return all<{ tag: string; n: number }>(
    app.db,
    `select j.value tag, count(*) n from memories, json_each(memories.tags) j where status = 'active' ${spaces ? `and space_id in (${spaces.map(() => "?").join(",") || "null"})` : ""} and ${own.sql} group by j.value order by n desc limit 100`,
    ...(spaces ?? []),
    ...own.params,
  );
}

export async function memorySubjects(app: App, spaceId?: string) {
  return all<{ subject: string; n: number }>(
    app.db,
    `select subject, count(*) n from memories where status = 'active' ${spaceId ? "and space_id = ?" : ""} and subject != '' group by subject order by n desc limit 200`,
    ...(spaceId ? [spaceId] : []),
  );
}
