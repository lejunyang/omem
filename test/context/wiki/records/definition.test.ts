import Fastify from "fastify";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import "../../../../src/main.ts";
import { registerSearchRoutes } from "../../../../src/app/http/search.ts";
import { registerWikiOutlineRoutes } from "../../../../src/context/wiki/http/outline.ts";
import { editDefinition, wikiDocument, wikiRecords } from "../../../../src/context/wiki/records/catalog.ts";
import { definitionBinding, definitionLocation } from "../../../../src/context/wiki/records/files.ts";
import { migrateDefinitions } from "../../../../src/context/wiki/records/migrate.ts";
import { deleteSource, getSource, sourceText, upsertSource } from "../../../../src/context/sources/store.ts";
import { moveWorkFile, workBase, writeWorkFile } from "../../../../src/context/sources/work.ts";
import { listDefinitions } from "../../../../src/context/metrics/definitions.ts";
import { all, one, run, tx } from "../../../../src/core/db.ts";
import { HttpError } from "../../../../src/core/util.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import { enableDefinitions, testApp } from "../../../helpers.ts";
import { acceptsDefinitions } from "../../../../src/context/metrics/accepts.ts";
import { listSections, saveSection, sectionBase } from "../../../../src/context/wiki/outline/sections.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const spaceId = "team", path = "数据/口径/结算/到账日期.md", uri = "work/" + path;
const intro = "# 到账日期\n\n系统：结算\n种类：表\n完整表名：payments.transfers\n\n## 是什么\n\n结算后的银行到账日。";
const opts = { user: "owner", space: spaceId };
const location = (space = spaceId) => join(app.libraryDir, space, "definitions", "结算", "到账日期.md");
const old = (space = spaceId, text = intro) => upsertSource(app, { spaceId: space, title: "到账日期", kind: "work", uri, text });

beforeEach(async () => {
  app = await testApp();
  await createUser(app, { id: "lin", name: "小林" });
  for (const id of ["team", "north"]) await createSpace(app, { id, name: id });
  await enableDefinitions(app, "team", "north");
  await addMember(app, spaceId, "lin", "reader");
});
afterEach(() => app.db.close());

it("迁移不动原编号、原行段、校验和版本，重复执行无变化，编辑只产生一个新版本", async () => {
  const doc = await upsertSource(app, { spaceId, kind: "note", uri: "note:payments", title: "银行入账", text: "使用入账日\n排除撤销" });
  const body = intro + "\n\n## 字段和取值\n\n使用 paid_at。\n\n## 依据\n\n[回单](src:" + doc.id + "#L1-L2)";
  const entry = await old(spaceId, body);
  const initial = await getSource(app, entry.id);
  const plan = await migrateDefinitions(app, opts);
  expect(plan).toMatchObject({ changed: 1, ready: 0, links: 1, issues: [], applied: false });
  expect(existsSync(location())).toBe(false);
  await expect(migrateDefinitions(app, { ...opts, apply: "other" })).rejects.toThrow(/重新核对/);
  await migrateDefinitions(app, { ...opts, apply: plan.revision });
  expect((await migrateDefinitions(app, opts))).toMatchObject({ changed: 0, ready: 1, issues: [] });
  expect(await getSource(app, entry.id)).toEqual(initial);
  expect(await sourceText(app, entry.id)).toBe(body);
  const text = readFileSync(location(), "utf8");
  expect(text).toContain("[回单](omem://spaces/team/sources/笔记/银行入账.md#L1-L2)");
  const [row] = await wikiRecords(app, "lin", spaceId);
  expect(row).toMatchObject({ title: "到账日期", table: "payments.transfers", group: "数据表", summary: "结算后的银行到账日。" });
  const tag = row.slug.slice(-13);
  const found = await wikiDocument(app, "lin", spaceId, "definitions", tag);
  expect(found).toMatchObject({ body: text, editable: false, href: "omem://spaces/team/definitions/结算/到账日期.md" });
  await expect(wikiDocument(app, "owner", "north", "definitions", tag)).rejects.toThrow(/找不到/);
  const base = (await workBase(app, spaceId, path))!;
  const change = { base, revision: plan.revision, body: text + "\n\n## 常见问法\n\n款是哪天到的？" };
  await expect(editDefinition(app, "lin", spaceId, tag, change)).rejects.toThrow();
  await expect(editDefinition(app, "owner", spaceId, tag, change)).rejects.toThrow(/已修改/);
  const saved = await wikiDocument(app, "owner", spaceId, "definitions", tag);
  if (!("revision" in saved) || !saved.revision) throw new Error("没有正文修订");
  change.revision = saved.revision;
  await editDefinition(app, "owner", spaceId, tag, change);
  expect(readFileSync(location(), "utf8")).toBe(change.body);
  expect(await sourceText(app, entry.id)).toContain("src:" + doc.id + "#L1-L2");
  expect(await workBase(app, spaceId, path)).not.toBe(base);
  expect(await all(app.db, "select id from sources where uri=?", uri)).toEqual([{ id: entry.id }]);
  expect(await one(app.db, "select target from audit_events where action='wiki.definition.edit'")).toEqual({ target: entry.id });
  await expect(editDefinition(app, "owner", spaceId, tag, change)).rejects.toThrow(/口径已修改/);
  await expect(old()).rejects.toThrow(/Wiki/);
  await setVisibility(app, entry.id, "restricted", []);
  expect(await wikiRecords(app, "lin", spaceId)).toHaveLength(0);
  await expect(wikiDocument(app, "lin", spaceId, "definitions", tag)).rejects.toThrow(/找不到/);
});

