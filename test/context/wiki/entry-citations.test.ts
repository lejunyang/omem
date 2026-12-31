import Fastify from "fastify";
import { afterEach, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { all, one } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, OWNER, personalSpaceId } from "../../../src/core/users.ts";
import { HttpError } from "../../../src/core/util.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { setVisibility } from "../../../src/kernel/identity/visibility.ts";
import { deleteSource, upsertSource } from "../../../src/context/sources/store.ts";
import { insertEntry } from "../../../src/context/sources/shared/entries.ts";
import { resolveEntry, revokeEntry } from "../../../src/context/sources/shared/access.ts";
import { entryCite, entryCiteView } from "../../../src/context/sources/shared/cites.ts";
import { citationReach } from "../../../src/context/sources/links/reach.ts";
import { citeCounts } from "../../../src/context/sources/links/cites.ts";
import { citeText } from "../../../src/context/sources/links/cite-anchors.ts";
import { workFileHeld } from "../../../src/context/sources/work.ts";
import { registerSourceReadRoutes } from "../../../src/context/sources/http/read.ts";
import { chatBrief } from "../../../src/context/sources/intake/chat-brief.ts";
import { citeIssues } from "../../../src/context/wiki/checks.ts";
import { citedExcerpts } from "../../../src/context/wiki/verify.ts";
import { entryLines } from "../../../src/context/wiki/entry-lines.ts";
import { stalePages } from "../../../src/context/wiki/jobs/pages.ts";
import { pageBase, savePageEdit } from "../../../src/context/wiki/pages/storage.ts";
import { confirmPage, listPages, movePages, pageContext, readPage, staleDetail, staleDetailFor, writePage } from "../../../src/context/wiki/store.ts";

/**
 * 重构第 4 期 P14b-2（docs/v2/restructure/proposals.md §2.5）：页面经材料分享条目引用个人原件。
 * page_cites 存原件 id 和条目 id；谁能读按条目判断，版本、行号跟原件。
 */
const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
afterEach(() => new Promise<void>(r => setImmediate(r)));

async function setup() {
  const app = await testApp(); apps.push(app);
  for (const [id, name] of [["writer", "小王"], ["lead", "小林"], ["reader", "小陈"], ["outsider", "小周"]]) await createUser(app, { id, name });
  await createSpace(app, { id: "project-a", name: "项目 A" });
  await createSpace(app, { id: "project-b", name: "项目 B" });
  await createSpace(app, { id: "project-c", name: "项目 C" });
  await addMember(app, "project-a", "writer", "editor");
  await addMember(app, "project-a", "lead", "manager");
  await addMember(app, "project-a", "reader", "reader");
  await addMember(app, "project-b", "writer", "editor");
  await addMember(app, "project-b", "outsider", "editor");
  await addMember(app, "project-c", "outsider", "editor");
  await addMember(app, "project-c", "lead", "editor");
  const own = personalSpaceId("writer");
  const original = await upsertSource(app, { spaceId: own, kind: "doc", uri: "notes/退款方案.md", title: "退款方案", text: "第一行：先退款\n第二行：再补发\n第三行：周五上线" });
  const team = await upsertSource(app, { spaceId: "project-a", kind: "doc", uri: "docs/规则.md", title: "规则", text: "规则一\n规则二" });
  const share = (spaceId: string) => insertEntry(app, { spaceId, sourceId: original.id, proposalId: null, createdBy: "writer" });
  const agent = async (userId: string, spaceId: string, spaces: string[] | null) =>
    (await toolContextForToken(app, issueToolToken({ userId, runId: null, spaceId, spaces, tools: null, actor: "agent", role: "wiki-writer" })))!;
  const writeAs = async (userId: string, spaceId: string, page: string, body: string, spaces: string[] | null = null) =>
    callTool(await agent(userId, spaceId, spaces), "write_page", { page, title: page, summary: "s", kind: "guide", body });
  // Ordered here: the two databases put nulls at different ends.
  const byEntry = <T extends { entry_id: string | null }>(rows: T[]) => rows.sort((x, y) => (x.entry_id ?? "").localeCompare(y.entry_id ?? ""));
  const cites = async (pageId: string) => byEntry(await all<{ source_id: string; entry_id: string | null; line_start: number | null }>(app.db,
    "select source_id, entry_id, line_start from page_cites where page_id = ?", pageId));
  return { app, own, original, team, share, writeAs, cites, byEntry };
}

