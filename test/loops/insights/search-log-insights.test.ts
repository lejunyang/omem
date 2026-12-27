import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { queryPlan } from "../../db-backends.ts";
import { testBackend } from "../../test-database.ts";
import { exec, run, tx } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { createUser, addMember, createApiToken, personalSpaceId } from "../../../src/core/users.ts";
import { insightBreakdown, insights, type Filters } from "../../../src/loops/insights/insights.ts";
import { searchFunnel, searchMisses, searchMissSummary } from "../../../src/loops/insights/search-funnel.ts";
import { RUN_DATA_DAYS } from "../../../src/kernel/base/retention.ts";
import { startServer } from "../../../src/app/http/server.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
const from = "2026-12-01T00:00:00.000Z", to = "2026-12-06T00:00:00.000Z";
const old = "2026-11-01T00:00:00.000Z";
async function setup() { const app = await testApp(); app.config.timezone = "UTC"; apps.push(app); return app; }
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
async function page(app: Awaited<ReturnType<typeof setup>>, ids: string | string[], space = "personal", at = old) {
  const rows = [ids].flat();
  await run(app.db, "insert into pages(id,space_id,slug,title,body,hash,updated_at,created_at) values " + rows.map(() => "(?,?,?,?,?,?,?,?)").join(","),
    ...rows.flatMap(id => [`${space}/${id}`, space, id, `页面 ${id}`, "", id, at, at]));
}
async function memory(app: Awaited<ReturnType<typeof setup>>, ids: string | string[]) {
  const rows = [ids].flat();
  await run(app.db, "insert into memories(id,space_id,kind,content,created_at,updated_at) values " + rows.map(() => "(?,'personal','fact',?,?,?)").join(","),
    ...rows.flatMap(id => [id, `记忆 ${id}`, old, old]));
}
async function definition(app: Awaited<ReturnType<typeof setup>>, ids: string | string[]) {
  const rows = [ids].flat();
  await run(app.db, "insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at) values " + rows.map(() => "(?,'personal','work',?,?,?,?,?,?)").join(","),
    ...rows.flatMap(id => [id, `work/数据/口径/示例系统/${id}.md`, `口径 ${id}`, id, "", old, old]));
}
const insertLogs = "insert into search_log(id,at,run_id,user_id,purpose,query,query_hash,spaces,results,opened,cited,opened_other) values ";
const logRow = "(?,?,?,?,'answer',?,'hash',1,?,?,?,?)";
function logValues(id: string, runId: string, refs: string[], opened: string[] = [], cited: string[] = [], other = 0, space = "personal", user = "owner", at = "2026-12-02T00:00:00.000Z") {
  const results = refs.map((ref, i) => ({ kind: ref.startsWith("page:") ? "page" : ref.startsWith("mem:") ? "memory" : "chunk", ref, space, rank: i + 1, score: 1, via: ["全文"] }));
  return [id, at, runId, user, `查询 ${id}`, JSON.stringify(results), JSON.stringify(opened), JSON.stringify(cited), other];
}
const log = (app: Awaited<ReturnType<typeof setup>>, ...args: Parameters<typeof logValues>) => run(app.db, insertLogs + logRow, ...logValues(...args));
async function task(app: Awaited<ReturnType<typeof setup>>, id: string, runId: string, outcome: string, corrections = 0, supplements = 0) {
  await run(app.db, "insert into reply_tasks(id,place,title,first_at,last_at,outcome,corrections,supplements,run_id,created_at,updated_at) values(?,'conversation',?,?,?,?,?,?,?, ?,?)", id, `事项 ${id}`, from, from, outcome, corrections, supplements, "sweep", from, from);
  await run(app.db, "insert into reply_outcomes(run_id,at,task_id,due_at) values(?,?,?,?)", runId, from, id, from);
}
async function fixture() {
  const app = await setup();
  for (const id of ["p1", "p2", "p3"]) await page(app, id);
  await page(app, "p4", "personal", "2026-12-01T00:00:00.000Z");
  await memory(app, "m1"); await memory(app, "m2"); await definition(app, "d1"); await definition(app, "d2");
  await log(app, "s1", "used", ["page:personal/p1", "page:personal/p2", "mem:m1", "src:d1"], ["page:personal/p1", "src:d1"], ["page:personal/p1", "mem:m1"]);
  await log(app, "s2", "used", []);
  await log(app, "s3", "missed1", []);
  await log(app, "s4", "missed2", ["page:personal/p2"]);
  await log(app, "s5", "other", [], [], [], 1);
  await task(app, "t1", "missed1", "unfinished", 1); await task(app, "t2", "missed2", "done", 0, 1);
  await task(app, "t3", "used", "unfinished");
  return app;
}