it("正式写、移动、删和外层回滚一起维护文稿，磁盘手改未核对前不覆盖", async () => {
  const initial = await writeWorkFile(app, { spaceId, path, text: intro });
  const base = initial.revision;
  expect(readFileSync(location(), "utf8")).toBe(intro);
  await expect(tx(app.db, async () => {
    const saved = await writeWorkFile(app, { spaceId, path, text: intro + "\n\n修改一次", base });
    await writeWorkFile(app, { spaceId, path, text: intro + "\n\n修改两次", base: saved.revision });
    throw new Error("放弃");
  })).rejects.toThrow("放弃");
  expect(readFileSync(location(), "utf8")).toBe(intro);
  expect(await workBase(app, spaceId, path)).toBe(base);
  writeFileSync(location(), intro + "\n\n本地修改");
  await expect(writeWorkFile(app, { spaceId, path, text: intro + "覆盖", base })).rejects.toThrow(/文件/);
  expect(await sourceText(app, initial.id)).toBe(intro);
  expect((await migrateDefinitions(app, opts)).issues).toEqual([{ path, reason: "changed" }]);
  const sync = { ...opts, sync: true, paths: [path] };
  const plan = await migrateDefinitions(app, sync);
  expect(plan.changed).toBe(1);
  await migrateDefinitions(app, { ...sync, apply: plan.revision });
  expect(await sourceText(app, initial.id)).toContain("本地修改");
  await moveWorkFile(app, initial.id, "north", "业务调整");
  expect(existsSync(location())).toBe(false);
  expect(readFileSync(location("north"), "utf8")).toContain("本地修改");
  await expect(tx(app.db, async () => { await deleteSource(app, initial.id); throw new Error("放弃"); })).rejects.toThrow("放弃");
  expect(existsSync(location("north"))).toBe(true);
  await deleteSource(app, initial.id);
  expect(existsSync(location("north"))).toBe(false);
  expect(await definitionBinding(app, initial.id)).toBeNull();
});

it("栏目决定是否收录，个人和团队遵循相同规则，关闭仍能按原链接阅读", async () => {
  await expect(writeWorkFile(app, { spaceId: "personal", path, text: intro })).rejects.toThrow(/收录数据口径/);
  const mine = await old("personal");
  expect(await sourceText(app, mine.id)).toBe(intro);
  expect(await listDefinitions(app, ["personal"], "owner")).toEqual([]);
  expect(await wikiRecords(app, "owner", "personal")).toEqual([]);
  await expect(moveWorkFile(app, mine.id, spaceId, "转往团队")).rejects.toThrow(/晋升/);
  const local = { ...opts, space: "personal" };
  await expect(migrateDefinitions(app, local)).rejects.toThrow(/收录数据口径/);
  await enableDefinitions(app, "personal");
  const preview = await migrateDefinitions(app, local);
  await migrateDefinitions(app, { ...local, apply: preview.revision });
  const [row] = await wikiRecords(app, "owner", "personal");
  const tag = row.slug.slice(-13);
  expect(await wikiDocument(app, "owner", "personal", "definitions", tag)).toMatchObject({ editable: true, body: intro });
  await expect(wikiDocument(app, "lin", "personal", "definitions", tag)).rejects.toThrow();
  for (const space of ["team", "personal"]) {
    const [column] = listSections(app, space);
    expect(acceptsDefinitions(app, space)).toBe(true);
    await expect(saveSection(app, space, column.id, { contents: null }, "owner")).rejects.toThrow(/修订/);
    await saveSection(app, space, column.id, { contents: null }, "owner", sectionBase(column));
    expect(acceptsDefinitions(app, space)).toBe(false);
    await expect(writeWorkFile(app, { spaceId: space, path: path + ".new", text: intro })).rejects.toThrow(/收录数据口径/);
  }
  expect(await wikiDocument(app, "owner", "personal", "definitions", tag)).toMatchObject({ editable: false, body: intro });
  const [column] = listSections(app, "personal");
  await saveSection(app, "personal", column.id, { name: "费用", folder: "finance", contents: [{ kind: "definitions" }] }, "owner", sectionBase(column));
  expect(acceptsDefinitions(app, "personal")).toBe(true);
});