it("write_page 保存条目引用：page_cites 存原件 id 和条目 id，直接引用的 entry_id 仍为空", async () => {
  const { app, original, team, share, writeAs, cites } = await setup();
  const entry = await share("project-a");
  const r = await writeAs("writer", "project-a", "refund", `退款先退后补[依据](src:${entry.id}#L1-L2)，规则见[规则](src:${team.id}#L1)。`, ["project-a", personalSpaceId("writer")]);
  expect(r.isError, r.text).toBe(false);
  expect(await cites("project-a/refund")).toEqual([
    { source_id: team.id, entry_id: null, line_start: 1 },
    { source_id: original.id, entry_id: entry.id, line_start: 1 },
  ]);
  // The hash is the original's: the version follows it.
  expect(await one(app.db, "select hash from page_cites where entry_id = ?", entry.id)).toEqual(await one(app.db, "select hash from sources where id = ?", original.id));
  // Original consumers keep working by the original's id.
  expect((await citeCounts(app, [original.id])).get(original.id)).toBe(1);
  expect(await workFileHeld(app, original.id, {})).toBe(true);
  expect((await listPages(app, "project-a")).find((p) => p.slug === "refund")?.staleSources).toBe(0);
});

it("越权条目保存仍 400：写的人读不到，或页面的读者经条目读不到", async () => {
  const { app, share, writeAs, cites } = await setup();
  const a = await share("project-a"), b = await share("project-b");
  // 小周 is not in 项目 A: the entry is "not found" for him, as before entries were known.
  const denied = await writeAs("outsider", "project-c", "x", `[依据](src:${a.id}#L1)`);
  expect(denied.isError).toBe(true);
  expect(denied.text).toContain(`找不到材料 src:${a.id}`);
  expect(denied.text).not.toContain("退款方案");
  // 小王 reads 项目 B's entry, but 小林 and 小陈 (readers of 项目 A) do not.
  const unreachable = await writeAs("writer", "project-a", "y", `[依据](src:${b.id}#L1)`);
  expect(unreachable.isError).toBe(true);
  expect(unreachable.text).toContain(`src:${b.id} 是分享到空间 project-b 的条目`);
  // The run's spaces count: 项目 B's entry outside them is not found either.
  const scoped = await writeAs("writer", "project-a", "z", `[依据](src:${b.id}#L1)`, ["project-a"]);
  expect(scoped.isError).toBe(true);
  expect(scoped.text).toContain(`找不到材料 src:${b.id}`);
  expect(await all(app.db, "select page_id from page_cites where entry_id is not null")).toEqual([]);
  expect(await cites("project-a/y")).toEqual([]);
  // An original restricted by hand is not cited on a shared page through an entry either.
  await setVisibility(app, a.sourceId, "restricted");
  const restricted = await writeAs("writer", "project-a", "w", `[依据](src:${a.id}#L1)`);
  expect(restricted.isError).toBe(true);
  expect(restricted.text).toContain("的原件只对部分人开放");
  // A line past the original's end.
  await setVisibility(app, a.sourceId, "space");
  const range = await writeAs("writer", "project-a", "v", `[依据](src:${a.id}#L4)`);
  expect(range.text).toContain(`src:${a.id}#L4-L4 超出材料范围：只有 3 行`);
});

