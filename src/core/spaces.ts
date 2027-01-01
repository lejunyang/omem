import { seqFilter, seqFlatMap, seqSome } from "./seq.ts";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { z } from "zod";
import { browserSitesSchema } from "../loops/mocks/site-settings.ts";
import { modules } from "../kernel/modules/sync.ts";
import { moduleEnabled } from "../kernel/modules/switch.ts";
import type { App } from "./app.ts";
import { all, one, run, withinTx } from "./db.ts";
import { commitLibrary } from "./git.ts";
import { HttpError, json, now, slugify, sameJson } from "./util.ts";

/**
 * `worktree` spaces are temporary: the files a delegated coding run changed, indexed while its
 * worktree exists (src/loops/coding/branch/worktree-index.ts). They are left out of listings, jobs and sync.
 */
export type SpaceKind = "personal" | "project" | "repo" | "learning" | "topic" | "worktree";
/** How kinds read to people and agents. `topic` is the general-purpose kind. */
export const SPACE_KIND_LABELS: Record<SpaceKind, string> = { personal: "个人", project: "项目", repo: "代码仓库", learning: "学习", topic: "通用", worktree: "交办工作区" };
export const kindLabel = (k: string) => SPACE_KIND_LABELS[k as SpaceKind] ?? k;
export type Space = {
  id: string;
  name: string;
  kind: SpaceKind;
  description: string;
  rootPath: string | null;
  /** The business space a repository belongs to (searched, delegated and reviewed as part of it); null for the others. */
  parentId: string | null;
  /** A knowledge hierarchy, independent of repository membership and permissions. */
  businessParentId?: string | null;
  settings: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

type Row = { id: string; name: string; kind: string; description: string; root_path: string | null; parent_id: string | null; business_parent_id: string | null; settings: string; created_at: string; updated_at: string };
const toSpace = (r: Row): Space => ({
  id: r.id,
  name: r.name,
  kind: r.kind as SpaceKind,
  description: r.description,
  rootPath: r.root_path,
  parentId: r.parent_id ?? null,
  businessParentId: r.business_parent_id ?? null,
  settings: json(r.settings, {}),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export function spaceDir(app: App, id: string) {
  return join(app.libraryDir, id);
}

/** Spaces in order; temporary worktree spaces only when asked for. */
export async function listSpaces(app: App, opts: { worktrees?: boolean } = {}): Promise<Space[]> {
  return (await all<Row>(app.db, `select * from spaces ${opts.worktrees ? "" : "where kind != 'worktree'"} order by kind = 'personal' desc, updated_at desc`)).map(toSpace);
}

export async function getSpace(app: App, id: string): Promise<Space> {
  const r = await one<Row>(app.db, "select * from spaces where id = ?", id);
  if (!r) throw new HttpError(404, `空间不存在：${id}`);
  return toSpace(r);
}

export async function findSpace(app: App, id: string): Promise<Space | null> {
  const r = await one<Row>(app.db, "select * from spaces where id = ?", id);
  return r ? toSpace(r) : null;
}

const SPACE_GUIDE = (name: string, kind: SpaceKind, description: string) => `# ${name}

${description || "（在这里写这个空间的范围、用户和整理要求，Agent 每次工作前都会读它。）"}

- 类型：${kindLabel(kind)}
- 用户：
- 范围：
- 写作要求：
`;

export async function createSpace(
  app: App,
  input: { id?: string; name: string; kind?: SpaceKind; description?: string; rootPath?: string | null; parentId?: string | null },
  initialize?: (id: string) => Promise<void>,
): Promise<Space> {
  const id = slugify(input.id || input.name);
  if (id.startsWith("_")) throw new HttpError(400, "空间 id 不能以下划线开头（知识库保留给 Agent 档案和技能）");
  if (await findSpace(app, id)) throw new HttpError(409, `空间已存在：${id}`);
  const kind = input.kind ?? (input.rootPath ? "repo" : "topic");
  const rootPath = input.rootPath ? resolve(input.rootPath) : null;
  if (rootPath && !existsSync(rootPath)) throw new HttpError(400, `目录不存在：${rootPath}`);
  if (input.parentId) await checkSpaceParent(app, { id, name: input.name, kind, rootPath }, input.parentId);
  const at = now();
  const parent = input.parentId || null;
  await withinTx(app.db, async () => {
    await run(app.db,
      "insert into spaces(id,name,kind,description,root_path,settings,created_at,updated_at,parent_id,business_parent_id) values(?,?,?,?,?,?,?,?,?,?)",
      id, input.name, kind, input.description ?? "", rootPath, "{}", at, at,
      kind === "repo" ? parent : null, kind === "repo" ? null : parent);
    // Complete a directory split before publishing the space or creating any files.
    await initialize?.(id);
  });
  const dir = spaceDir(app, id);
  mkdirSync(join(dir, "wiki"), { recursive: true });
  const file = join(dir, "SPACE.md");
  if (!existsSync(file)) {
    writeFileSync(file, SPACE_GUIDE(input.name, kind, input.description ?? ""));
    commitLibrary(app.libraryDir, `space: create ${id}`, [`${id}/SPACE.md`]);
  }
  await app.emit({ type: "changed", entity: "space", id });
  if (input.parentId) await app.emit({ type: "changed", entity: "space", id: input.parentId });
  return getSpace(app, id);
}

/** A site can point to this repository or a repository under this business space. */
export async function siteRepository(app: App, space: Space, repoId?: string | null) {
  if (!repoId) return space.kind === "repo" ? space.id : null;
  const repo = await findSpace(app, repoId);
  if (repo?.kind !== "repo" || (repo.id !== space.id && repo.parentId !== space.id))
    throw new HttpError(400, "请选择这个空间的仓库");
  return repo.id;
}

export const previewMockSettingsSchema = z.strictObject({
  set: z.string().trim().min(1).max(80).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, "请输入 Mock 集 id"),
  param: z.string().trim().min(1).max(80).regex(/^[\w.~\-]+$/, "请输入 URL 查询参数名")
    .refine(param => param !== "t" && param !== "k", "t 和 k 是预览链接保留参数").optional(),
});

export async function updateSpace(app: App, id: string, patch: Partial<Pick<Space, "name" | "description" | "settings" | "rootPath">>) {
  const s = await getSpace(app, id);
  if (patch.settings && "sites" in patch.settings && !sameJson(patch.settings.sites, s.settings.sites)) {
    const parsed = browserSitesSchema.safeParse(patch.settings.sites);
    if (!parsed.success) throw new HttpError(400, `站点设置有误：${parsed.error.issues[0].message}`);
    for (const site of parsed.data) await siteRepository(app, s, site.repo);
    patch = { ...patch, settings: { ...patch.settings, sites: parsed.data } };
  }
  // A module's key of the settings (the design module's `uidesign`): checked and cleaned by the module
  // when its value changes; while the module is off, kept as it is and not to be changed.
  for (const m of modules()) {
    if (!m.spaceSettings || !patch.settings || sameJson(patch.settings[m.id], s.settings[m.id])) continue;
    if (!moduleEnabled(m.id)) throw new HttpError(400, `模块已关闭：${m.label}（${m.id}）的空间设置不能修改`);
    patch = { ...patch, settings: { ...patch.settings, [m.id]: m.spaceSettings.normalize(patch.settings[m.id], s.settings[m.id]) } };
  }
  await run(
    app.db,
    "update spaces set name=?, description=?, settings=?, root_path=?, updated_at=? where id=?",
    patch.name ?? s.name,
    patch.description ?? s.description,
    JSON.stringify(patch.settings ?? s.settings),
    patch.rootPath === undefined ? s.rootPath : patch.rootPath,
    now(),
    id,
  );
  await app.emit({ type: "changed", entity: "space", id });
  return getSpace(app, id);
}

/** The space whose linked directory contains `dir` (the innermost one), if any. */
export async function spaceForDir(app: App, dir: string): Promise<string | null> {
  const norm = (p: string) => {
    const r = resolve(p).replace(/\\/g, "/").replace(/\/$/, "");
    return process.platform === "win32" ? r.toLowerCase() : r;
  };
  const here = norm(dir);
  let best: { id: string; len: number } | null = null;
  for (const s of await listSpaces(app)) {
    if (!s.rootPath) continue;
    const root = norm(s.rootPath);
    if ((here === root || here.startsWith(root + "/")) && (!best || root.length > best.len)) best = { id: s.id, len: root.length };
  }
  return best?.id ?? null;
}

export async function ensurePersonalSpace(app: App) {
  if (!await findSpace(app, "personal"))
    await createSpace(app, { id: "personal", name: "个人", kind: "personal", description: "个人笔记、约定、聊天与日常事项。" });
}

// ---- relations between spaces --------------------------------------------------

/** `via` identifies a repository link or a business ancestor/descendant, separate from explicit relations. */
export type SpaceRelation = { space: string; name: string; kind: SpaceKind; note: string; origin: "owner" | "agent"; status: "active" | "rejected"; evidence: string; updatedAt: string; via?: "parent" | "child" | "ancestor" | "descendant" };
type RelRow = { space_a: string; space_b: string; note: string; origin: string; status: string; evidence: string; updated_at: string };
const pair = (a: string, b: string) => (a < b ? [a, b] : [b, a]);

type Branch = Pick<Row, "id" | "name" | "kind" | "parent_id" | "business_parent_id" | "updated_at">;

/** Walk only up and down from the starting node. Never descend from an ancestor or follow a lateral link. */
function knowledgeTree(nodes: Branch[]) {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const children = new Map<string, Branch[]>();
  for (const n of nodes) {
    const parent = n.parent_id ?? n.business_parent_id;
    if (!parent) continue;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent)!.push(n);
  }
  function relatives(id: string, up: boolean) {
    const seen = new Set([id]);
    const family: SpaceRelation[] = [];
    function add(n: Branch, via: NonNullable<SpaceRelation["via"]>, note: string) {
      seen.add(n.id);
      family.push({ space: n.id, name: n.name, kind: n.kind as SpaceKind, note, origin: "owner", status: "active", evidence: "", updatedAt: n.updated_at, via });
    }
    if (up) {
      let at = byId.get(id);
      while (at) {
        const p = byId.get(at.parent_id ?? at.business_parent_id ?? "");
        if (!p || seen.has(p.id)) break;
        if (at.parent_id) add(p, "parent", "它所属的业务空间");
        else add(p, "ancestor", "上级业务空间，可查公共约定");
        at = p;
      }
    }
    const queue = [id];
    for (const parent of queue) for (const c of children.get(parent) ?? []) {
      if (seen.has(c.id)) continue;
      if (c.parent_id && parent === id) add(c, "child", "它的代码仓库");
      else add(c, "descendant", c.parent_id ? "下级业务的代码仓库" : "下级业务空间");
      if (!c.parent_id) queue.push(c.id);
    }
    return family;
  }
  return { byId, relatives };
}
const treeRows = (app: App) => all<Branch>(app.db, "select id,name,kind,parent_id,business_parent_id,updated_at from spaces order by name");

/** Explicit knowledge queries include descendants. Do not use this for grants, guests or coding. */
export async function knowledgeFamily(app: App, id: string) {
  return [id, ...knowledgeTree(await treeRows(app)).relatives(id, false).map(r => r.space)];
}

export async function relatedSpaces(app: App, id: string, opts: { includeRejected?: boolean } = {}): Promise<SpaceRelation[]> {
  const rows = await all<RelRow>(app.db, `select * from space_relations where (space_a = ? or space_b = ?) ${opts.includeRejected ? "" : "and status = 'active'"} order by updated_at desc`, id, id);
  return relationsOf(id, knowledgeTree(await treeRows(app)), rows);
}

export async function relatedSpacesOfAll(app: App): Promise<Map<string, SpaceRelation[]>> {
  const tree = knowledgeTree(await treeRows(app));
  const rows = new Map<string, RelRow[]>();
  for (const r of await all<RelRow>(app.db, "select * from space_relations where status = 'active' order by updated_at desc"))
    for (const id of new Set([r.space_a, r.space_b])) rows.set(id, [...(rows.get(id) ?? []), r]);
  return new Map([...tree.byId.keys()].map(id => [id, relationsOf(id, tree, rows.get(id) ?? [])]));
}
function relationsOf(id: string, tree: ReturnType<typeof knowledgeTree>, rows: RelRow[]): SpaceRelation[] {
  const family = tree.relatives(id, true);
  return [...family, ...rows.flatMap((r) => {
    const other = tree.byId.get(r.space_a === id ? r.space_b : r.space_a);
    if (!other || family.some((f) => f.space === other.id)) return [];
    return [{ space: other.id, name: other.name, kind: other.kind as SpaceKind, note: r.note, origin: r.origin as SpaceRelation["origin"], status: r.status as SpaceRelation["status"], evidence: r.evidence, updatedAt: r.updated_at }];
  })];
}

// ---- repositories under a business space ---------------------------------------

/** The repositories that belong to a business space. */
export async function childSpaces(app: App, id: string): Promise<Space[]> {
  return (await all<Row>(app.db, "select * from spaces where parent_id = ? order by name", id)).map(toSpace);
}

/** A space with its repositories: what “this business” covers when searching, listing work or granting access. */
export async function spaceFamily(app: App, id: string): Promise<string[]> {
  return [id, ...(await all<{ id: string }>(app.db, "select id from spaces where parent_id = ? order by name", id)).map((r) => r.id)];
}

/** Where a space's work is filed: a repository's business space, else the space itself. */
export const businessOf = async (app: App, id: string) => (await findSpace(app, id))?.parentId ?? id;

/**
 * The business space a repository may go under. Entry points that clone or init a repository call
 * it before touching the disk; createSpace and setSpaceParent call it (via checkSpaceParent) before
 * writing anything.
 */
export async function repositoryParent(app: App, parent: string): Promise<Space> {
  const p = await getSpace(app, parent);
  if (p.kind === "repo" || p.kind === "worktree" || p.parentId) throw new HttpError(400, `${p.name} 不是业务空间，仓库只能挂到业务空间下`);
  // Every active member reads the library space, and with it any repository under it.
  if (p.id === app.config.members.librarySpace) throw new HttpError(400, `${p.name} 是全库对应的共享空间，全体成员都能读，仓库不能挂到它下面；要挂先在设置里把全库换成别的空间`);
  return p;
}

export const businessSpace = (s: Pick<Space, "kind" | "settings">) =>
  ["project", "topic", "learning"].includes(s.kind) && !s.settings.mirror;

async function checkSpaceParent(app: App, child: Pick<Space, "id" | "name" | "kind" | "rootPath"> & Partial<Pick<Space, "settings">>, parent: string) {
  if (parent === child.id) throw new HttpError(400, "不能挂到自己下面");
  if (child.kind === "repo") {
    if (!child.rootPath) throw new HttpError(400, "仓库还没有关联目录");
    return repositoryParent(app, parent);
  }
  const p = await getSpace(app, parent);
  if (!businessSpace({ kind: child.kind, settings: child.settings ?? {} }) || !businessSpace(p))
    throw new HttpError(400, "业务层级只支持项目、通用和学习空间，不能挂在代码仓库、个人空间或镜像下");
  if ((await knowledgeFamily(app, child.id)).includes(parent)) throw new HttpError(400, "不能挂到自己的下级空间，会形成循环");
  return p;
}

/** Repository membership and the business tree share the UI, never the permission path. */
export async function setSpaceParent(app: App, id: string, parent: string | null) {
  const old = await withinTx(app.db, async () => {
    const s = await getSpace(app, id);
    if (parent) await checkSpaceParent(app, s, parent);
    if (s.kind === "repo") {
      if (parent) {
        const [x, y] = pair(s.id, parent);
        await run(app.db, "delete from space_relations where space_a = ? and space_b = ?", x, y);
      }
      await run(app.db, "update spaces set parent_id = ?, updated_at = ? where id = ?", parent, now(), id);
    } else {
      await run(app.db, "update spaces set business_parent_id = ?, updated_at = ? where id = ?", parent, now(), id);
    }
    return s.parentId ?? s.businessParentId;
  });
  for (const space of new Set([id, parent, old])) if (space) await app.emit({ type: "changed", entity: "space", id: space });
  return getSpace(app, id);
}

export const relatedIds = async (app: App, id: string) => (await relatedSpaces(app, id)).map((r) => r.space);

/**
 * Relate two spaces. The owner can always (re)relate; an agent cannot bring back a relation
 * the owner removed, and does not overwrite the owner's note.
 */
export async function relateSpaces(app: App, a: string, b: string, input: { note?: string; origin: "owner" | "agent"; evidence?: string }) {
  if (a === b) throw new HttpError(400, "不能把空间和自己关联");
  await getSpace(app, a);
  await getSpace(app, b);
  const [x, y] = pair(a, b);
  const old = await one<RelRow>(app.db, "select * from space_relations where space_a = ? and space_b = ?", x, y);
  if (old?.status === "rejected" && input.origin === "agent") throw new HttpError(409, `本人移除过 ${a} 与 ${b} 的关联，不再自动加回`);
  // An agent confirming the owner's relation keeps the owner's note and origin.
  const keepOwner = old?.status === "active" && old.origin === "owner" && input.origin === "agent";
  const note = keepOwner ? old.note : input.note?.trim() || old?.note || "";
  const origin = keepOwner ? "owner" : input.origin;
  const at = now();
  await run(
    app.db,
    `insert into space_relations(space_a,space_b,note,origin,status,evidence,created_at,updated_at) values(?,?,?,?,'active',?,?,?)
     on conflict(space_a,space_b) do update set note = excluded.note, origin = excluded.origin, status = 'active', evidence = case when excluded.evidence != '' then excluded.evidence else space_relations.evidence end, updated_at = excluded.updated_at`,
    x,
    y,
    note,
    origin,
    input.evidence ?? "",
    at,
    at,
  );
  await app.emit({ type: "changed", entity: "space", id: a });
  await app.emit({ type: "changed", entity: "space", id: b });
}

/** Remove a relation. The owner's removal is remembered so agents do not suggest it again. */
export async function unrelateSpaces(app: App, a: string, b: string, by: "owner" | "agent") {
  const [x, y] = pair(a, b);
  if (by === "owner")
    await run(
      app.db,
      `insert into space_relations(space_a,space_b,origin,status,created_at,updated_at) values(?,?,'owner','rejected',?,?)
       on conflict(space_a,space_b) do update set status = 'rejected', updated_at = excluded.updated_at`,
      x,
      y,
      now(),
      now(),
    );
  else await run(app.db, "delete from space_relations where space_a = ? and space_b = ? and origin = 'agent'", x, y);
  await app.emit({ type: "changed", entity: "space", id: a });
  await app.emit({ type: "changed", entity: "space", id: b });
}

/** Rows that say who may see a space or how it relates to others, and bookkeeping: they go with it. */
const SPACE_BOOKKEEPING = new Set(["source_addresses", "space_members", "change_log", "metrics", "vector_log", "page_reads", "page_helps", "git_commit_cursors", "pulled_repositories", "batch_results", "definition_files"]);
/** PostgreSQL's full-text rows go with the passage, page or memory they are of, and searches take the space from there. */
const TEXT_ROWS = /^(?:chunks|pages|memories|reqs)_(?:text|bm25|pg_textsearch)$/;
const CONTENT_LABEL: Record<string, string> = { sources: "材料", chunks: "材料切块", pages: "Wiki 页面", memories: "记忆", items: "事项", runs: "运行", conversations: "对话", rules: "规则", schedules: "定时任务", designs: "方案", req_nodes: "需求", repo_lessons: "仓库约定", plugin_records: "插件记录", symbols: "代码符号", code_refs: "代码引用" };

export async function spaceContentTables(app: App, includeBookkeeping = false) {
  return seqFilter((await all<{ name: string }>(app.db, "select name from sqlite_master where type = 'table'")).map(t => t.name), async t => (includeBookkeeping || !SPACE_BOOKKEEPING.has(t)) && !TEXT_ROWS.test(t) && (await all<{ name: string }>(app.db, `pragma table_info("${t.replace(/"/g, "")}")`)).some(c => c.name === "space_id"));
}

/** Resolve a bookmark before checking access to the space where the page now lives. */
export async function mergedPage(app: App, space: string, slug: string) {
  let target: { space: string; slug: string } | null = null;
  slug = slug.replace(/\.md$/, "").replace(/^\/+|\/+$/g, "");
  for (;;) {
    const row = await one<{ value: string }>(app.db, "select value from kv where key = ? and not exists (select 1 from spaces where id = ?)", `merged-page/${space}/${slug}`, space);
    if (!row) return target;
    target = JSON.parse(row.value) as { space: string; slug: string };
    ({ space, slug } = target);
  }
}
const quotedTable = (t: string) => `"${t.replaceAll('"', '""')}"`;

/** What a space still holds (table → rows), apart from its members and bookkeeping. */
export async function spaceContent(app: App, id: string): Promise<{ table: string; label: string; count: number }[]> {
  const tables = await spaceContentTables(app);
  if (!tables.length) return [];
  // Both chunk populations have a space index; a plain count cannot use either partial index.
  const sql = tables.map(t => t === "chunks"
    ? `select 'chunks' as "table", (select count(*) from chunks where space_id = ? and embedding is not null) + (select count(*) from chunks where space_id = ? and embedding is null) as n`
    : `select '${t.replaceAll("'", "''")}' as "table", count(*) as n from ${quotedTable(t)} where space_id = ?`).join(" union all ");
  // Imported here: spaces.ts loads early, and the read process pulls in the search and agent modules.
  const { readProcess } = await import("../context/search/read-process.ts");
  const rows = await readProcess(app).request<{ table: string; n: number }[]>({ op: "sql", stage: "space-content", sql,
    params: tables.flatMap(t => t === "chunks" ? [id, id] : [id]),
  }, 60_000);
  const shelved = shelvedSlugs(app, id).length;
  return [...rows.filter(r => r.n > 0).map(r => ({ table: r.table, label: CONTENT_LABEL[r.table] ?? r.table, count: Number(r.n) })),
    ...(shelved ? [{ table: "shelved", label: "收起的 Wiki 页", count: shelved }] : [])];
}

/** Wiki pages put away (context/wiki/pages/shelved.ts): only files, no table knows of them. */
export function shelvedSlugs(app: App, id: string): string[] {
  const dir = join(spaceDir(app, id), "shelved");
  return existsSync(dir) ? readdirSync(dir, { recursive: true, encoding: "utf8" }).filter(n => n.endsWith(".md")).map(n => n.slice(0, -3).split(sep).join("/")) : [];
}

async function hasSpaceContent(app: App, id: string) {
  return shelvedSlugs(app, id).length > 0 || seqSome(await spaceContentTables(app), async t => t === "chunks"
    ? !!await one(app.db, "select 1 from chunks where space_id = ? and embedding is not null limit 1", id) || !!await one(app.db, "select 1 from chunks where space_id = ? and embedding is null limit 1", id)
    : !!await one(app.db, `select 1 from ${quotedTable(t)} where space_id = ? limit 1`, id));
}

/**
 * Delete a space that holds nothing (made by mistake, say): its row, members, relations and its
 * folder in the library. One with content, a personal space, a business space with repositories
 * under it or an index of a branch is refused with what is in the way. The repository directory of a
 * repo space is left alone (it is the owner's, or omem's clone under repos/ that may be connected again).
 */
export async function deleteSpace(app: App, id: string) {
  const s = await getSpace(app, id);
  if (s.kind === "personal") throw new HttpError(400, "个人空间不能删除");
  if (s.kind === "worktree") throw new HttpError(400, `${s.name} 是分支或交办的索引，由 omem 自己收回`);
  if (await one(app.db, "select 1 from spaces where business_parent_id = ? limit 1", id)) throw new HttpError(409, "还有业务子空间，请先将它们移出");
  const children = await childSpaces(app, id);
  if (children.length) throw new HttpError(409, `${s.name} 下面还有仓库（${children.map((c) => c.name).join("、")}）：先把它们移出`);
  // Check the writer's current data; deleting an empty space never yields between this check and the writes.
  if (await hasSpaceContent(app, id)) {
    const content = await spaceContent(app, id);
    throw new HttpError(409, `${s.name} 里还有内容，不能删除：${content.map((c) => `${c.label} ${c.count}`).join("、")}`);
  }
  await run(app.db, "delete from space_members where space_id = ?", id);
  await run(app.db, "delete from git_commit_cursors where space_id = ?", id);
  await run(app.db, "delete from batch_results where space_id = ?", id);
  await run(app.db, "delete from definition_files where space_id = ?", id);
  await run(app.db, "delete from space_relations where space_a = ? or space_b = ?", id, id);
  await run(app.db, "delete from spaces where id = ?", id);
  const dir = spaceDir(app, id);
  if (existsSync(dir)) {
    rmSync(dir, { recursive: true, force: true });
    commitLibrary(app.libraryDir, `space: delete ${id}`);
  }
  await app.emit({ type: "changed", entity: "space", id });
  return { deleted: id };
}
