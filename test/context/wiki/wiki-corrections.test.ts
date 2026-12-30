import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, expect, it } from "vitest";
import "../../../src/kernel/agent/jobs.ts";
import { createRun, getRun, startWorker, stopWorker, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { releaseBackgroundSessions } from "../../../src/kernel/agent/session/background-sessions.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { agentProfileSchema, configSchema } from "../../../src/core/config.ts";
import { all, one, run, dbTurn } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../src/core/users.ts";
import { pullTables } from "../../../src/kernel/peers/pull-data.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { correctionCandidates, correctionLessons, createCorrection, listCorrections, type Correction } from "../../../src/context/wiki/corrections.ts";
import { pageBase, readPage, writePage } from "../../../src/context/wiki/store.ts";
import { testApp } from "../../helpers.ts";

const app = await testApp();
for (const id of ["choice", "flow", "foreign", "route"]) await createSpace(app, { id, name: "示例空间" });
const controlDir = mkdtempSync(join(tmpdir(), "omem-corrections-"));
const checkFile = join(controlDir, "check"), writeFile = join(controlDir, "write");
writeFileSync(checkFile, "corrections");
writeFileSync(writeFile, "corrections");
app.config.concurrency = 1;
app.config.agents.default = "fake";
app.config.agents.profiles = [agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "wiki", FAKE_WIKI_CHECK_FILE: checkFile, FAKE_WIKI_WRITE_FILE: writeFile, FAKE_DELETE_LOG: join(controlDir, "deleted"), FAKE_EXIT_ON_DELETE: "1" } })];
const server = await startServer(app, { port: 0, quiet: true });
afterAll(async () => {
  stopWorker();
  await releaseBackgroundSessions(app);
  await server.close();
  app.db.close();
  await rm(app.home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  rmSync(controlDir, { recursive: true, force: true });
});

async function seed(space: string, slug: string, body = "正确的示例正文", kind: "ingest" | "wiki-lint" = "ingest") {
  const writer = await dbTurn(async () => {
    const writer = await createRun(app, { userId: "owner", kind, spaceId: space, title: "整理示例材料" });
    await run(app.db, "update runs set status = 'done' where id = ?", writer.id);
    return writer;
  });
  await writePage(app, space, slug, { meta: { title: slug, kind: "guide" }, body }, { base: pageBase(app, space, slug), actor: "agent", runId: writer.id, commit: false });
  return writer.id;
}
function correction(space = "choice", slug = "guides/original"): Correction {
  return { id: "selection", space_id: space, slug, wrong: "needlecorrection", right: "正确说法", by: "owner", at: new Date().toISOString(), pipeline: "ingest", status: "open", sweep_run_id: null, checked: 0, fixed: 0 };
}
const payload = { slug: "overview", wrong: "转写未取得", right: "材料里有转写" };
const ctx: ToolContext = { app, runId: null, spaceId: "route", spaces: ["route"], writable: ["route"], tools: null, actor: "agent", userId: "owner" };
async function cancelQueued() { await run(app.db, "update runs set status = 'cancelled' where status = 'queued'"); }

it("records a web correction with latest pipeline, validates input and lists it", async () => {
  await seed("route", "overview");
  const response = await server.inject({ method: "POST", url: "/api/wiki/route/corrections", payload });
  expect(response.statusCode, response.body).toBe(200);
  const saved = (await listCorrections(app, "route"))[0];
  expect(saved).toMatchObject({ ...payload, space_id: "route", by: "owner", pipeline: "ingest", status: "open", checked: 0, fixed: 0, sweep_run_id: response.json().sweepRunId });
  expect((await getRun(app, response.json().writeRuns[0])).input.instructions).toContain("转写未取得 → 应该是 材料里有转写");
  expect((await server.inject({ method: "GET", url: "/api/wiki/route/corrections" })).json()[0].id).toBe(saved.id);
  for (const data of [{ ...payload, wrong: " " }, { ...payload, right: "" }, { ...payload, slug: "missing" }]) {
    expect((await server.inject({ method: "POST", url: "/api/wiki/route/corrections", payload: data })).statusCode).toBe(data.slug === "missing" ? 404 : 400);
  }
  await writePage(app, "route", "owner-written", { meta: { title: "本人写的示例页" }, body: "旧说法" }, { actor: "user", commit: false });
  const unknown = await dbTurn(() => createCorrection(app, "route", { ...payload, slug: "owner-written" }, { userId: "owner" }));
  expect((await listCorrections(app, "route")).find((c) => c.id === unknown.id)?.pipeline).toBeNull();
  await cancelQueued();
});

it("offers correct_page as a scoped write, refuses read-only and outside spaces", async () => {
  const result = await callTool(ctx, "correct_page", { page: "overview", wrong: "口径不对", right: "使用新口径" });
  expect(result.isError, JSON.stringify(result)).toBe(false);
  const before = (await listCorrections(app, "route")).length;
  for (const [context, args] of [
    [ctx, { space: "foreign", page: "overview", wrong: "错", right: "对" }],
    [{ ...ctx, writable: [] }, { page: "overview", wrong: "错", right: "对" }],
  ] as [ToolContext, Record<string, string>][]) expect((await callTool(context, "correct_page", args)).isError).toBe(true);
  const user = await createUser(app, { id: "correction-reader", name: "示例用户" });
  await addMember(app, "route", user.id, "reader");
  const headers = { authorization: `Bearer ${await createApiToken(app, user.id, "权限测试")}` };
  for (const space of ["route", "foreign"]) {
    expect((await server.inject({ method: "GET", url: `/api/wiki/${space}/corrections`, headers })).statusCode).toBe(403);
    expect((await server.inject({ method: "POST", url: `/api/wiki/${space}/corrections`, headers, payload })).statusCode).toBe(403);
  }
  expect((await callTool({ ...ctx, userId: user.id }, "correct_page", { page: "overview", wrong: "错", right: "对" })).isError).toBe(true);
  expect(await listCorrections(app, "route")).toHaveLength(before);
  await cancelQueued();
});

it("selects latest same-pipeline pages within 90 days plus search hits, with directory priority and cap", async () => {
  await seed("choice", "guides/original", "needlecorrection");
  await seed("choice", "guides/sibling");
  await seed("choice", "elsewhere/recent");
  await seed("choice", "guides/search", "needlecorrection", "wiki-lint");
  await seed("choice", "other-search", "needlecorrection", "wiki-lint");
  await seed("foreign", "guides/foreign", "needlecorrection");
  await seed("choice", "old");
  await run(app.db, "update page_writes set at = '2000-01-01T00:00:00.000Z' where space_id = 'choice' and slug = 'old'");
  await seed("choice", "replaced");
  await seed("choice", "replaced", "正确正文", "wiki-lint");
  app.config.wiki.corrections.sweep = 15;
  const chosen = await correctionCandidates(app, correction());
  expect(new Set(chosen)).toEqual(new Set(["guides/sibling", "elsewhere/recent", "guides/search", "other-search"]));
  expect(chosen.slice(0, 2)).toEqual(expect.arrayContaining(["guides/sibling", "guides/search"]));
  app.config.wiki.corrections.sweep = 2;
  expect(await correctionCandidates(app, correction())).toEqual(expect.arrayContaining(["guides/sibling", "guides/search"]));
  app.config.wiki.corrections.sweep = 0;
  expect(await correctionCandidates(app, correction())).toEqual([]);
  app.config.wiki.corrections.sweep = 15;
});

it("handles unknown provenance using search only and applies the total cap", async () => {
  const unknown = { ...correction(), pipeline: null };
  expect(new Set(await correctionCandidates(app, unknown))).toEqual(new Set(["guides/search", "other-search"]));
  for (let i = 0; i < 22; i++) await seed("choice", `many-${i}`, "needlecorrection", "wiki-lint");
  expect(await correctionCandidates(app, unknown)).toHaveLength(15);
  app.config.wiki.corrections.sweep = 100;
  // The search's 20 hits include the corrected page, which is then excluded.
  expect(await correctionCandidates(app, unknown)).toHaveLength(19);
  app.config.wiki.corrections.sweep = 15;
});

it("keeps the last 20 short one-line lessons within their space and registers the portable table", async () => {
  for (let i = 0; i < 22; i++) await run(app.db, 'insert into page_corrections(id,space_id,slug,wrong,"right","by",at,updated_at) values(?,?,?,?,?,?,?,?)', `lesson-${i}`, "foreign", "example", `独立口径${i}\n${"长".repeat(250)}`, "独立答案", "owner", new Date(i * 1000).toISOString(), new Date().toISOString());
  const lessons = (await correctionLessons(app, "foreign")).split("\n").filter((s) => s.startsWith("- "));
  expect(lessons).toHaveLength(20);
  expect(lessons[0]).toContain("独立口径21");
  expect(lessons.every((s) => s.length <= 202)).toBe(true);
  expect(await correctionLessons(app, "flow")).toBe("");
  expect(pullTables.find((t) => t.name === "page_corrections")).toMatchObject({ key: ["id"], newer: "updated_at" });
  expect(configSchema.parse({}).wiki.corrections.sweep).toBe(15);
});

it("rewrites now, checks candidates over ACP, fixes only a matching page and notifies once with later urgency", async () => {
  await cancelQueued();
  await seed("flow", "guides/original", "错误样本");
  await seed("flow", "guides/wrong", "错误样本");
  await seed("flow", "guides/ok", "正确的示例正文");
  const created = await dbTurn(() => createCorrection(app, "flow", { slug: "guides/original", wrong: "转写未取得", right: "材料里有转写" }, { userId: "owner" }));
  await startWorker(app);
  const done = await waitForRun(app, created.sweepRunId!);
  expect(done.status, done.error ?? "").toBe("done");
  expect(done.output).toMatchObject({ checked: 2, fixed: 1, found: ["guides/wrong"] });
  expect((await listCorrections(app, "flow"))[0]).toMatchObject({ checked: 2, fixed: 1, status: "swept", pipeline: "ingest" });
  expect((await readPage(app, "flow", "guides/original")).body).toBe("示例正文\n");
  expect((await readPage(app, "flow", "guides/wrong")).body).toBe("示例正文\n");
  expect((await readPage(app, "flow", "guides/ok")).body).toBe("正确的示例正文\n");
  const fixes = done.output.writeRuns as string[];
  expect(fixes).toHaveLength(1);
  expect((await getRun(app, fixes[0])).input.instructions).toContain("说没有转写，材料里有转写");
  const events = JSON.stringify(await all(app.db, "select data from run_events where run_id in (?,?,?)", done.id, created.writeRuns[0], fixes[0]));
  expect(events).toContain("本人指正过的错误");
  expect(events).toContain("转写未取得 → 材料里有转写");
  expect(events).toContain("本人指出过这类错误");
  expect(events).not.toContain("独立口径");
  const notices = await all<{ title: string; body: string; context: string }>(app.db, "select title,body,context from notifications");
  expect(notices).toHaveLength(1);
  expect(notices[0].title).toContain("另外查了 2 页，其中 1 页有同样的问题，已经改了");
  expect(JSON.parse(notices[0].context)).toMatchObject({ urgency: "later", runId: done.id });
  expect(notices[0].body).toContain("#/wiki/flow/guides/wrong");
  expect((await getRun(app, done.id)).quiet).toBe(false);
}, 120000);

it("disables the sweep without losing the correction or sending an empty report", async () => {
  app.config.wiki.corrections.sweep = 0;
  const before = (await all(app.db, "select id from notifications")).length;
  const created = await dbTurn(() => createCorrection(app, "flow", { slug: "guides/original", wrong: "另一处错误", right: "新的口径" }, { userId: "owner" }));
  expect(created.sweepRunId).toBeNull();
  const done = await waitForRun(app, created.writeRuns[0]);
  expect(done.status, done.error ?? "").toBe("done");
  expect((await listCorrections(app, "flow"))[0]).toMatchObject({ status: "swept", checked: 0, fixed: 0 });
  expect(await all(app.db, "select id from notifications")).toHaveLength(before);
  expect(await correctionLessons(app, "flow")).toContain("另一处错误 → 新的口径");
}, 120000);

it("counts no failed repair as fixed, and reports the failure without claiming it was corrected", async () => {
  await createSpace(app, { id: "failed", name: "示例失败空间" });
  await seed("failed", "original", "错误样本");
  await seed("failed", "sibling", "错误样本");
  app.config.wiki.corrections.sweep = 15;
  writeFileSync(writeFile, "skip");
  const created = await dbTurn(() => createCorrection(app, "failed", { slug: "original", wrong: "转写未取得", right: "材料里有转写" }, { userId: "owner" }));
  const done = await waitForRun(app, created.sweepRunId!);
  writeFileSync(writeFile, "corrections");
  expect(done.status, done.error ?? "").toBe("done");
  expect(done.output).toMatchObject({ checked: 1, fixed: 0, found: ["sibling"] });
  expect((await listCorrections(app, "failed"))[0]).toMatchObject({ status: "swept", checked: 1, fixed: 0 });
  expect((await readPage(app, "failed", "sibling")).body).toBe("错误样本\n");
  const n = (await one<{ title: string }>(app.db, "select title from notifications where json_extract(context, '$.runId') = ?", done.id))!;
  expect(n.title).toContain("已改 0 页，其余未改成");
  expect(n.title).not.toContain("已经改了");
}, 120000);

it("keeps a sweep with no matching mistakes quiet and still sends one later report when pages were checked", async () => {
  await createSpace(app, { id: "clean", name: "示例正确空间" });
  await seed("clean", "original");
  await seed("clean", "sibling");
  const created = await dbTurn(() => createCorrection(app, "clean", { slug: "original", wrong: "旧口径", right: "新口径" }, { userId: "owner" }));
  const done = await waitForRun(app, created.sweepRunId!);
  expect(done.status, done.error ?? "").toBe("done");
  expect(done).toMatchObject({ quiet: true, output: { checked: 1, fixed: 0 } });
  expect((await listCorrections(app, "clean"))[0]).toMatchObject({ checked: 1, fixed: 0, status: "swept" });
  expect(await all(app.db, "select id from notifications where json_extract(context, '$.runId') = ?", done.id)).toHaveLength(1);
}, 120000);