it("撤销和原件删除分别提示：分享条目已撤销、原材料已删除", async () => {
  const { app, original, share } = await setup();
  const entry = await share("project-a");
  await writePage(app, "project-a", "refund", { meta: { title: "退款" }, body: `[依据](src:${entry.id}#L1-L2)` }, { commit: false });
  expect(await citeIssues(app, "project-a", `[依据](src:${entry.id}#L1-L2)`)).toEqual([]);

  await revokeEntry(app, "writer", entry.id, "收回");
  expect(await citeIssues(app, "project-a", `[依据](src:${entry.id}#L1-L2)`)).toEqual([{ kind: "cite-revoked", text: expect.stringContaining(`src:${entry.id} 的分享条目已撤销`) }]);
  expect((await pageContext(app, "project-a", "refund", { viewer: "reader" })).sources).toEqual([
    { sourceId: entry.id, uri: "", title: "", lineStart: 1, lineEnd: 2, entry: "revoked", note: "分享条目已撤销", stale: false, deleted: false },
  ]);

  const again = await share("project-a");
  await writePage(app, "project-a", "refund", { meta: { title: "退款" }, body: `[依据](src:${again.id}#L1-L2)` }, { base: pageBase(app, "project-a", "refund"), commit: false });
  await deleteSource(app, original.id);
  expect(await citeIssues(app, "project-a", `[依据](src:${again.id}#L1-L2)`)).toEqual([{ kind: "cite-deleted", text: expect.stringContaining(`src:${again.id} 的原材料已删除`) }]);
  expect((await pageContext(app, "project-a", "refund", { viewer: "reader" })).sources).toEqual([
    { sourceId: again.id, uri: "", title: "", lineStart: 1, lineEnd: 2, entry: "gone", note: "原材料已删除", stale: true, deleted: true },
  ]);
  expect((await confirmPage(app, "project-a", "refund")).deleted).toEqual([`src:${again.id}（原材料已删除）`]);
});

it("同一原件的两个条目分别授权，不按原件合并", async () => {
  const { app, original, share, cites } = await setup();
  const a = await share("project-a"), b = await share("project-b");
  await writePage(app, "project-a", "both", { meta: { title: "两处" }, body: `[甲](src:${a.id}#L1)\n[乙](src:${b.id}#L2)` }, { commit: false });
  expect((await cites("project-a/both")).map((c) => [c.source_id, c.entry_id]).sort()).toEqual([[original.id, a.id], [original.id, b.id]].sort());
  // 小陈 reads 项目 A only: the entry of 项目 B is shown by id, nothing of the original.
  const shown = (await pageContext(app, "project-a", "both", { viewer: "reader" })).sources;
  expect(shown.find((s) => s.sourceId === a.id)).toMatchObject({ entry: "active", title: "退款方案", uri: "notes/退款方案.md" });
  expect(shown.find((s) => s.sourceId === b.id)).toEqual({ sourceId: b.id, uri: "", title: "", lineStart: 2, lineEnd: 2, entry: "hidden", stale: false, deleted: false });
  // No viewer (a tool counting): by id only.
  expect((await pageContext(app, "project-a", "both")).sources.every((s) => s.entry === "hidden" && !s.title)).toBe(true);
  // Who reads the space and cannot open what its pages cite: only the entry of 项目 B, never by the original's personal space.
  const reach = await citationReach(app, "project-a", "reader");
  expect(reach.citedSources).toBe(2);
  expect(reach.entries).toEqual([{ sourceId: b.id, title: "", space: "project-b", pages: [{ slug: "both", title: "两处" }], blocked: ["lead", "reader"], unknown: [], rejudgeable: false }]);
  expect((await citationReach(app, "project-a", "writer")).entries[0].title).toBe("退款方案");
  // Revoking one entry closes that one only.
  await revokeEntry(app, "writer", b.id, "");
  const after = await citationReach(app, "project-a", "reader");
  expect(after.entries).toEqual([expect.objectContaining({ sourceId: b.id, blocked: expect.arrayContaining(["lead", "reader", "writer"]), note: "分享条目已撤销" })]);
  expect((await pageContext(app, "project-a", "both", { viewer: "reader" })).sources.find((s) => s.sourceId === a.id)).toMatchObject({ entry: "active", title: "退款方案" });
});

