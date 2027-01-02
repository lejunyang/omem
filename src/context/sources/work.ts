import { spacePredicate } from "../../kernel/identity/permissions.ts";
import { spacesWithCapabilityFor } from "../../kernel/identity/visibility/readers.ts";
import { restrictedSourceFilter } from "../../kernel/identity/visibility.ts";
import type { App } from "../../core/app.ts";
import { all, one, run, tx, withinTx } from "../../core/db.ts";
import { getSpace } from "../../core/spaces.ts";
import { vectorIndex } from "../search/vectors/vectors.ts";
import { reindexSourceRows } from "../search/rows/materials.ts";
import { HttpError, json, now, sameJson, sha256 } from "../../core/util.ts";
import { catalogSourceChanged } from "./catalog.ts";
import { moveFindings } from "./rows/findings.ts";
import { deleteSource, findSourceByUri, getSource, purgeSource, sourceText, upsertSource, type Source } from "./store.ts";
import { checkDefinitionWrite, isCatalogPath, isDefinitionPath } from "../metrics/definitions.ts";
import * as definitionWiki from "../wiki/records/definitions.ts";
import { removeDefinition } from "../wiki/records/files.ts";
import { requireOpenClass } from "../../kernel/modules/context-classes.ts";

/**
 * For the shared write_file and move_file: a work file of a subclass that is off (a data definition, a 关注's
 * lessons… src/kernel/modules/context-classes.ts) is not written, moved in or out, nor tied to a line while lines
 * are off, so those tools cannot reach it under another name. The message says which kind is off and why.
 * The owners' own writers (and background moves) keep calling writeWorkFile / moveWorkFile directly.
 */
export async function requireOpenWork(app: App, uri: string, links?: WorkLinks) {
  requireOpenClass("sources", { kind: "work", uri }, `写工作文件 ${uri.slice(5)}`);
  const item = links?.item ? await one<{ kind: string }>(app.db, "select kind from items where id = ?", links.item) : undefined;
  if (item) requireOpenClass("items", item, `把工作文件挂到 ${links!.item}`);
}

/**
 * Working files: originals an agent writes while it works — the current results of a long task
 * (which chats were scanned, what was found so far), or a report built up day by day by a
 * scheduled rule. Stored as sources (kind "work", uri "work/<path>") so they can be searched,
 * read and cited like anything else; not ingested into memories (they are already derived).
 * A file may be tied to an item or a rule, and may expire: an expired file leaves a tombstone.
 */
export type WorkLinks = { item?: string; rule?: string };
/**
 * `process`: a process record (明细、清单、导出、逐日采集、排查中间稿), kept and citable, not searched.
 * `keep`: its writer asked to keep it (expires never), so the default expiry of process records does not apply.
 */
export type WorkMeta = { definition?: import("../metrics/definition/review.ts").CheckedDefinition; expiresAt?: string | null; autoExpiry?: boolean; links?: WorkLinks; runId?: string | null; writes?: number; process?: boolean; keep?: boolean };

const MAX = 400_000;
const DAY = 86400_000;

/**
 * Work files are of two sorts. Results (reports, plans, catalogs, data definitions: what someone will come
 * to look up) are searched like any original. Process records (the details of one lookup, a list of what
 * was scanned, an export, a day's collection log, an investigation's scratch) are kept, open by id and
 * path and can be cited, but stay out of ordinary search (`search`, recall's sources, the context a
 * conversation brings along): they are filed at the attention level "ignore", set by `rule` so the
 * owner's or a member's own choice stands, and expire PROCESS_DAYS after their last write unless cited.
 * Whoever writes the file says which it is; without that, the path decides, conservatively: the data
 * lookup and collection folders, and large files named by a date (a day's log), are process records.
 */
