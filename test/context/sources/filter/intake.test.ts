import { seqMap } from "../../../../src/core/seq.ts";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { all, one } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { callTool, saveSourceFor, type ToolContext } from "../../../../src/agents/tools.ts";
import { bringText, importDirectory, importFile } from "../../../../src/context/sources/import.ts";
import { saveClip } from "../../../../src/context/sources/intake/clips.ts";
import { bringIn } from "../../../../src/context/sources/filter/intake.ts";
import { again, recover } from "../../../../src/context/sources/filter/redo.ts";
import { versionFile } from "../../../../src/context/sources/versions.ts";
import { getSource, sourceText } from "../../../../src/context/sources/store.ts";
import { checksOf, waiting } from "../../../../src/kernel/identity/capture/checks.ts";
import { chooseFilter, nothingOn } from "../../../../src/kernel/identity/capture/filters.ts";
import { MaterialHeld } from "../../../../src/kernel/identity/capture/screen.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { testApp } from "../../../helpers.ts";
import { addFilter } from "./fixture.ts";

let app: App;
let filter: ReturnType<typeof addFilter> | undefined;
const by = { userId: "owner" };
const file = (name: string, text: string) => { mkdirSync(join(app.home, "in"), { recursive: true }); const p = join(app.home, "in", name); writeFileSync(p, text); return p; };
const meta = async (id: string) => (await getSource(app, id)).meta;

beforeEach(async () => { app = await testApp(); await createSpace(app, { id: "team", name: "项目 A" }); });
afterEach(() => { filter?.stop(); filter = undefined; vi.restoreAllMocks(); app.db.close(); });

it("什么都没打开：正文一字不差，也不多查库", async () => {
  const input = { spaceId: "personal", kind: "note" as const, uri: "note/a", title: "记录", text: "周会改到周三，月薪 30000" };
  await bringIn(app, { ...input, uri: "note/warm" }, by);
  const { upsertSource } = await import("../../../../src/context/sources/store.ts");
  const statements = async (work: () => unknown | Promise<unknown>) => { const spy = vi.spyOn(app.db, "prepare"); await work(); const n = spy.mock.calls.length; spy.mockRestore(); return n; };
  const plain = await statements(() => upsertSource(app, input));
  expect(await statements(() => bringIn(app, { ...input, uri: "note/b" }, by))).toBe(plain);
  expect(await nothingOn(app)).toBe(true);
  const [a, b] = await seqMap(["note/a", "note/b"], (uri) => one<{ text: string; meta: string; hash: string }>(app.db, "select text, meta, hash from sources where uri = ?", uri));
  expect(b).toEqual(a);
  expect(await all(app.db, "select * from material_decisions")).toEqual([]);
});

it("账号密码默认只贴标签：正文不动，写着“测试账号”的段落连标签也没有", async () => {
  const a = await bringText(app, "team", { text: "正式库\n密码：Pr0d-9988" }, by), b = await bringText(app, "team", { text: "测试账号\n密码：demo1234" }, by);
  expect(await sourceText(app, a.id)).toBe("正式库\n密码：Pr0d-9988");
  expect((await meta(a.id)).labels).toEqual(["含账号或密钥"]);
  expect((await meta(b.id)).labels).toBeUndefined();
  const [row] = await checksOf(app, "owner", { limit: 10 });
  expect(row.checks).toMatchObject([{ by: "secret", result: "tag", tags: ["含账号或密钥"] }]);
  expect(JSON.stringify(await all(app.db, "select * from material_decisions"))).not.toContain("Pr0d");
});

it("打码只打在团队那份上；上传、剪藏、贴的文字、平台上存来的都经过，原始文件不跟过去", async () => {
  filter = addFilter(app, {});
  const doc = (await importFile(app, "team", file("说明.md", "# 说明\n月薪 30000"), { user: "owner" }))!;
  expect(await sourceText(app, doc.id)).toBe("# 说明\n月薪 ［已隐去：薪资］");
  expect(await meta(doc.id)).toMatchObject({ labels: ["提到薪资"], covered: 1 });
  const clip = await saveClip(app, "owner", { mode: "source", space: "team", title: "网页", text: "月薪 30000", pageUrl: "", turn: true, images: [] });
  expect(await sourceText(app, (clip as { sourceId: string }).sourceId)).toBe("月薪 ［已隐去：薪资］");
  const ctx: ToolContext = { userId: "owner", app, actor: "agent", runId: null, spaceId: "team", spaces: null, tools: null };
  const saved = await saveSourceFor(ctx, { uri: "notion:page/1", title: "页面", text: "月薪 30000" });
  expect(await sourceText(app, saved.id)).toBe("月薪 ［已隐去：薪资］");
  expect((await callTool(ctx, "save_note", { text: "月薪 30000" })).isError).toBe(false);
  // 自己个人空间里的留着原文，贴上标签。
  const own = await bringText(app, "personal", { text: "月薪 30000" }, by);
  expect([await sourceText(app, own.id), (await meta(own.id)).labels]).toEqual(["月薪 30000", ["提到薪资"]]);
  expect((await all<{ text: string }>(app.db, "select text from sources where space_id = 'team'")).every((s) => !s.text.includes("30000"))).toBe(true);
  expect(filter.seen.map((b) => [b.kind, b.from, b.team])).toEqual([["doc", "upload", true], ["web", "clip", true], ["doc", "notion", true], ["note", "text", true], ["note", "text", false]]);
});

