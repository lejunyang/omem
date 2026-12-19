import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { queryPlan } from "../../db-backends.ts";
import { run, tx } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { createUser, addMember, createApiToken } from "../../../src/core/users.ts";
import { insightBreakdown, insights, type Filters } from "../../../src/loops/insights/insights.ts";
import { searchFunnel, searchMisses, searchMissSummary } from "../../../src/loops/insights/search-funnel.ts";
import { startServer } from "../../../src/app/http/server.ts";

const apps: ReturnType<typeof testApp>[] = [];
const from = "2026-12-01T00:00:00.000Z", to = "2026-12-06T00:00:00.000Z";
const old = "2026-11-01T00:00:00.000Z";
function setup() { const app = testApp(); app.config.timezone = "UTC"; apps.push(app); return app; }
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
function page(app: ReturnType<typeof setup>, id: string, space = "personal", at = old) {
  run(app.db, "insert into pages(id,space_id,slug,title,body,hash,updated_at,created_at) values(?,?,?,?,?,?,?,?)", `${space}/${id}`, space, id, `页面 ${id}`, "", id, at, at);
}
function memory(app: ReturnType<typeof setup>, id: string) {
  run(app.db, "insert into memories(id,space_id,kind,content,created_at,updated_at) values(?,'personal','fact',?,?,?)", id, `记忆 ${id}`, old, old);
}
function definition(app: ReturnType<typeof setup>, id: string) {
  run(app.db, "insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at) values(?,'personal','work',?,?,?,?,?,?)", id, `work/数据/口径/示例系统/${id}.md`, `口径 ${id}`, id, "", old, old);
}
function log(app: ReturnType<typeof setup>, id: string, runId: string, refs: string[], opened: string[] = [], cited: string[] = [], other = 0, space = "personal", user = "owner", at = "2026-12-02T00:00:00.000Z") {
  const results = refs.map((ref, i) => ({ kind: ref.startsWith("page:") ? "page" : ref.startsWith("mem:") ? "memory" : "chunk", ref, space, rank: i + 1, score: 1, via: ["全文"] }));
  run(app.db, "insert into search_log(id,at,run_id,user_id,purpose,query,query_hash,spaces,results,opened,cited,opened_other) values(?,?,?,?,'answer',?,'hash',1,?,?,?,?)", id, at, runId, user, `查询 ${id}`, JSON.stringify(results), JSON.stringify(opened), JSON.stringify(cited), other);
}
function task(app: ReturnType<typeof setup>, id: string, runId: string, outcome: string, corrections = 0, supplements = 0) {
  run(app.db, "insert into reply_tasks(id,place,title,first_at,last_at,outcome,corrections,supplements,run_id,created_at,updated_at) values(?,'conversation',?,?,?,?,?,?,?, ?,?)", id, `事项 ${id}`, from, from, outcome, corrections, supplements, "sweep", from, from);
  run(app.db, "insert into reply_outcomes(run_id,at,task_id,due_at) values(?,?,?,?)", runId, from, id, from);
}
function fixture() {
  const app = setup();
  for (const id of ["p1", "p2", "p3"]) page(app, id);
  page(app, "p4", "personal", "2026-12-01T00:00:00.000Z");
  memory(app, "m1"); memory(app, "m2"); definition(app, "d1"); definition(app, "d2");
  log(app, "s1", "used", ["page:personal/p1", "page:personal/p2", "mem:m1", "src:d1"], ["page:personal/p1", "src:d1"], ["page:personal/p1", "mem:m1"]);
  log(app, "s2", "used", []);
  log(app, "s3", "missed1", []);
  log(app, "s4", "missed2", ["page:personal/p2"]);
  log(app, "s5", "other", [], [], [], 1);
  task(app, "t1", "missed1", "unfinished", 1); task(app, "t2", "missed2", "done", 0, 1);
  task(app, "t3", "used", "unfinished");
  return app;
}