it("团队迁移不冒领同名文件、链接目录或已变化的预检结果", async () => {
  await old();
  const preview = await migrateDefinitions(app, opts);
  mkdirSync(dirname(location()), { recursive: true });
  writeFileSync(location(), "手改");
  await expect(migrateDefinitions(app, { ...opts, apply: preview.revision })).rejects.toThrow();
  expect(readFileSync(location(), "utf8")).toBe("手改");
  expect((await migrateDefinitions(app, opts)).issues[0].reason).toBe("occupied");
  expect(() => definitionLocation({ space: "team", uri: "work/数据/口径/../其他.md" })).toThrow();
  if (process.platform !== "win32") {
    await old("north");
    symlinkSync(dirname(location()), join(app.libraryDir, "north", "definitions"), "dir");
    expect((await migrateDefinitions(app, { ...opts, space: "north" })).issues[0].reason).toBe("invalid");
  }
});

it("归属丢了或文件没跟着搬，按内容核对后修好，对不上的仍列出来", async () => {
  const doc = await upsertSource(app, { spaceId, kind: "note", uri: "note:payments", title: "银行入账", text: "使用入账日" });
  const { id } = await writeWorkFile(app, { spaceId, path, text: `${intro}\n\n## 依据\n\n[回单](src:${doc.id}#L1)`, readers: ["owner"] });
  const text = readFileSync(location(), "utf8"), source = await getSource(app, id);
  expect(text).toContain("omem://spaces/team/");
  const repair = async () => migrateDefinitions(app, { ...opts, apply: (await migrateDefinitions(app, opts)).revision });
  // 从别的设备拉来的库：文件在，归属没了。Windows 上的 Git 还会换行尾。
  await run(app.db, "delete from definition_files where source_id=?", id);
  writeFileSync(location(), text.replaceAll("\n", "\r\n"));
  expect(await repair()).toMatchObject({ changed: 1, bound: 1, restored: 0, issues: [] });
  expect(await migrateDefinitions(app, opts)).toMatchObject({ ready: 1, changed: 0, issues: [] });
  // 合并过空间的库：归属指着已经没有的空间，文件没搬过来。
  await run(app.db, "update definition_files set space_id='gone' where source_id=?", id);
  rmSync(location());
  expect(await repair()).toMatchObject({ changed: 1, bound: 0, restored: 1, issues: [] });
  expect(readFileSync(location(), "utf8")).toBe(text);
  expect(await getSource(app, id)).toEqual(source);
  await writeWorkFile(app, { spaceId, path, text: text + "\n\n补一条说明", mode: "replace", base: await workBase(app, spaceId, path), readers: ["owner"] });
  expect(readFileSync(location(), "utf8")).toContain("补一条说明");
  // 归属指着别处，原位置的文件又和索引不一样：不猜哪份是对的。
  writeFileSync(location(), text + "\n\n另一种说法");
  await run(app.db, "update definition_files set space_id='gone' where source_id=?", id);
  expect(await migrateDefinitions(app, opts)).toMatchObject({ changed: 0, issues: [{ path, reason: "changed" }] });
  await run(app.db, "delete from definition_files where source_id=?", id);
  expect(await migrateDefinitions(app, opts)).toMatchObject({ changed: 0, issues: [{ path, reason: "occupied" }] });
});

it("目录和正文接口按路由空间核权，口径引用可直接进入可读 Wiki 正文", async () => {
  const src = await writeWorkFile(app, { spaceId, path, text: intro });
  const server = Fastify();
  try {
    server.addHook("onRequest", async req => { (req as { userId?: string }).userId = String(req.headers["x-user"]); });
    server.setErrorHandler((err: Error, _req, reply) => reply.status(err instanceof HttpError ? err.status : 500).send({ error: err.message }));
    registerWikiOutlineRoutes(server, app);
    registerSearchRoutes(server, app);
    const get = (url: string, user = "lin") => server.inject({ url, headers: { "x-user": user } });
    const [row] = (await get("/api/wiki/team/records")).json();
    expect(row.sourceId).toBe(src.id);
    const page = "/api/wiki/team/records/definitions/" + row.slug.slice(-13);
    const resp = (await get(page)).json();
    expect(resp.body).toBe(intro);
    expect(resp.base).toBeUndefined();
    expect((await get("/api/references/resolve?href=" + encodeURIComponent(resp.href))).json()).toMatchObject({ type: "source", wikiSlug: row.slug });
    expect((await get(page.replace("team", "north"))).statusCode).toBe(403);
    expect((await get(page.replace("team", "north"), "owner")).statusCode).toBe(404);
  } finally { await server.close(); }
});