it("目录导入在别的进程里写库，也经过插件；仓库自己的文件不经过", async () => {
  filter = addFilter(app, {});
  mkdirSync(join(app.home, "folder"));
  writeFileSync(join(app.home, "folder", "a.md"), "月薪 30000");
  const report = await importDirectory(app, "team", join(app.home, "folder"), "owner");
  expect(report).toMatchObject({ created: 1, skipped: [] });
  expect(await sourceText(app, report.sourceIds[0])).toBe("月薪 ［已隐去：薪资］");
});

it("“入库前就打码”：自己那份也没有原文，也不留原始文件", async () => {
  filter = addFilter(app, {}, { on: "all", before: true });
  const html = file("页面.md", "月薪 30000");
  const r = (await importFile(app, "personal", html, { user: "owner" }))!;
  expect(await sourceText(app, r.id)).toBe("月薪 ［已隐去：薪资］");
  writeFileSync(join(app.filesDir, "0123456789abcdef.pdf"), "x");
  await bringIn(app, { spaceId: "personal", kind: "doc", uri: "b.pdf", title: "b", text: "月薪 30000", meta: { original: "0123456789abcdef.pdf" } }, by);
  expect(existsSync(join(app.filesDir, "0123456789abcdef.pdf"))).toBe(false);
  expect((await one<{ meta: string }>(app.db, "select meta from sources where uri = 'b.pdf'"))!.meta).not.toContain("original");
});

it("不收的不落库；只收下的不整理；改成仅私下的别人看不到", async () => {
  filter = addFilter(app, { check: ({ text }) => text.includes("别存") ? { keep: "skip", reason: "写着别存" } : text.includes("只存") ? { keep: "store" } : text.includes("私事") ? { scope: "private" } : {} });
  await expect(bringText(app, "personal", { text: "别存这个" }, by)).rejects.toThrow("写着别存");
  expect(await one(app.db, "select 1 from sources where text like '%别存%'")).toBeUndefined();
  const stored = await bringText(app, "personal", { text: "只存的内容" }, by);
  expect((await getSource(app, stored.id)).level?.level).toBe("reference");
  const own = await bringText(app, "personal", { text: "私事一件" }, by);
  expect((await getSource(app, own.id)).visibility).toBe("private");
  await expect(bringText(app, "team", { text: "私事一件" }, by)).rejects.toThrow("个人空间");
  expect((await checksOf(app, "owner", { limit: 10 })).flatMap((r) => r.checks.map((c) => c.result)).sort()).toEqual(["private", "private", "skip", "store"]);
});

it("返回坏位置：整份不写，不留半份", async () => {
  filter = addFilter(app, { check: ({ text }) => ({ redact: [{ start: 0, end: text.length + 5, label: "薪资" }] }) });
  await expect(bringText(app, "team", { text: "月薪 30000" }, by)).rejects.toBeInstanceOf(MaterialHeld);
  expect(await all(app.db, "select 1 from sources where space_id = 'team'")).toEqual([]);
});

it("只给某几个空间打开；成员自己能加，也能关掉不是强制的", async () => {
  await createUser(app, { id: "ann", name: "小安" });
  filter = addFilter(app, {}, { on: "spaces", spaces: ["team"], before: true });
  const text = "月薪 30000", mine = personalSpaceId("ann"), ann = { userId: "ann" };
  const keeps = async (space: string, uri: string) => await sourceText(app, (await bringText(app, space, { text, uri }, ann)).id) === text;
  expect(await keeps(mine, "note/1")).toBe(true);
  await chooseFilter(app, "ann", filter.key, { on: true, before: true });
  expect(await keeps(mine, "note/2")).toBe(false);
  app.config.materials.filters[filter.key] = { ...app.config.materials.filters[filter.key], on: "all" };
  await chooseFilter(app, "ann", filter.key, { on: false });
  expect(await keeps(mine, "note/3")).toBe(true);
  app.config.materials.filters[filter.key].force = true;
  expect(await keeps(mine, "note/4")).toBe(false);
  await expect(() => chooseFilter(app, "ann", filter!.key, { on: false })).rejects.toThrow("必须经过");
});