describe("search log insights", () => {
  it("lists frequently returned unopened Wiki pages and their counts within the visible page scope", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const app = setup();
    const at = new Date(Date.now() - 7 * 86400_000).toISOString();
    createSpace(app, { id: "team", name: "项目 A" });
    createUser(app, { id: "member", name: "项目成员" });
    addMember(app, "team", "member", "reader");
    page(app, "a/b", "team", at);
    page(app, "other", "personal", at);
    for (let i = 0; i < 11; i++) {
      log(app, `team${i}`, "r1", ["page:team/a/b"], [], [], 0, "team", "owner", at);
      if (i < 10) log(app, `own${i}`, "r2", ["page:personal/other"], [], [], 0, "personal", "owner", at);
    }
    const key = "knowledge:unopenedPages";
    const metric = (viewer: string, filters: Filters = {}, kind = "all") => insights(app, viewer, filters,
      { sections: ["knowledge"], params: { knowledge: { kind } } }).sections[0].metrics.find(m => m.key === key);
    const team = { space: "team", compare: true, from: new Date().toISOString().slice(0, 10) };
    expect(metric("owner")).toMatchObject({ label: "常被搜到却没人打开的页", value: 2 });
    const pages = metric("owner", team, "page");
    expect(pages?.value).toBe(1);
    expect(pages?.previous).toBeUndefined();
    const detail = insightBreakdown(app, "owner", team, key);
    expect(detail.previous).toBeUndefined();
    expect(detail.records).toMatchObject([{ id: "team/a/b", link: "#/wiki/team/a/b", value: 11 }]);
    expect(metric("owner", team, "memory")).toBeUndefined();
    expect(metric("owner", { by: "user:owner" })).toBeUndefined();
    expect(metric("member", team)).toBeUndefined();
    vi.setSystemTime(Date.parse(at) + 31 * 86400_000);
    expect(metric("owner")).toBeUndefined();
  });
  it("deduplicates the three funnels and lists old unseen knowledge with lifetime observations", () => {
    const app = fixture();
    const f = searchFunnel(app, { from, to, spaces: null });
    expect(f.byKind).toEqual({ page: { total: 4, found: 2, opened: 1, cited: 1, neverFound: 1 }, memory: { total: 2, found: 1, opened: 0, cited: 1, neverFound: 1 }, definition: { total: 2, found: 1, opened: 1, cited: 0, neverFound: 1 } });
    expect(f.neverFound.map(r => r.ref)).toEqual(["mem:m2", "page:personal/p3", "src:d2"]);
    expect(f.neverFound.every(r => r.title && r.writtenAt === old)).toBe(true);
    run(app.db, "delete from search_log");
    expect(searchFunnel(app, { from, to, spaces: null }).byKind.page).toMatchObject({ found: 0, neverFound: 1 });
  });
  it("counts empty opens and whole runs, joins distinct tasks, and limits the candidate list", () => {
    const app = fixture();
    const summary = searchMissSummary(app, { from, to });
    expect(summary).toEqual({ searches: 5, unopened: 3, unopenedRate: 0.6, runs: 4, unopenedRuns: 2, tasks: { total: 2, unfinished: 1, corrected: 1, supplement: 1 } });
    const result = searchMisses(app, { from, to, limit: 2 });
    expect(result.summary).toEqual(summary);
    expect(result.candidates).toHaveLength(2);
    const whole = searchMisses(app, { from, to }).candidates.filter(r => r.wholeRun);
    expect(whole).toHaveLength(2); expect(whole.every(r => r.tasks.length === 1)).toBe(true);
    log(app, "earlier", "missed1", [], [], [], 1, "personal", "owner", "2026-11-30T00:00:00.000Z");
    expect(searchMissSummary(app, { from, to }).unopenedRuns).toBe(1);
    expect(searchMissSummary(app, { from: to, to: "2026-12-07T00:00:00Z" }).unopenedRate).toBeNull();
  });
  it("keeps the first fifty old unseen entries and uses an indexed retention window", () => {
    const app = setup(); for (let i = 0; i < 60; i++) page(app, `p${i}`);
    const f = searchFunnel(app, { from, to, spaces: null });
    expect(f.byKind.page.neverFound).toBe(60); expect(f.neverFound).toHaveLength(50);
    const plan = queryPlan(app.db, "select * from search_log where at >= ? and at < ?", [from, to], ["search_log_at"]);
    if (plan.sqlite !== null) expect(plan.sqlite).toContain("search_log_at");
  });
  it("serves authenticated funnel data for visible spaces and own searches, with owner-only misses", async () => {
    const app = setup();
    createSpace(app, { id: "team", name: "项目 A" }); createSpace(app, { id: "private", name: "项目 B" });
    createUser(app, { id: "member", name: "项目成员" }); addMember(app, "team", "member", "reader");
    page(app, "shared", "team"); page(app, "hidden", "private");
    log(app, "member", "mr", ["page:team/shared"], ["page:team/shared"], [], 0, "team", "member");
    log(app, "owner", "or", ["page:private/hidden"], [], [], 0, "private");
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const token = createApiToken(app, "member", "test");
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
    } finally { await server.close(); }
  });
  it("queries sixty thousand searches under two seconds without reading run events", () => {
    const app = setup();
    tx(app.db, () => {
      for (let i = 0; i < 2000; i++) page(app, `p${i}`);
      for (let i = 0; i < 4000; i++) memory(app, `m${i}`);
      for (let i = 0; i < 1000; i++) definition(app, `d${i}`);
      for (let i = 0; i < 60000; i++) {
        const refs = [`page:personal/p${i % 2000}`, `mem:m${i % 4000}`, `src:d${i % 1000}`];
        log(app, `s${i}`, `r${Math.floor(i/3)}`, [...refs, ...refs, ...refs, `src:other${i % 10000}`], i % 3 === 0 ? [refs[0]] : [], i % 3 === 0 ? [refs[0]] : []);
      }
    });
    const start = performance.now(); const funnel = searchFunnel(app, { from, to, spaces: null }); const funnelMs = performance.now() - start;
    const next = performance.now(); const misses = searchMisses(app, { from, to, limit: 50 }); const missesMs = performance.now() - next;
    console.log(`search-log benchmark: 60000 searches, 10 results; funnel=${funnelMs.toFixed(1)}ms, misses=${missesMs.toFixed(1)}ms`);
    expect(funnel.byKind.page.found).toBe(2000); expect(misses.summary.searches).toBe(60000);
    expect(funnelMs).toBeLessThan(2000); expect(missesMs).toBeLessThan(2000);
  }, 60000);
});
