import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import "../../../../src/main.ts";
import { cliRuntime } from "../../../../src/app/cli/runtime.ts";
import { wikiCommands } from "../../../../src/app/cli/wiki.ts";
import { one, run } from "../../../../src/core/db.ts";
import { sha256 } from "../../../../src/core/util.ts";
import { setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import { bindSourceAddress } from "../../../../src/context/shared/addresses/source.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { settleContextState } from "../../../../src/kernel/modules/context-state.ts";
import { insertEntry, markRevoked } from "../../../../src/context/sources/shared/entries.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { writeWorkFile } from "../../../../src/context/sources/work.ts";
import { exportWiki } from "../../../../src/context/wiki/store.ts";
import { indexPage, pageFile, parsePage, serializePage, writePage, type PageMeta } from "../../../../src/context/wiki/pages/storage.ts";
import { bundleFiles } from "../../../../src/context/wiki/pages/export-files.ts";
import { enableDefinitions, testApp } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.db.close();
});
const owner = { userId: "owner" };
const read = (...path: string[]) => readFileSync(join(...path), "utf8");

async function fixture() {
  const app = await testApp();
  apps.push(app);
  await createSpace(app, { id: "alpha", name: "项目甲", kind: "project" });
  await createSpace(app, { id: "beta", name: "项目乙", kind: "project" });
  const out = join(app.home, "out");
  // 直接模拟迁移前的落盘格式，避免新写入规则改写旧语法。
  async function legacy(slug: string, text: string, meta: PageMeta = { title: slug }, space = "alpha") {
    const file = pageFile(app, space, slug);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, serializePage(meta, text));
    const { meta: parsed, body } = parsePage(read(file));
    await indexPage(app, space, slug, parsed, body, new Date().toISOString());
    return file;
  }
  return { app, out, legacy };
}

it("预检不落盘，单空间不误用同名页面，多空间搬家后旧链、新链和章节仍指向各自目录", async () => {
  const { app, out, legacy } = await fixture();
  await legacy("规则/时限", "甲\n## 例外", { title: "甲", aliases: ["规则/旧址", "规则/占用"] });
  await legacy("规则/占用", "新页面");
  await legacy("规则/时限", "乙\n## 例外", { title: "乙" }, "beta");
  const examples = "`[[不存在]]`\n```md\n[示例](src:none)\n```";
  const file = await legacy("案例/开始", [
    "[本地](../规则/时限.md#例外)", "[[规则/旧址|曾用名]]", "[另一页](wiki:规则/占用)",
    "[外部](omem://spaces/beta/wiki/规则/时限.md#例外)", "[[beta:规则/时限|外部旧链]]", examples,
  ].join("\n"));
  const before = read(file);
  const preview = await exportWiki(app, "alpha", out, { ...owner, dryRun: true });
  expect(existsSync(out)).toBe(false);
  expect(preview).toMatchObject({ pages: 3, pageLinks: 3, issues: [{ reason: "omitted" }, { reason: "omitted" }] });
  expect(await exportWiki(app, "alpha", out, owner)).toEqual({ ...preview, dryRun: false });
  const single = read(out, "案例/开始.md");
  expect(single).toContain("[本地](../规则/时限.md#例外)");
  expect(single).toContain("[曾用名](../规则/时限.md)");
  expect(single).toContain("[另一页](../规则/占用.md)");
  expect(single).not.toContain("外部");
  expect(single).toContain(examples);
  expect(read(file)).toBe(before);
  const multi = out + "2", moved = out + "3";
  expect(await exportWiki(app, "alpha", multi, { ...owner, includeSpaces: ["beta"] })).toMatchObject({ pages: 4, pageLinks: 5, issues: [] });
  renameSync(multi, moved);
  expect(read(moved, "alpha/wiki/案例/开始.md")).toContain("[外部](../../../beta/wiki/规则/时限.md#例外)");
  for (const { file, href } of JSON.parse(read(moved, "omem-export.json")).links) {
    const target = resolve(moved, dirname(file), decodeURIComponent(href.split("#")[0]));
    expect(target.startsWith(moved + "/") && existsSync(target)).toBe(true);
  }
});