it("引用处的条目展示和 P12 的 resolveEntry 判断一致：读不到的隐藏，撤销和删除照实说", async () => {
  const { app, original, share } = await setup();
  const people = ["writer", "lead", "reader", "outsider", OWNER];
  const a = await share("project-a"), b = await share("project-b");
  const same = async () => {
    for (const id of [a.id, b.id]) for (const who of people) {
      let expected: string;
      try {
        const v = await resolveEntry(app, who, id);
        expected = v.state === "active" ? `active:${v.title}` : v.state;
      } catch (error) {
        if (!(error instanceof HttpError) || ![403, 404].includes(error.status)) throw error;
        expected = "hidden";
      }
      const v = await entryCiteView(app, who, (await entryCite(app, id))!);
      expect([id, who, v.state === "active" ? `active:${v.title}` : v.state]).toEqual([id, who, expected]);
    }
  };
  await same();
  await setVisibility(app, original.id, "restricted");
  await same();
  await setVisibility(app, original.id, "space");
  await revokeEntry(app, "writer", b.id, "");
  await same();
  await deleteSource(app, original.id);
  await same();
});

it("核对和写作的摘录只经条目给行，以条目 id 标出；不把原件的个人空间加进可读范围", async () => {
  const { app, original, share } = await setup();
  const a = await share("project-a"), b = await share("project-b");
  const body = `[甲](src:${a.id}#L1-L2)\n[乙](src:${b.id}#L3)`;
  const forReader = await citedExcerpts(app, body, "reader", ["project-a"]);
  expect(forReader).toContain(`### src:${a.id}#L1-L2（退款方案）\n1: 第一行：先退款\n2: 第二行：再补发`);
  expect(forReader).not.toContain(b.id);
  expect(forReader).not.toContain(original.id);
  // The run's spaces must hold the entry's space; the original's own space is never consulted.
  expect(await citedExcerpts(app, body, "reader", [personalSpaceId("writer")])).toBe("");
  await writePage(app, "project-a", "refund", { meta: { title: "退款" }, body }, { commit: false });
  const lines = await entryLines(app, "project-a", "refund", [`入口 src:${b.id}#L3`], "reader", ["project-a"]);
  expect(lines).toContain(`### src:${a.id}#L1-L2（退款方案）`);
  expect(lines).not.toContain(b.id);
  expect(await entryLines(app, "project-a", null, [], "reader", ["project-a"])).toBe("");
  // The chat brief stays within the writer's own spaces.
  expect(await chatBrief(app, [original.id], { userId: "reader", scope: ["project-a"] })).toBe("");
  await revokeEntry(app, "writer", a.id, "");
  expect(await citedExcerpts(app, body, "reader", ["project-a"])).toBe(`### src:${a.id}：分享条目已撤销`);
});

