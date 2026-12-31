import { readFileSync, writeFileSync } from "node:fs";
import { afterAll, expect, it } from "vitest";
import { testApp } from "../../../helpers.ts";
import { one } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, removeMember } from "../../../../src/core/users.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { deletePage, movePages, readPage, writePage } from "../../../../src/context/wiki/store.ts";
import { pageFile } from "../../../../src/context/wiki/pages/storage.ts";
import { draftOf, saveDraft } from "../../../../src/context/wiki/verify.ts";
import { publishDraft } from "../../../../src/context/wiki/pages/publish.ts";

const app = await testApp();
afterAll(async () => { await app.events.emit("close"); app.db.close(); });
const put = (slug: string, body: string, base?: string) => writePage(app, "personal", slug, { meta: { title: "退款约定", kind: "guide" }, body }, { base, commit: false });

it("并发改写只采纳一个版本。失败没有写入回执，不能按别名新建旧页", async () => {
  const slug = "versions/parallel";
  const original = await put(slug, "原文");
  await expect(put(slug, "无版本")).rejects.toMatchObject({ status: 409 });
  const results = await Promise.allSettled(["甲版", "乙版"].map(body => put(slug, body, original.revision)));
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(results.find(r => r.status === "rejected")).toMatchObject({ reason: { status: 409 } });
  const saved = results.find(r => r.status === "fulfilled")!.value;
  expect(await readPage(app, "personal", slug)).toEqual(saved);
  expect(await one(app.db, "select count(*) n from page_writes where space_id=? and slug=?", "personal", slug)).toEqual({ n: 2 });
  await movePages(app, "personal", [{ from: slug, to: "versions/moved" }]);
  await expect(put(slug, "原路径", saved.revision)).rejects.toMatchObject({ status: 409 });
  await expect(put(slug, "当成新页")).rejects.toMatchObject({ status: 409 });
  expect((await readPage(app, "personal", slug)).body).toBe(saved.body);
});

it("工具交整页必须重读，手工改文件还没重建索引时也会拦住旧稿", async () => {
  const slug = "versions/manual";
  await put(slug, "退款按申请日统计。");
  const ctx = { app, runId: null, userId: "owner", spaceId: "personal", spaces: null, actor: "agent" as const, tools: null };
  const edit = { page: slug, title: "退款约定", body: "退款按确认日统计。", summary: "核实确认日期。" };
  const missing = await callTool(ctx, "write_page", edit);
  expect(missing).toMatchObject({ isError: true, text: expect.stringContaining("基准") });
  const read = await callTool(ctx, "read_page", { page: slug });
  const base = /页面修订 (p\w+)/.exec(read.text)![1];
  const written = await callTool(ctx, "write_page", { ...edit, base });
  expect(written.isError, written.text).toBe(false);
  const current = await readPage(app, "personal", slug);
  const file = pageFile(app, "personal", slug);
  const manual = readFileSync(file, "utf8").replace("按确认日", "按到账日");
  writeFileSync(file, manual);
  await expect(put(slug, "要覆盖", current.revision)).rejects.toMatchObject({ status: 409 });
  expect(readFileSync(file, "utf8")).toBe(manual);
});

it("草稿多轮核对保留首版基准，删后重建同文也不发布，撤权后不能凭旧稿发布", async () => {
  const userId = "writer", spaceId = "team", slug = "rules/receipt";
  await createUser(app, { id: userId, name: "小林" });
  await createSpace(app, { id: spaceId, kind: "project", name: "项目 A" });
  await addMember(app, spaceId, userId, "editor");
  const job = await createRun(app, { kind: "wiki-write", userId, spaceId, title: "整理口径", input: { brief: { slug } } });
  const page = { meta: { title: "收据" }, body: "原文" };
  const first = await writePage(app, spaceId, slug, page, { commit: false });
  const draft = { slug, title: "收据", summary: "如何申请收据", kind: "guide", body: "新版", base: first.revision };
  await saveDraft(app, job.id, draft);
  await deletePage(app, spaceId, slug);
  const next = await writePage(app, spaceId, slug, page, { commit: false });
  expect(next.revision).not.toBe(first.revision);
  await saveDraft(app, job.id, { ...draft, body: "核对后新版", base: next.revision });
  const saved = (await draftOf(app, job.id))!;
  expect(saved.base).toBe(first.revision);
  const publish = (base?: string | null) => publishDraft(app, { userId, runId: job.id, spaceId, slug, readSpaces: [spaceId],
    rounds: 2, open: 0, draft: { ...saved, base } });
  await expect(publish(saved.base)).rejects.toMatchObject({ status: 409 });
  await expect(publish(undefined)).rejects.toMatchObject({ status: 409 });
  await removeMember(app, spaceId, userId);
  await expect(publish(next.revision)).rejects.toMatchObject({ status: 403 });
  expect((await readPage(app, spaceId, slug)).body.trim()).toBe("原文");
});