it("按双方权限和模块取交集，剔除私密、遮蔽、未同步、未索引和已撤回的引用与标题", async () => {
  const { app, out, legacy } = await fixture();
  await createUser(app, { id: "lin", name: "小林" });
  await addMember(app, "alpha", "lin", "reader");
  const opts = { ...owner, recipient: "lin", includeSources: true };
  await expect(exportWiki(app, "alpha", out, { ...opts, includeSpaces: ["beta"] })).rejects.toMatchObject({ status: 403 });
  const doc = await upsertSource(app, { spaceId: "beta", kind: "doc", uri: "docs/方案.md", title: "外部材料", text: "内部方案" });
  const entry = await insertEntry(app, { spaceId: "alpha", sourceId: doc.id, proposalId: null, createdBy: "owner" });
  await legacy("start", `[[hidden|保密]] [[masked|遮蔽]] [[closed|停用]] [外部材料](src:${entry.id})\n[不同步](change.md)`);
  await markRevoked(app, entry.id, "owner", "撤回");
  await legacy("hidden", "保密");
  await legacy("masked", "遮蔽");
  await legacy("closed", "停用", { title: "停用", kind: "case" });
  writeFileSync(await legacy("change", "之前"), "之后");
  writeFileSync(pageFile(app, "alpha", "ghost"), "没有索引");
  await run(app.db, "update pages set visibility='private' where id='alpha/hidden'");
  await run(app.db, "insert into erasure_items(erasure_id,kind,ref,class,space_id,state,updated_at) values(?,?,?,?,?,?,?)",
    "e1", "page", "alpha/masked", "shared", "alpha", "masked", new Date().toISOString());
  try {
    settleContextState({ modules: [], off: [], disabled: ["cases"] });
    const result = await exportWiki(app, "alpha", out, opts);
    expect(result).toMatchObject({ pages: 1, pageLinks: 0, sources: 0 });
    expect(result.issues.some(i => i.reason === "unsynced")).toBe(true);
    const all = JSON.stringify(result) + read(out, "start.md") + read(out, "omem-export.json");
    expect(all).not.toMatch(/外部材料|保密|遮蔽|停用|内部方案|ghost|hidden|masked|closed|不同步|src:/);
    expect(all).not.toContain(entry.id);
  } finally {
    settleContextState({ modules: [], off: [], disabled: [] });
  }
});