it("没响应：上传当场说明，可以先存成仅私下；恢复以后看过再放到原来要放的空间", async () => {
  filter = addFilter(app, {});
  filter.state.fails = new Error("坏了");
  const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  try {
    const upload = async (query: string, name = "说明.md") => {
      const form = new FormData();
      form.append("file", new Blob(["月薪 30000"], { type: "text/markdown" }), name);
      return (await fetch(`${app.baseUrl}/api/sources/upload?space=team${query}`, { method: "POST", body: form })).json();
    };
    expect(await upload("")).toMatchObject({ results: [{ held: true, error: expect.stringContaining("没有响应") }] });
    expect(await all(app.db, "select 1 from sources where uri = '说明.md'")).toEqual([]);
    const { results: [r], ingestRun } = await upload("&unseen=1&ingest=0");
    expect(ingestRun).toBeNull();
    expect(await getSource(app, r.id)).toMatchObject({ spaceId: "personal", visibility: "private" });
    await recover(app);
    expect((await getSource(app, r.id)).visibility).toBe("private");
    filter.state.fails = null;
    await recover(app);
    const there = await one<{ text: string }>(app.db, "select text from sources where uri = '说明.md' and space_id = 'team' and deleted_at is null");
    expect(there?.text).toBe("月薪 ［已隐去：薪资］");
    expect(await getSource(app, r.id)).toMatchObject({ spaceId: "personal", visibility: "space" });
    expect(await waiting(app)).toEqual([]);
    expect(await upload("&ingest=0", "资料.md")).toMatchObject({ results: [{ status: "created" }], ingestRun: null });
    expect(await upload("", "计划.md")).toMatchObject({ results: [{ status: "created" }], ingestRun: expect.any(String) });
  } finally { await server.close(); }
});

it("只贴标签的默认先收下，恢复后补上；停了半小时才提醒", async () => {
  filter = addFilter(app, { can: ["tags"], check: ({ text }) => (text.includes("月薪") ? { tags: ["提到薪资"] } : {}) });
  filter.state.fails = new Error("坏了");
  const r = await bringText(app, "personal", { text: "月薪 30000" }, by);
  expect((await meta(r.id)).labels).toBeUndefined();
  await recover(app, Date.now() + 40 * 60_000);
  expect(await all(app.db, "select 1 from notifications where title like '%没有响应%'")).toEqual([]);
  filter.state.fails = null;
  await recover(app);
  expect((await meta(r.id)).labels).toEqual(["提到薪资"]);
  filter.stop();
  filter = addFilter(app, {});
  filter.state.fails = new Error("坏了");
  await expect(bringText(app, "personal", { text: "月薪 1" }, by)).rejects.toBeInstanceOf(MaterialHeld);
  await recover(app, Date.now() + 20 * 60_000);
  expect(await all(app.db, "select 1 from notifications where title like '%没有响应%'")).toEqual([]);
  await recover(app, Date.now() + 40 * 60_000);
  await recover(app, Date.now() + 80 * 60_000);
  expect(await all(app.db, "select 1 from notifications where title like '%没有响应%'")).toHaveLength(1);
});

it("打开了但没有加载成功的，不会当成没打开", async () => {
  filter = addFilter(app, {});
  filter.stop();
  await expect(bringText(app, "personal", { text: "一句话" }, by)).rejects.toBeInstanceOf(MaterialHeld);
  app.config.plugins.disabled = ["fixture"];
  expect((await bringText(app, "personal", { text: "一句话" }, by)).status).toBe("created");
});

it("重新处理只贴标签，记作有变化，保留原件的旧正文", async () => {
  const put = (text: string) => bringText(app, "team", { text, uri: "note/label" }, by);
  const { id } = await put("第一版");
  await put("第二版");
  const versions = () => all(app.db, "select hash from source_versions where source_id = ?", id);
  const before = await versions();
  expect(before).toHaveLength(1);
  filter = addFilter(app, { can: ["tags"], check: () => ({ tags: ["用法"] }) });
  expect(await again(app, id)).toBe("changed");
  expect((await meta(id)).labels).toEqual(["用法"]);
  expect(await versions()).toEqual(before);
  expect(await again(app, id)).toBe("same");
});

it("改了设置以后要的时候才重新处理已经收的；恢复不了的说出来", async () => {
  const old = await bringText(app, "team", { text: "月薪 30000", uri: "note/old" }, by);
  filter = addFilter(app, {});
  const before = (await getSource(app, old.id)).hash;
  expect(await sourceText(app, old.id)).toContain("30000");
  expect(await again(app, old.id)).toBe("changed");
  expect(await sourceText(app, old.id)).toBe("月薪 ［已隐去：薪资］");
  expect(existsSync(join(app.home, versionFile(before)))).toBe(false);
  app.config.materials.filters[filter.key].on = "off";
  // 贴进来的文字没有平台可以重新读。
  expect(await again(app, old.id)).toBe("lost");
});