export const PROCESS_DAYS = 30;
export const PROCESS_REASON = "过程记录：只留存，能按 id 和路径打开、能被引用，不进普通检索";
const BIG = 50_000;
const DATED = /(\d{4}-\d{2}-\d{2}|\d{8}|\d{4}-W\d{2})/;
export function processByDefault(path: string, size: number) {
  const p = path.replace(/^work\//, "");
  if (["数据/查数/", "数据/采集/"].some((d) => p.startsWith(d))) return true;
  return size > BIG && DATED.test(p.split("/").pop() ?? "");
}

/** Whether a work file is cited from somewhere that keeps it (a page, an answer, a memory, a data definition) or tied to an open item. */
export async function workFileHeld(app: App, id: string, meta: WorkMeta) {
  if (await one(app.db, "select 1 from page_cites where source_id = ? limit 1", id) || await one(app.db, "select 1 from source_cites where source_id = ? limit 1", id)) return true;
  if (await one(app.db, "select 1 from memories where status = 'active' and instr(source_refs, ?) > 0 limit 1", `src:${id}`)) return true;
  if (await one(app.db, "select 1 from sources where kind = 'work' and deleted_at is null and uri like 'work/数据/口径/%' and instr(text, ?) > 0 limit 1", `src:${id}`)) return true;
  return !!meta.links?.item && !!await one(app.db, "select 1 from items where id = ? and status not in ('done','cancelled','expired')", meta.links.item);
}

/** File (or unfile) a work file as a process record: its level and expiry, the owner's or a member's own level left alone. */
async function fileAsProcess(app: App, id: string, process: boolean) {
  const r = await one<{ attention: string | null; attention_by: string | null }>(app.db, "select attention, attention_by from sources where id = ?", id);
  if (!r || (r.attention_by && r.attention_by !== "rule")) return;
  if (process && (r.attention !== "ignore" || r.attention_by !== "rule"))
    await run(app.db, "update sources set attention = 'ignore', attention_by = 'rule', attention_at = ?, attention_reason = ? where id = ?", now(), PROCESS_REASON, id);
  else if (!process && r.attention_by === "rule")
    await run(app.db, "update sources set attention = null, attention_by = null, attention_at = ?, attention_reason = '' where id = ?", now(), id);
}

export function workUri(path: string) {
  const clean = path
    .replace(/\\/g, "/")
    .split("/")
    .map((p) => p.trim())
    .filter((p) => p && p !== "." && p !== "..")
    .join("/")
    .replace(/^work\//, "");
  if (!clean) throw new HttpError(400, "工作文件需要路径，如 oncall/群清单 或 weekly/2026-W43");
  return `work/${clean}`;
}

/** "30d", "12h", a date or ISO time; null/"never" = keep. */
export function expiryFrom(keep: string | number | null | undefined, from = Date.now()): string | null | undefined {
  if (keep === undefined) return undefined;
  if (keep === null || keep === "never" || keep === 0) return null;
  if (typeof keep === "number") return new Date(from + keep * 86400_000).toISOString();
  const m = /^(\d+(?:\.\d+)?)\s*([dhw])$/i.exec(keep.trim());
  if (m) return new Date(from + Number(m[1]) * { d: 86400_000, h: 3600_000, w: 7 * 86400_000 }[m[2].toLowerCase() as "d" | "h" | "w"]).toISOString();
  const t = Date.parse(keep);
  if (Number.isNaN(t)) throw new HttpError(400, `看不懂过期时间：${keep}（用 30d、12h、2w、日期或 never）`);
  return new Date(t).toISOString();
}

export type WorkGuard = { id: string; hash: string; writes: number };
type WorkInput = {
  spaceId: string; path: string; title?: string; text: string; mode?: "replace" | "append";
  expires?: string | number | null; links?: WorkLinks; runId?: string | null; process?: boolean;
  /** Omitted for new files or an atomic append. A replacement always names its base. */
  base?: string | null;
  /** Authenticated readers of the writing turn. Not provided by the model. */
  readers?: readonly string[];
  /** 当前运行可读的原件范围。关联空间不自动授予权限。 */
  evidenceSpaces?: readonly string[] | null;
  /** 本机同步时由宿主核对的 Markdown 修订，不是工具参数。 */
  definitionDiskBase?: string;
  product?: import("./products/manifest.ts").ProductInput;
};

const guardOf = (s: Pick<Source, "id" | "hash" | "meta">): WorkGuard =>
  ({ id: s.id, hash: s.hash, writes: (s.meta as WorkMeta).writes ?? 0 });

const version = (spaceId: string, uri: string, g: WorkGuard) =>
  "w" + sha256(JSON.stringify([spaceId, uri, g.id, g.hash, g.writes])).slice(0, 32);

/** Use the revision of the same snapshot that supplied the text. It conveys no authority. */
export const workRevision = (s: Source) => version(s.spaceId, s.uri, guardOf(s));

export async function workBase(app: App, spaceId: string, path: string) {
  const s = await findSourceByUri(app, spaceId, workUri(path));
  return s && !s.deletedAt && s.kind === "work" ? workRevision(s) : null;
}

/** Used by promotion plans to bind the undo to the new incarnation of a deleted file. */
export async function deletedWorkWrites(app: App, spaceId: string, path: string) {
  const s = await findSourceByUri(app, spaceId, workUri(path));
  return s?.deletedAt && s.kind === "work" ? guardOf(s).writes : 0;
}

export function checkWorkBase(s: Source | null, mode?: "replace" | "append", base?: string | null) {
  if (s && s.kind !== "work") throw new HttpError(409, "该路径不能写工作文件，请另选路径");
  if (mode === "append" && !base) return;
  const current = s && !s.deletedAt ? workRevision(s) : null;
  if (current !== (base ?? null)) throw new HttpError(409, "工作文件正文已变化或缺少基准。请用 read_source 重读当前文件，合并改动后把修订传给 base。文件已移走或删除时先核对去向。");
}

/** Serialize the comparison and the write, including first creation, appends and metadata-only edits. */
export async function writeWorkFile(app: App, input: WorkInput) {
  return isDefinitionPath(input.path) ? tx(app.db, () => writeCurrent(app, input)) : withinTx(app.db, () => writeCurrent(app, input));
}

/** A retried background export may recover its own completed insert. A different file, including a tombstone, wins. */
export async function createWorkFileOnce(app: App, input: Omit<WorkInput, "base" | "mode">) {
  return withinTx(app.db, async () => {
    const existing = await findSourceByUri(app, input.spaceId, workUri(input.path));
    if (!existing) return (await writeCurrent(app, input)).id;
    return !existing.deletedAt && existing.kind === "work" && existing.meta.runId === input.runId &&
      existing.hash === sha256(input.text.replace(/\r\n?/g, "\n").trimEnd()) ? existing.id : null;
  });
}

async function writeCurrent(app: App, input: WorkInput) {
  const uri = workUri(input.path);
  const prev = await findSourceByUri(app, input.spaceId, uri);
  checkWorkBase(prev, input.mode, input.base);
  const alive = prev && !prev.deletedAt ? prev : undefined;
  const meta = (alive?.meta ?? {}) as WorkMeta;
  const before = (input.mode === "append" || isDefinitionPath(uri)) && alive ? await sourceText(app, alive.id) : "";
  const body = input.text.replace(/\r\n?/g, "\n").trimEnd();
  let text = input.mode === "append" && before ? `${before.trimEnd()}\n\n${body}` : body;
  const wiki = isDefinitionPath(uri) ? definitionWiki : null;
  const spaces = input.evidenceSpaces === undefined && input.runId ? [input.spaceId] : input.evidenceSpaces;
  if (wiki) {
    await wiki.checkDefinitionHome(app, input.spaceId);
    text = await wiki.definitionEvidence(app, input.spaceId, text, input.readers ?? [], spaces);
  }
  if (text.length > MAX) throw new HttpError(400, `工作文件太长（${text.length} 字，上限 ${MAX}）：整理精简，或按时间拆成几个文件`);
  await checkDefinitionWrite(app, input.spaceId, uri.slice(5), text, input.mode);
  const review = isDefinitionPath(uri) ? await (await import("../metrics/definition/review.ts")).prepareDefinition(app, {
    path: uri, space: input.spaceId, spaces, self: alive?.id, base: input.base ?? null, readers: input.readers ?? [],
    before, text, prior: meta.definition,
  }) : undefined;
  // A data definition or the catalog is what others look up: never a process record.
  const looked = isDefinitionPath(uri) || isCatalogPath(uri);
  const process = !looked && (input.process ?? meta.process ?? processByDefault(uri, text.length));
  const { prepareProduct, saveProduct } = await import("./products/store.ts");
  const report = await prepareProduct(app, { uri, space: input.spaceId, before: alive, readers: input.readers, evidenceSpaces: spaces,
    value: input.product, process, base: input.base });
  const keep = !!wiki || (input.expires === null || input.expires === "never" || input.expires === 0 ? true : input.expires !== undefined ? false : !!meta.keep);
  // A process record expires PROCESS_DAYS after its last write unless its writer said otherwise.
  const given = expiryFrom(input.expires);
  const autoExpiry = process && given === undefined && !keep && (!meta.expiresAt || !!meta.autoExpiry);
  const defaulted = autoExpiry ? new Date(Math.max(Date.now() + PROCESS_DAYS * DAY, Date.parse(meta.expiresAt ?? "") || 0)).toISOString() : undefined;
  const expiresAt = wiki ? null : given !== undefined ? given : defaulted !== undefined ? defaulted : (meta.expiresAt ?? null);
  const links = { ...(meta.links ?? {}), ...Object.fromEntries(Object.entries(input.links ?? {}).filter(([, v]) => v)) };
  const title = input.title?.trim() || alive?.title || uri.split("/").pop()!;
  // A tombstone may keep the same source id. Do not reuse a revision or restore any of its other metadata.
  const writes = (prev ? guardOf(prev).writes : 0) + 1;
  const next = { ...meta, expiresAt, autoExpiry, links, runId: input.runId ?? meta.runId ?? null, writes, process, keep,
    ...(review && { definition: alive && before === text && meta.definition ? meta.definition : review.receipt }) };
  const r = await upsertSource(app, {
    spaceId: input.spaceId,
    kind: "work",
    uri,
    title,
    mime: "text/markdown",
    text,
    meta: next,
  }, wiki ? { definitionIndex: true } : undefined);
  // upsertSource skips a matching body/title. Explicit changes to expiry, links or classification still count.
  const metadataChanged = report.changed || !sameJson([meta.expiresAt ?? null, meta.links ?? {}, !!meta.process, !!meta.keep], [expiresAt, links, process, keep]);
  if (r.status === "unchanged" && alive && metadataChanged) {
    await run(app.db, "update sources set meta=?, updated_at=? where id=?", JSON.stringify(next), now(), r.id);
  }
  await fileAsProcess(app, r.id, process);
  const saved = await getSource(app, r.id);
  if (wiki && saved.visibility === "space") {
    const publish = await wiki.definitionPublisher(app, input.spaceId, spaces, input.readers);
    await wiki.saveDefinition(app, { source: saved, priorHash: alive?.hash, publication: await publish(text), diskBase: input.definitionDiskBase });
  }
  if (!alive || r.status !== "unchanged" || metadataChanged) await saveProduct(app, saved, report, !alive, input.runId ?? null);
  const revision = workRevision(saved);
  return { ...r, revision, productChanged: report.changed, uri, created: !alive, expiresAt, lines: text.split("\n").length, process, ...(review && { coverage: review.coverage }) };
}

/** Content revision used by a proposal and its undo. */
export async function workGuard(app: App, id: string): Promise<WorkGuard> {
  const s = await getSource(app, id);
  if (s.kind !== "work" || s.deletedAt) throw new HttpError(409, "工作文件已删除或不再是工作文件");
  return guardOf(s);
}

export async function replaceWorkFile(app: App, input: {
  spaceId: string; path: string; title?: string; text: string; expected: WorkGuard | null;
}) {
  const { expected, ...file } = input;
  return writeWorkFile(app, { ...file, base: expected ? version(input.spaceId, workUri(input.path), expected) : null });
}

/** Undo only the adopted revision in its target; null before means a newly created file. */
export async function undoWorkFile(app: App, input: {
  spaceId: string; path: string; expected: WorkGuard; before: { title: string; text: string } | null;
}) {
  return withinTx(app.db, async () => {
    const s = await getSource(app, input.expected.id);
    if (s.id !== input.expected.id || s.kind !== "work" || s.deletedAt || workRevision(s) !== version(input.spaceId, workUri(input.path), input.expected))
      throw new HttpError(409, "晋升成果已被修改，不能撤销。请处理目标空间的最新版本");
    if (input.before) return replaceWorkFile(app, { ...input.before, spaceId: input.spaceId, path: input.path, expected: input.expected });
    await deleteSource(app, s.id);
  });
}

export type WorkFile = { id: string; spaceId: string; uri: string; title: string; updatedAt: string; expiresAt: string | null; links: WorkLinks; lines: number };

/** Live working files tied to an item or a rule (or all of them in some spaces). */
export async function listWorkFiles(app: App, opts: { item?: string; rule?: string; spaces?: string[] | null; userId?: string | readonly string[]; limit?: number } = {}): Promise<WorkFile[]> {
  const where = ["kind = 'work'", "deleted_at is null"];
  const params: string[] = [];
  if (opts.userId) {
    const readers = typeof opts.userId === "string" ? [opts.userId] : opts.userId;
    if (readers.length !== 1) {
      const allowed = spacePredicate(await spacesWithCapabilityFor(app, readers, "sources.view"));
      where.push(allowed.sql); params.push(...allowed.params);
    }
    for (const reader of readers) {
      const filter = await restrictedSourceFilter(app, reader);
      where.push(filter.sql); params.push(...filter.params);
    }
  }
  if (opts.item) where.push("json_extract(meta, '$.links.item') = ?"), params.push(opts.item);
  if (opts.rule) where.push("json_extract(meta, '$.links.rule') = ?"), params.push(opts.rule);
  if (opts.spaces) where.push(`space_id in (${opts.spaces.map(() => "?").join(",") || "''"})`), params.push(...opts.spaces);
  return (await all<{ id: string; space_id: string; uri: string; title: string; updated_at: string; meta: string; n: number }>(
    app.db,
    `select id, space_id, uri, title, updated_at, meta, length(text) - length(replace(text, char(10), '')) + 1 n from sources where ${where.join(" and ")} order by updated_at desc limit ?`,
    ...params,
    opts.limit ?? 50,
  )).map((r) => {
    const m = json(r.meta, {}) as WorkMeta;
    return { id: r.id, spaceId: r.space_id, uri: r.uri, title: r.title, updatedAt: r.updated_at, expiresAt: m.expiresAt ?? null, links: m.links ?? {}, lines: r.n };
  });
}

/**
 * Move a working file to another space, keeping its id (citations and `src:` references stay valid).
 * Used when the rule it belongs to changes space, or when the owner files it elsewhere by hand.
 */
/**
 * Move a working file to another space, to another path, or both. The id stays, so `src:` citations still
 * open it; the old place is not kept (a file's path is where it is filed, not part of what it says).
 */
export async function moveWorkFile(app: App, id: string, target: string, reason: string, mode: "manual" | "follow" = "manual",
  path?: string, scope: Pick<WorkInput, "readers" | "evidenceSpaces"> = {}) {
  const s = await getSource(app, id);
  if (s.kind !== "work") throw new HttpError(400, "不是工作文件");
  if (s.deletedAt) throw new HttpError(409, "材料已删除");
  if ((await getSpace(app, target)).kind === "worktree") throw new HttpError(400, "不能放进临时工作区");
  const uri = path ? workUri(path) : s.uri;
  if (s.spaceId === target && uri === s.uri) return s;
  const oldName = s.uri.split("/").pop() ?? "";
  await tx(app.db, async () => {
    const current = await getSource(app, id);
    if (current.deletedAt || workRevision(current) !== workRevision(s)) throw new HttpError(409, "原文件已变化，请重新核实");
    const there = await one<{ id: string; deleted_at: string | null }>(app.db, "select id, deleted_at from sources where space_id = ? and uri = ? and id != ?", target, uri, id);
    if (there && !there.deleted_at) throw new HttpError(409, `目标空间已有同路径的工作文件：${uri}`);
    const fromDefinition = isDefinitionPath(s.uri), targetDefinition = isDefinitionPath(uri);
    if (fromDefinition && target !== s.spaceId && (await getSpace(app, s.spaceId)).kind === "personal"
        && (await getSpace(app, target)).kind !== "personal")
      throw new HttpError(409, "原文包含个人空间的工作记录。请用口径晋升核对团队能读的依据和公开范围。");
    if (targetDefinition) {
      await definitionWiki.checkDefinitionHome(app, target);
      const body = await sourceText(app, id);
      await checkDefinitionWrite(app, target, uri, body, "replace", current);
      if (fromDefinition && target !== s.spaceId) {
        const { definitionAudience } = await import("../metrics/definition/scope.ts");
        const { evidenceState } = await import("../metrics/definition/review.ts");
        const readers = await definitionAudience(app, target, scope.readers ?? []);
        const proof = await evidenceState(app, { ...current, spaceId: target }, body, readers, scope.evidenceSpaces);
        if (proof.invalid.size) throw new HttpError(409, "目标空间无法核实这份口径的依据，请先核对关联、权限和原件");
      }
    }
    // The destination tombstone makes way only after all checks pass.
    if (there) await purgeSource(app, there.id);
    await run(app.db, "update sources set space_id = ?, uri = ?, title = case when title = ? then ? else title end where id = ?", target, uri, oldName, uri.split("/").pop() ?? oldName, id);
    await run(app.db, "update chunks set space_id = ? where source_id = ?", target, id);
    await reindexSourceRows(app, id);
    await moveFindings(app, id, target);
    if (fromDefinition) await removeDefinition(app, id);
    if (targetDefinition && current.visibility === "space") {
      const publish = await definitionWiki.definitionPublisher(app, target, scope.evidenceSpaces, scope.readers);
      await definitionWiki.saveDefinition(app, { source: await getSource(app, id), publication: await publish(await sourceText(app, id)) });
    }
    await run(app.db, "insert into source_moves(source_id, from_space, to_space, reason, at, mode) values(?,?,?,?,?,?)", id, s.spaceId, target, uri === s.uri ? reason : `${reason}（${s.uri.slice(5)} → ${uri.slice(5)}）`, now(), mode);
  });
  vectorIndex().evict([s.spaceId, target]);
  await app.emit({ type: "changed", entity: "source", id, spaceId: target });
  return getSource(app, id);
}

/**
 * A rule moved to another space takes its working files along: its agent reads and writes in the
 * rule's space, and would not find what earlier firings left elsewhere. Returns what could not move.
 */
export async function moveRuleWorkFiles(app: App, ruleId: string, target: string) {
  const stuck: string[] = [];
  for (const f of await listWorkFiles(app, { rule: ruleId, limit: 500 })) {
    if (f.spaceId === target) continue;
    try {
      await moveWorkFile(app, f.id, target, "规则换了所属空间");
    } catch {
      stuck.push(f.uri);
    }
  }
  return stuck;
}

/** One line per file, for a task prompt or a tool result. */
export function workFileLines(files: WorkFile[]) {
  return files.map((f) => `- src:${f.id} ${f.uri}「${f.title}」${f.lines} 行，${f.updatedAt.slice(0, 16)} 更新${f.expiresAt ? `，${f.expiresAt.slice(0, 10)} 过期` : ""}`).join("\n");
}

/**
 * Expired working files become tombstones (heartbeat). A process record that a page, an answer, a memory
 * or a data definition cites, or that hangs on an open item, is kept instead: its expiry is lifted.
 */
export async function expireWorkFiles(app: App, at = now()) {
  const due = await all<{ id: string; meta: string }>(app.db, "select id, meta from sources where kind = 'work' and deleted_at is null and json_extract(meta, '$.expiresAt') is not null and json_extract(meta, '$.expiresAt') < ?", at);
  let n = 0;
  for (const r of due) {
    const meta = json<WorkMeta>(r.meta, {});
    if (meta.process && !meta.keep && await workFileHeld(app, r.id, meta)) {
      await run(app.db, "update sources set meta = json_set(meta, '$.expiresAt', null) where id = ?", r.id);
      continue;
    }
    await deleteSource(app, r.id);
    n++;
  }
  return n;
}

// ---- filing the work files already there ------------------------------------------------------

type Filed = { attention: string | null; attention_by: string | null; attention_reason: string | null; expiresAt: string | null; process: boolean | null };

/**
 * The work files already there, filed by the default above once: process records stop being searched and
 * get an expiry PROCESS_DAYS from now (from now, not from their last write: nothing disappears the day this
 * runs), unless something cites them. Only files nobody set a level for, and never twice. `apply: false`
 * says what it would do. Every change is written down (work_record_changes) so `undoWorkRecords` puts back
 * exactly what was there.
 */
export async function fileWorkRecords(app: App, opts: { apply?: boolean; at?: number } = {}) {
  const at = opts.at ?? Date.now();
  const rows = await all<{ id: string; uri: string; size: number; meta: string; attention: string | null; attention_by: string | null; attention_reason: string | null }>(app.db,
    "select id, uri, length(text) size, meta, attention, attention_by, attention_reason from sources where kind = 'work' and deleted_at is null");
  const out = { files: rows.length, process: 0, chars: 0, chunks: 0, held: 0, ownLevel: 0, already: 0, changed: 0 };
  const plan: { id: string; before: Filed; after: Filed }[] = [];
  for (const r of rows) {
    const meta = json<WorkMeta>(r.meta, {});
    if (isDefinitionPath(r.uri) || isCatalogPath(r.uri) || !(meta.process ?? processByDefault(r.uri, r.size))) continue;
    out.process++;
    out.chars += r.size;
    if (r.attention_by && r.attention_by !== "rule") { out.ownLevel++; continue; }
    if (meta.process && r.attention === "ignore") { out.already++; continue; }
    const held = await workFileHeld(app, r.id, meta);
    if (held) out.held++;
    const before: Filed = { attention: r.attention, attention_by: r.attention_by, attention_reason: r.attention_reason, expiresAt: meta.expiresAt ?? null, process: meta.process ?? null };
    const later = new Date(at + PROCESS_DAYS * DAY).toISOString();
    const expiresAt = meta.keep || held ? (meta.expiresAt ?? null) : meta.expiresAt && meta.expiresAt > later ? meta.expiresAt : later;
    plan.push({ id: r.id, before, after: { attention: "ignore", attention_by: "rule", attention_reason: PROCESS_REASON, expiresAt, process: true } });
  }
  out.chunks = plan.length ? (await one<{ n: number }>(app.db, "select count(*) n from chunks where source_id in (select value from json_each(?))", JSON.stringify(plan.map((p) => p.id))))?.n ?? 0 : 0;
  if (!opts.apply) return { ...out, changed: plan.length };
  const stamp = new Date(at).toISOString();
  await tx(app.db, async () => {
    for (const p of plan) {
      await run(app.db, "update sources set attention = ?, attention_by = ?, attention_at = ?, attention_reason = ?, meta = json_set(meta, '$.process', json('true'), '$.expiresAt', ?) where id = ?",
        p.after.attention, p.after.attention_by, stamp, p.after.attention_reason, p.after.expiresAt, p.id);
      await run(app.db, "insert into work_record_changes(source_id, at, before, after) values(?,?,?,?)", p.id, stamp, JSON.stringify(p.before), JSON.stringify(p.after));
    }
  });
  for (const p of plan) await catalogSourceChanged(app, p.id);
  if (plan.length) await app.emit({ type: "changed", entity: "source", id: plan[0].id });
  return { ...out, changed: plan.length };
}

const FILED_KEY = "work_records_filed";
/**
 * The filing above, once per data directory (the patrol's tick) after the owner started that part of the
 * backlog (wiki/distill.ts `startBacklog`): its result is kept under a kv key, so it does not run again;
 * `undoWorkRecords` puts it back, and the owner can run it again from the endpoint.
 */
export async function fileWorkRecordsOnce(app: App, started: boolean) {
  if (!started || await one(app.db, "select 1 from kv where key = ?", FILED_KEY)) return null;
  const r = await fileWorkRecords(app, { apply: true });
  await run(app.db, "insert or replace into kv(key, value) values(?, ?)", FILED_KEY, JSON.stringify({ ...r, at: now() }));
  return r;
}

/** Put back what `fileWorkRecords` changed (the files still there; one that already expired stays a tombstone). */
export async function undoWorkRecords(app: App) {
  const rows = await all<{ id: number; source_id: string; before: string }>(app.db, "select id, source_id, before from work_record_changes where undone_at is null order by id desc");
  let undone = 0;
  await tx(app.db, async () => {
    for (const r of rows) {
      const b = json<Filed>(r.before, { attention: null, attention_by: null, attention_reason: null, expiresAt: null, process: null });
      const done = await run(app.db, `update sources set attention = ?, attention_by = ?, attention_reason = ?, meta = json_set(meta, '$.expiresAt', ?, '$.process', json(?))
        where id = ? and deleted_at is null and attention_by is ? `, b.attention, b.attention_by, b.attention_reason ?? "", b.expiresAt, b.process === null ? "null" : String(b.process), r.source_id, "rule");
      undone += Number(done.changes);
      await run(app.db, "update work_record_changes set undone_at = ? where id = ?", now(), r.id);
    }
  });
  return { undone, rows: rows.length };
}