it("显式选择才携带文档和口径，一份原件写一次，保留行号，原文已变的引用不搭错版本", async () => {
  const { app, out, legacy } = await fixture();
  const input = { spaceId: "alpha", kind: "doc" as const, uri: "docs/渠道.md", title: "渠道说明" };
  const source = await upsertSource(app, { ...input, text: "一\n二\n三\n[不带走](src:none)" });
  await enableDefinitions(app, "alpha");
  const work = await writeWorkFile(app, { spaceId: "alpha", path: "数据/口径/示例/退款.md", text: "# 退款\n## 用途\n核对退款" });
  await legacy("entry", `[渠道](src:${source.id}#L1-L2)\n[补充](src:${source.id}#L3)`);
  await writePage(app, "alpha", "rules/current", { meta: { title: "口径" }, body: `[退款](src:${work.id}#L2)` }, { commit: false });
  const preview = await exportWiki(app, "alpha", out, { ...owner, dryRun: true });
  expect(preview.sources).toBe(0);
  expect(preview.issues.map(i => i.reason)).toEqual(["omitted", "omitted", "omitted"]);
  const result = await exportWiki(app, "alpha", out, { ...owner, includeSources: true });
  expect(result).toMatchObject({ pages: 2, sources: 2, links: 3, issues: [] });
  expect(read(out, "entry.md")).toMatch(/\.\/_evidence\/sources\/文档\/渠道说明.*\.md#L1-L2/);
  expect(read(out, "rules/current.md")).toContain("../_evidence/definitions/示例/退款.md#L2");
  const doc = JSON.parse(read(out, "omem-export.json")).sources.find((f: string) => f.includes("渠道说明"));
  expect(read(out, doc)).toBe("一\n二\n三\n（引用未随包）");
  await upsertSource(app, { ...input, text: "变更内容" });
  const changed = await exportWiki(app, "alpha", out + "2", { ...owner, includeSources: true });
  expect(changed.issues.map(i => i.reason)).toEqual(["changed", "changed"]);
  expect(changed.sources).toBe(1);
});

it("命令行预检复用正式导出逻辑，不占用地址，原路径重名也只跟随原件，权限收紧后连标题都去掉", async () => {
  const { app, out, legacy } = await fixture();
  const input = { spaceId: "beta", kind: "doc" as const, uri: "doc:a", title: "旧标题", text: "核对这个版本" };
  const source = await upsertSource(app, input);
  const file = await legacy("start", `[渠道原件](src:${source.id}#L1)`);
  // 模拟页面迁移，证据表保持原编号、版本与行号。
  await bindSourceAddress(app, { space: "beta", kind: "sources", path: "文档/旧标题.md" }, source.id);
  const raw = serializePage({ title: "start" }, "[渠道原件](omem://spaces/beta/sources/文档/旧标题.md#L1)");
  writeFileSync(file, raw);
  await run(app.db, "update pages set hash=?,body=? where id='alpha/start'", sha256(raw), parsePage(raw).body);
  await upsertSource(app, { ...input, title: "当前标题" });
  await upsertSource(app, { ...input, uri: "doc:b", text: "不该跟到这里" });
  const addresses = () => one(app.db, "select count(*) n from source_addresses");
  const before = await addresses();
  const program = new Command();
  wikiCommands(program, { ...cliRuntime(program), open: async () => app });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await program.parseAsync(["wiki", "export", "alpha", out, "--include-space", "beta", "--include-sources", "--json", "--dry-run"], { from: "user" });
    expect(JSON.parse(log.mock.calls.at(-1)![0])).toMatchObject({ links: 1, sources: 1, dryRun: true, issues: [] });
  } finally { log.mockRestore(); }
  expect(existsSync(out)).toBe(false);
  expect(await addresses()).toEqual(before);
  const opts = { ...owner, includeSpaces: ["beta"], includeSources: true };
  await exportWiki(app, "alpha", out, opts);
  const path = JSON.parse(read(out, "omem-export.json")).sources[0];
  expect(read(out, path)).toBe(input.text);
  await setVisibility(app, source.id, "restricted");
  const next = await exportWiki(app, "alpha", out + "2", opts);
  expect(next.sources).toBe(0);
  expect(read(out + "2", "alpha/wiki/start.md")).not.toMatch(/渠道原件|旧标题|当前标题|omem:/);
});

it("仓库链接只指向同版本普通文件，导出不能穿越目录、复用旧包或覆盖知识库", async () => {
  const { app, out, legacy } = await fixture();
  const repoRoot = join(app.home, "repo");
  mkdirSync(repoRoot);
  const uri = "文件 (1).ts", text = "const x = 1;";
  const doc = await upsertSource(app, { spaceId: "alpha", kind: "code", uri, title: uri, text });
  await legacy("guide", `[源码](src:${doc.id}#L1)`);
  const opts = { ...owner, repoRoot };
  symlinkSync(app.libraryDir, out + "alias");
  await expect(exportWiki(app, "alpha", join(out + "alias", "nested"), opts)).rejects.toThrow("重叠");
  const source = join(repoRoot, uri);
  symlinkSync(pageFile(app, "alpha", "guide"), source);
  expect((await exportWiki(app, "alpha", out, { ...opts, dryRun: true })).links).toBe(0);
  renameSync(source, source + ".old");
  writeFileSync(source, text);
  expect(await exportWiki(app, "alpha", out, opts)).toMatchObject({ links: 1, sources: 0, issues: [] });
  expect(read(out, "guide.md")).toContain("../repo/文件%20%281%29.ts#L1");
  await expect(exportWiki(app, "alpha", out, opts)).rejects.toThrow("空目录");
  const files = bundleFiles();
  expect(() => files.add("../x", "")).toThrow();
  files.add("A.md", "");
  expect(() => files.add("a.md", "")).toThrow();
});
