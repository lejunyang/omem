import { resolve } from "node:path";
import { afterAll, expect, it } from "vitest";
import "../../../../src/kernel/agent/jobs.ts";
import { getRun, listRuns, startWorker, waitForRun, type Run } from "../../../../src/kernel/agent/run/runs.ts";
import { scheduleIngest } from "../../../../src/kernel/agent/jobs.ts";
import { setChatSettings } from "../../../../src/kernel/agent/session/threads.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { now } from "../../../../src/core/util.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { adoptPending, REJUDGE, sourceRoute } from "../../../../src/context/sources/intake/archive.ts";
import { collectRecheck, sweepHoming } from "../../../../src/context/sources/intake/homing.ts";
import { noteDocLinks } from "../../../../src/context/sources/links/doc-links.ts";
import { getSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { testApp } from "../../../helpers.ts";

// The archivist through the real ACP + MCP path (test/fake-acp-agent.ts FAKE_MODE=archive): the
// host's evidence reaches the task, the agent files by it, and new evidence sends a kept source back.
const app = await testApp();
await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
await createSpace(app, { id: "project-b", name: "项目 B", kind: "project" });
app.config.agents.default = "fake";
app.config.agents.profiles = [agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "archive" } })];
const server = await startServer(app, { port: 0, quiet: true });
afterAll(() => server.close());

const page = async (space: string, slug: string, cites: string[]) => {
  await run(app.db, "insert into pages(id, space_id, slug, title, body, hash, updated_at) values(?,?,?,?,?,?,?) on conflict(id) do update set title=excluded.title, body=excluded.body, hash=excluded.hash, updated_at=excluded.updated_at", `${space}/${slug}`, space, slug, slug, "正文", "h", now());
  for (const id of cites) await run(app.db, "insert into page_cites(page_id, source_id, line_start, line_end, hash) values(?,?,1,1,'h')", `${space}/${slug}`, id);
};
const doc = (uri: string, title: string, meta: Record<string, unknown> = {}, spaceId = "personal", archive = true) =>
  upsertSource(app, { spaceId, kind: "doc", uri, title, text: `${title}\n会议记录与安排`, meta, archive });
async function finish(r: Run) {
  const done = await waitForRun(app, r.id);
  expect(done.status, done.error ?? "").toBe("done");
  return JSON.parse(String(done.output.summary)) as { id: string; again: string | null; evidence: string[]; space: string; verdict: string; error: unknown }[];
}

it("hands the archivist the evidence and files by it; contradictions and no evidence stay with a verdict", async () => {
  // A knowledge base the owner has not filed yet, a folder whose other page is already in project A. (Documents
  // of a filed knowledge base go to its space without a judgement, sources/kb-home.ts.)
  await run(app.db, "insert into wiki_spaces(id, name, status, discovered_at) values('kb1', '项目 A 知识库', 'later', ?)", now());
  await doc("https://tenant.larkoffice.com/wiki/SIBLING00001", "周会 9 月", { wikiSpaceId: "kb1", wikiParentNodeToken: "P1" }, "project-a", false);
  const wiki = await doc("https://tenant.larkoffice.com/wiki/WEEKLY000001", "周会 10 月", { wikiSpaceId: "kb1", wikiSpaceName: "项目 A 知识库", wikiPath: "项目 A / 周会", wikiParentTitle: "周会", wikiParentNodeToken: "P1" });
  const plain = await doc("note/books", "读书笔记");
  const mixed = await doc("https://tenant.larkoffice.com/docx/MIXED0000001", "排期草稿");
  const linked = await doc("https://tenant.larkoffice.com/docx/LINKED000001", "接口说明");
  await page("project-a", "plan", [mixed.id]);
  await run(app.db, "insert into items(id, space_id, kind, title, source_refs, created_at, updated_at) values('it1', 'project-b', 'todo', '核对排期', ?, ?, ?)", JSON.stringify([`src:${mixed.id}#L1`]), now(), now());
  await setChatSettings(app, "lark", "oc_b", { spaceId: "project-b" });
  await run(app.db, "insert into lark_messages(message_id, chat_id, content, create_ms) values('m1', 'oc_b', '接口说明见 https://tenant.larkoffice.com/docx/LINKED000001', 1)");
  // What storeMessages does when it captures a message (src/context/sources/links/doc-links.ts).
  await noteDocLinks(app, 'm1', 'oc_b', '接口说明见 https://tenant.larkoffice.com/docx/LINKED000001');

  // Nothing asked for 整理 here (which would judge them as it reads them): the 归属判断 run takes them.
  expect(await listRuns(app, { kind: "archive" })).toHaveLength(0);
  await adoptPending(app, 0);
  const archive = await listRuns(app, { kind: "archive" });
  expect(archive).toHaveLength(1);
  await startWorker(app);
  const out = await finish(archive[0]);
  expect(out.every((r) => !r.error)).toBe(true);
  expect(out.find((r) => r.id === wiki.id)?.evidence).toEqual(expect.arrayContaining(["wiki", "siblings"]));
  expect(out.find((r) => r.id === linked.id)?.evidence).toEqual(["linkedIn"]);

  expect((await getSource(app, wiki.id)).spaceId).toBe("project-a");
  expect((await getSource(app, linked.id)).spaceId).toBe("project-b");
  const move = (await one<{ mode: string; detail: string }>(app.db, "select mode, detail from source_moves where source_id = ? order by id desc limit 1", wiki.id))!;
  expect(move.mode).toBe("ai");
  expect(JSON.parse(move.detail)).toMatchObject({ wiki: { kb: "项目 A 知识库" }, siblings: [{ space: "project-a", n: 1 }] });

  expect((await getSource(app, plain.id)).spaceId).toBe("personal");
  expect(await sourceRoute(app, plain.id)).toMatchObject({ mode: "fallback", verdict: "personal", pending: 0 });
  expect((await getSource(app, mixed.id)).spaceId).toBe("personal");
  expect(await sourceRoute(app, mixed.id)).toMatchObject({ verdict: "unsure" });
  expect(JSON.parse((await sourceRoute(app, mixed.id))!.suggested as unknown as string).sort()).toEqual(["project-a", "project-b"]);
  // What each was judged with is kept: the same evidence does not queue it again.
  expect(await one(app.db, "select 1 from archive_evidence where source_id = ?", mixed.id)).toBeTruthy();
  expect((await collectRecheck(app)).citedByPage).toBe(0);
});