it("原件改动和行移动跟着原件：引用锚、过期和改写都按原件，展示用条目 id", async () => {
  const { app, own, original, share, cites, byEntry } = await setup();
  const entry = await share("project-a");
  await writePage(app, "project-a", "refund", { meta: { title: "退款" }, body: `[依据](src:${entry.id}#L2-L2)` }, { commit: false });
  expect(await all(app.db, "select source_id, line_start from cite_anchors where holder = 'page:project-a/refund'")).toEqual([{ source_id: original.id, line_start: 2 }]);
  // A line above it: the passage moved, the page is not stale, and reads at its new line.
  await upsertSource(app, { spaceId: own, kind: "doc", uri: "notes/退款方案.md", title: "退款方案", text: "第零行：先核对\n第一行：先退款\n第二行：再补发\n第三行：周五上线" });
  expect(await staleDetailFor(app, "project-a", "reader")).toEqual([]);
  expect(await citeText(app, "page:project-a/refund", `[依据](src:${entry.id}#L2-L2)`)).toBe(`[依据](src:${entry.id}#L3)`);
  // The passage changed: stale, listed by the entry's id; a viewer who may not read it does not see it.
  await upsertSource(app, { spaceId: own, kind: "doc", uri: "notes/退款方案.md", title: "退款方案", text: "第零行：先核对\n第一行：先退款\n第二行：改成不补发\n第三行：周五上线" });
  expect(await staleDetailFor(app, "project-a", "reader")).toEqual([{ slug: "refund", sources: [expect.objectContaining({ id: entry.id, title: "退款方案", entry: "active" })] }]);
  expect((await staleDetail(app, "project-a"))[0].sources[0]).toMatchObject({ id: entry.id, title: "", uri: "", entry: "hidden" });
  expect((await listPages(app, "project-a")).find((p) => p.slug === "refund")?.staleSources).toBe(1);
  // A check run's writer is told of it by the entry, and only when they read it through the entry.
  expect(await stalePages(app, "project-a", "reader")).toEqual([{ page_id: "project-a/refund", uris: `src:${entry.id}` }]);
  await setVisibility(app, original.id, "restricted");
  expect(await staleDetailFor(app, "project-a", "reader")).toEqual([]);
  expect(await stalePages(app, "project-a", "reader")).toEqual([]);
  await setVisibility(app, original.id, "space");
  // A re-save that is not a re-check keeps each citation's own state: the entry is not mixed with the original cited directly.
  const old = (await one<{ hash: string }>(app.db, "select hash from page_cites where entry_id = ?", entry.id))!.hash;
  await savePageEdit(app, "project-a", "refund", (await readPage(app, "project-a", "refund")).meta, `[依据](src:${entry.id}#L2-L2)\n[原件](src:${original.id}#L1)`);
  const now = (await one<{ hash: string }>(app.db, "select hash from sources where id = ?", original.id))!.hash;
  expect(byEntry(await all<{ entry_id: string | null; hash: string }>(app.db, "select entry_id, hash from page_cites where page_id = 'project-a/refund'"))).toEqual([
    { entry_id: null, hash: now }, { entry_id: entry.id, hash: old },
  ]);
  await movePages(app, "project-a", [{ from: "refund", to: "flows/refund" }]);
  expect(byEntry(await all<{ entry_id: string | null; hash: string }>(app.db, "select entry_id, hash from page_cites where page_id = 'project-a/flows/refund'"))).toEqual([
    { entry_id: null, hash: now }, { entry_id: entry.id, hash: old },
  ]);
  expect((await cites("project-a/flows/refund")).map((c) => c.source_id)).toEqual([original.id, original.id]);
});

it("原件详情的“被引用”只列当前用户能读的页面", async () => {
  const { app, original, share } = await setup();
  const a = await share("project-a"), c = await share("project-c");
  await writePage(app, "project-a", "refund", { meta: { title: "退款（项目 A）" }, body: `[依据](src:${a.id}#L1)` }, { commit: false });
  await writePage(app, "project-c", "refund", { meta: { title: "退款（项目 C）" }, body: `[依据](src:${c.id}#L1)` }, { commit: false });
  const server = Fastify();
  server.addHook("onRequest", async req => { (req as { userId?: string }).userId = String(req.headers["x-user"]); });
  server.setErrorHandler((error: Error, _req, reply) => { reply.status(error instanceof HttpError ? error.status : 500).send({ error: error.message }); });
  registerSourceReadRoutes(server, app);
  const read = async (user: string) => (await server.inject({ method: "GET", url: `/api/sources/${original.id}`, headers: { "x-user": user } })).json();
  // 小王 owns the original and reads 项目 A, not 项目 C: only 项目 A's page.
  expect((await read("writer")).citedBy).toEqual([{ page_id: "project-a/refund", title: "退款（项目 A）" }]);
  expect((await read("owner")).citedBy.map((p: { page_id: string }) => p.page_id).sort()).toEqual(["project-a/refund", "project-c/refund"]);
  await server.close();
});