describe("search log insights", () => {
  it("lists frequently returned unopened Wiki pages and their counts within the visible page scope", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const app = await setup();
    const at = new Date(Date.now() - 7 * 86400_000).toISOString();
    await createSpace(app, { id: "team", name: "项目 A" });
    await createUser(app, { id: "member", name: "项目成员" });
    await addMember(app, "team", "member", "reader");
    await page(app, "a/b", "team", at);
    await page(app, "other", "personal", at);
    for (let i = 0; i < 11; i++) {
      await log(app, `team${i}`, "r1", ["page:team/a/b"], [], [], 0, "team", "owner", at);
      if (i < 10) await log(app, `own${i}`, "r2", ["page:personal/other"], [], [], 0, "personal", "owner", at);
    }
    const key = "knowledge:unopenedPages";
    const metric = async (viewer: string, filters: Filters = {}, kind = "all") => (await insights(app, viewer, filters,
      { sections: ["knowledge"], params: { knowledge: { kind } } })).sections[0].metrics.find(m => m.key === key);
    const team = { space: "team", compare: true, from: new Date().toISOString().slice(0, 10) };
    expect(await metric("owner")).toMatchObject({ label: "常被搜到却没人打开的页", value: 2 });
    const pages = await metric("owner", team, "page");
    expect(pages?.value).toBe(1);
    expect(pages?.previous).toBeUndefined();
    const detail = await insightBreakdown(app, "owner", team, key);
    expect(detail.previous).toBeUndefined();
    expect(detail.records).toMatchObject([{ id: "team/a/b", link: "#/wiki/team/a/b", value: 11 }]);
    expect(await metric("owner", team, "memory")).toBeUndefined();
    expect(await metric("owner", { by: "user:owner" })).toBeUndefined();
    expect(await metric("member", team)).toBeUndefined();
    vi.setSystemTime(Date.parse(at) + 31 * 86400_000);
    expect(await metric("owner")).toBeUndefined();
  });
  it("deduplicates the three funnels and lists old unseen knowledge with lifetime observations", async () => {
    const app = await fixture();
    const f = await searchFunnel(app, { from, to, spaces: null });
    expect(f.byKind).toEqual({ page: { total: 4, found: 2, opened: 1, cited: 1, neverFound: 1 }, memory: { total: 2, found: 1, opened: 0, cited: 1, neverFound: 1 }, definition: { total: 2, found: 1, opened: 1, cited: 0, neverFound: 1 } });
    expect(f.neverFound.map(r => r.ref)).toEqual(["mem:m2", "page:personal/p3", "src:d2"]);
    expect(f.neverFound.every(r => r.title && r.writtenAt === old)).toBe(true);
    await run(app.db, "delete from search_log");
    expect((await searchFunnel(app, { from, to, spaces: null })).byKind.page).toMatchObject({ found: 0, neverFound: 1 });
  });
  it("counts empty opens and whole runs, joins distinct tasks, and limits the candidate list", async () => {
    const app = await fixture();
    const summary = await searchMissSummary(app, { from, to });
    expect(summary).toEqual({ searches: 5, unopened: 3, unopenedRate: 0.6, runs: 4, unopenedRuns: 2, tasks: { total: 2, unfinished: 1, corrected: 1, supplement: 1 } });
    const result = await searchMisses(app, { from, to, limit: 2 });
    expect(result.summary).toEqual(summary);
    expect(result.candidates).toHaveLength(2);
    const whole = (await searchMisses(app, { from, to })).candidates.filter(r => r.wholeRun);
    expect(whole).toHaveLength(2); expect(whole.every(r => r.tasks.length === 1)).toBe(true);
    await log(app, "earlier", "missed1", [], [], [], 1, "personal", "owner", "2026-11-30T00:00:00.000Z");
    expect((await searchMissSummary(app, { from, to })).unopenedRuns).toBe(1);
    expect((await searchMissSummary(app, { from: to, to: "2026-12-07T00:00:00Z" })).unopenedRate).toBeNull();
  });
  it("keeps the first fifty old unseen entries and uses an indexed retention window", async () => {
    const app = await setup(); for (let i = 0; i < 60; i++) await page(app, `p${i}`);
    const f = await searchFunnel(app, { from, to, spaces: null });
    expect(f.byKind.page.neverFound).toBe(60); expect(f.neverFound).toHaveLength(50);
    const plan = await queryPlan(app.db, "select * from search_log where at >= ? and at < ?", [from, to], ["search_log_at"]);
    if (plan.sqlite !== null) expect(plan.sqlite).toContain("search_log_at");
  });
  it("serves authenticated funnel data for visible spaces and own searches, with owner-only misses", async () => {
    const app = await setup();
    await createSpace(app, { id: "team", name: "项目 A" }); await createSpace(app, { id: "private", name: "项目 B" });
    await createUser(app, { id: "member", name: "项目成员" }); await addMember(app, "team", "member", "reader");
    await page(app, "shared", "team"); await page(app, "hidden", "private");
    await log(app, "member", "mr", ["page:team/shared"], ["page:team/shared"], [], 0, "team", "member");
    await log(app, "owner", "or", ["page:private/hidden"], [], [], 0, "private");
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const token = await createApiToken(app, "member", "test");
      const headers = { authorization: `Bearer ${token}` };
      const path = "/api/insights/search-funnel?from=2026-12-01&to=2026-12-05";
      const r = await server.inject({ url: path, headers });
      expect(r.statusCode).toBe(200); expect(r.json().byKind.page).toMatchObject({ total: 1, found: 1, opened: 1 });
      expect(JSON.stringify(r.json())).not.toContain("private");
      expect((await server.inject({ url: path + "&space=private", headers })).statusCode).toBe(403);
      expect((await server.inject({ url: "/api/insights/search-misses", headers })).statusCode).toBe(403);
      expect((await server.inject({ url: "/api/insights/search-misses?from=2026-12-01&to=2026-12-05&limit=1" })).statusCode).toBe(200);
      expect((await server.inject({ url: path + "&space=team" })).json().byKind.page.total).toBe(1);
      expect((await server.inject({ url: "/api/insights/search-misses?limit=201" })).statusCode).toBe(400);

      const personal = personalSpaceId("member");
      for (const [id, space, scope] of [["visible", "team", ["team"]], ["hidden", personal, [personal]], ["mixed", "team", ["team", personal]]] as const) {
        await run(app.db, "insert into runs(id,user_id,kind,status,created_at,space_id,scope) values(?,'member','ask','done',?,?,?)", id, from, space, JSON.stringify(scope));
        await log(app, id, id, id === "mixed" ? ["page:team/shared"] : [], [], [], 0, space, "member", id === "visible" ? from : "2026-12-04T00:00:00.000Z");
        await task(app, "task-" + id, id, "unfinished");
        await run(app.db, "insert into distill_leads(id,kind,ref_id,space_id,created_at,settled_at,outcome,miss) values(?,'miss',?,?,?,?,'nothing',?)",
          id, id, space, from, from, JSON.stringify({ queries: [{ query: id, hash: id, eligible: true }] }));
      }
      const query = "?from=2026-12-01&to=2026-12-05";
      const misses = "/api/insights/search-misses" + query;
      const gaps = "/api/insights/knowledge-gaps" + query;
      expect((await server.inject(misses)).body).toContain("task-hidden");
      app.config.members.ownerSeesPersonal = false;
      const limited = (await server.inject(misses + "&limit=1")).json();
      expect(limited.summary).toMatchObject({ searches: 1, unopened: 1, unopenedRuns: 1, tasks: { total: 1 } });
      expect(limited.candidates).toMatchObject([{ runId: "visible", tasks: [{ id: "task-visible" }] }]);
      const visible = (await server.inject(gaps)).json();
      expect(visible.gaps).toMatchObject([{ runId: "visible" }]);
      expect((await server.inject(gaps + "&space=" + personal)).statusCode).toBe(403);
      const funnel = (await server.inject(path)).json();
      expect(funnel.observation.retentionDays).toBe(RUN_DATA_DAYS);
      expect(funnel.byKind.page.found).toBe(0);
      const section = (await insights(app, "owner", { from: "2026-12-01", to: "2026-12-05" }, { sections: ["knowledge"] })).sections[0];
      expect(section.metrics.find(m => m.key === "knowledge:searches")?.value).toBe(1);
      expect(section.metrics.find(m => m.key === "knowledge:funnel:page:total")?.note).toContain(String(RUN_DATA_DAYS));
    } finally { await server.close(); }
  });
  it("queries sixty thousand searches within seconds without reading run events", async () => {
    const app = await setup();
    await tx(app.db, async () => {
      for (let i = 0; i < 2000; i += 100) await page(app, Array.from({ length: 100 }, (_, n) => `p${i + n}`));
      for (let i = 0; i < 4000; i += 100) await memory(app, Array.from({ length: 100 }, (_, n) => `m${i + n}`));
      for (let i = 0; i < 1000; i += 100) await definition(app, Array.from({ length: 100 }, (_, n) => `d${i + n}`));
      const sql = insertLogs + Array(100).fill(logRow).join(",");
      for (let start = 0; start < 60000; start += 100) {
        const rows = Array.from({ length: 100 }, (_, offset) => {
          const i = start + offset;
          const refs = [`page:personal/p${i % 2000}`, `mem:m${i % 4000}`, `src:d${i % 1000}`];
          return logValues(`s${i}`, `r${Math.floor(i/3)}`, [...refs, ...refs, ...refs, `src:other${i % 10000}`], i % 3 === 0 ? [refs[0]] : [], i % 3 === 0 ? [refs[0]] : []);
        });
        await run(app.db, sql, ...rows.flat());
      }
    });
    // PostgreSQL 在这批行提交前自动统计过的话，会把表当成空的，直到下一次统计。搬库结束时也这样更新一次。
    if (testBackend === "postgres") await exec(app.db, "analyze");
    const start = performance.now(); const funnel = await searchFunnel(app, { from, to, spaces: null }); const funnelMs = performance.now() - start;
    const next = performance.now(); const misses = await searchMisses(app, { from, to, limit: 50 }); const missesMs = performance.now() - next;
    console.log(`search-log benchmark: 60000 searches, 10 results; funnel=${funnelMs.toFixed(1)}ms, misses=${missesMs.toFixed(1)}ms`);
    expect(funnel.byKind.page.found).toBe(2000); expect(misses.summary.searches).toBe(60000);
    // 外部数据库上展开六万份结果列表更慢：MySQL 实测 2.3～4.1 秒。查询走读连接，不挡别的请求。
    const limit = testBackend === "sqlite" ? 2000 : 8000;
    expect(funnelMs).toBeLessThan(limit); expect(missesMs).toBeLessThan(limit);
  }, 120_000);
});