it("judges a kept source again when new evidence appears, within the nightly budget, and starts nothing without any", async () => {
  const plain = (await all<{ id: string }>(app.db, "select id from sources where uri = 'note/books'"))[0];
  await page("project-b", "reading", [plain.id]);
  const before = (await listRuns(app, { kind: "archive" })).length;
  const report = await sweepHoming(app, { budget: 5 });
  expect(report).toMatchObject({ queued: 1, left: 0, found: { citedByPage: 1 } });
  expect((await sourceRoute(app, plain.id))?.reason.startsWith(REJUDGE)).toBe(true);
  const again = (await listRuns(app, { kind: "archive" })).filter((r) => r.status !== "done");
  expect(again).toHaveLength(1);
  const out = await finish(again[0]);
  expect(out[0]).toMatchObject({ id: plain.id, space: "project-b" });
  expect(out[0].again).toContain("Wiki 页面引用");
  expect((await getSource(app, plain.id)).spaceId).toBe("project-b");

  // Nothing new: no run.
  const runs = (await listRuns(app, { kind: "archive" })).length;
  expect(await sweepHoming(app, { budget: 5 })).toMatchObject({ queued: 0 });
  expect(await listRuns(app, { kind: "archive" })).toHaveLength(runs);
  expect(runs).toBe(before + 1);
});

it("整理 judges where new material belongs in the same reading: first the judgement, then the writes, none about what went elsewhere", async () => {
  // A folder whose other page is in project A, and a personal note with no evidence.
  await doc("https://tenant.larkoffice.com/wiki/SIBLING00002", "排期 9 月", { wikiSpaceId: "kb1", wikiParentNodeToken: "P2" }, "project-a", false);
  const filed = await doc("https://tenant.larkoffice.com/wiki/PLAN00000002", "排期 10 月", { wikiSpaceId: "kb1", wikiSpaceName: "项目 A 知识库", wikiPath: "项目 A / 排期", wikiParentTitle: "排期", wikiParentNodeToken: "P2" });
  const mine = await doc("note/diary", "周末安排");
  const archives = (await listRuns(app, { kind: "archive" })).length;
  const r = (await scheduleIngest(app, "personal", [filed.id, mine.id], "飞书知识库《项目 A 知识库》"))!;
  // No 归属判断 run: the 整理 that reads them judges them.
  expect(await listRuns(app, { kind: "archive" })).toHaveLength(archives);
  await run(app.db, "update runs set not_before = null where id = ?", r.id);
  const done = await waitForRun(app, r.id);
  expect(done.status, done.error ?? "").toBe("done");
  const out = JSON.parse(String(done.output.summary)) as { early: string; results: { id: string; space: string; evidence: string[]; error: unknown; after: string }[] };
  // Writing about a source before judging it is refused at the tool.
  expect(out.early).toContain("还没判断归属");
  const byId = Object.fromEntries(out.results.map((x) => [x.id, x]));
  expect(byId[filed.id]).toMatchObject({ space: "project-a", error: null });
  expect(byId[filed.id].evidence).toContain("siblings");
  expect(byId[mine.id]).toMatchObject({ space: "personal", error: null, after: "ok" });
  // Filed elsewhere: nothing more written about it here; project A's 整理 reads it, told why.
  expect(byId[filed.id].after).toContain("已归到空间 project-a");
  expect((await getSource(app, filed.id)).spaceId).toBe("project-a");
  expect(JSON.parse((await one<{ detail: string }>(app.db, "select detail from source_moves where source_id = ? order by id desc limit 1", filed.id))!.detail)).toMatchObject({ judgedIn: "ingest", run: r.id });
  const there = (await listRuns(app, { kind: "ingest", status: "queued" })).find((x) => x.spaceId === "project-a")!;
  expect(there.input.sourceIds).toEqual([filed.id]);
  expect(JSON.stringify(there.input)).toContain("从 personal 归到这里（整理读它时的判断）：旁证都指向这个空间");
  expect(await sourceRoute(app, mine.id)).toMatchObject({ pending: 0, verdict: "personal" });
  // What this run read is the kept note only; the filed one is read in project A.
  expect(await one(app.db, "select 1 from kv where key = ?", `ingest_read:owner:${mine.id}`)).toBeTruthy();
  expect(await one(app.db, "select 1 from kv where key = ?", `ingest_read:owner:${filed.id}`)).toBeFalsy();
  expect((await getRun(app, r.id)).input.judge).toEqual([filed.id, mine.id]);
  expect(await listRuns(app, { kind: "archive" })).toHaveLength(archives);
});
