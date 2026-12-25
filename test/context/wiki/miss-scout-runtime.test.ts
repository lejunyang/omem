import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { testApp, readyHome, writeHomeConfig } from "../../helpers.ts";
import type { App } from "../../../src/core/app.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { __testHandlers as handlers, createRun, getRun, stopWorker, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { callTool, revokeToolToken, toolContextForToken, type ToolContext } from "../../../src/agents/tools.ts";
import { createUser, addMember } from "../../../src/core/users.ts";
import { createSpace, relateSpaces } from "../../../src/core/spaces.ts";
import { ensureDefaultSchedules, listSchedules } from "../../../src/kernel/runs/scheduler.ts";
import { now, sha256 } from "../../../src/core/util.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { scheduleScout, settleScouts } from "../../../src/context/wiki/distill.ts";
import { queueMissLeads } from "../../../src/context/wiki/miss-leads.ts";
import { planMissScout, scheduleMissScout } from "../../../src/context/wiki/miss-scout.ts";
import { loadRole, prepareRun } from "../../../src/kernel/agent/run/runner.ts";
import { boot } from "../../../src/main.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { releaseAll } from "../../../src/kernel/agent/session/sessions.ts";

const apps: App[] = [];
const fake = (env: Record<string, string> = {}) => agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath,
  args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "search-log", ...env } });
function setup() {
  const app = testApp(); apps.push(app); ensureDefaultSchedules(app);
  app.config.agents.default = "fake"; app.config.agents.profiles = [fake()];
  return app;
}
afterEach(() => { releaseAll(); for (const app of apps.splice(0)) app.db.close(); });
function seed(app: App, n = 1, space = "personal", user = "owner") {
  const at = new Date(Date.now() - 3600_000).toISOString();
  for (let i = 0; i < n; i++) {
    const r = createRun(app, { kind: "ask", spaceId: space, userId: user, title: "服务协议" });
    run(app.db, "update runs set status='done' where id=?", r.id);
    run(app.db, "insert into search_log(id,at,run_id,user_id,purpose,query,query_hash) values(?,?,?,?,'answer',?,?)", r.id, at, r.id, user, `服务协议怎么续期${i}`, sha256(`服务协议怎么续期${i}`));
  }
  queueMissLeads(app);
  return all<{ id: string }>(app.db, "select id from distill_leads where kind='miss' and space_id=? order by created_at,ref_id", space).map(l => l.id);
}
const toolCtx = (app: App, runId: string): ToolContext => ({ app, runId, spaceId: "personal", spaces: ["personal", "team", "shared"],
  writable: ["personal", "team", "shared"], tools: new Set(["add_asks", "settle_leads", "nominate_distill"]), actor: "agent", userId: "owner", role: "miss-scout" });
const textOf = (r: Awaited<ReturnType<typeof callTool>>) => r.text;
const handleScout = (app: App, runId: string) => handlers.get("miss-scout")!({ app, run: getRun(app, runId), signal: new AbortController().signal, event: () => {}, output: () => {} });

describe("miss-scout runtime", () => {
  it("defaults the timer off; manual and dry-run share daily and parallel caps", async () => {
    const app = setup(); seed(app, 35);
    expect(listSchedules(app).find(s => s.id === "miss-scout")?.enabled).toBe(false);
    expect(await scheduleScout(app)).toEqual([]);
    const before = all(app.db, "select * from distill_leads");
    const preview = planMissScout(app, { limit: 15 });
    const output = execFileSync(process.execPath, ["src/cli.ts", "--home", app.home, "wiki", "miss-scout", "--limit", "15", "--dry-run"], { encoding: "utf8" });
    expect(JSON.parse(output).map((c: { id: string }) => c.id)).toEqual(preview.map(c => c.id));
    expect(all(app.db, "select * from distill_leads")).toEqual(before);
    const jobs = await scheduleMissScout(app, { limit: 15 });
    expect(jobs.map(j => (j.input.leads as string[]).length)).toEqual([10, 5]);
    expect(jobs.flatMap(j => j.input.leads as string[])).toEqual(preview.map(c => c.id));
    expect(await scheduleMissScout(app)).toEqual([]);
    for (const job of jobs) run(app.db, "update runs set status='done' where id=?", job.id);
    // Six runs maximum even after earlier jobs leave the slots; one missing batch gets a second try.
    for (let i = 0; i < 2; i++) {
      const next = await scheduleMissScout(app, { limit: 20 });
      expect(next).toHaveLength(2);
      for (const j of next) run(app.db, "update runs set status='done' where id=?", j.id);
    }
    expect(await scheduleMissScout(app)).toEqual([]);
    expect(one(app.db, "select count(*) n from runs where kind='miss-scout'")).toEqual({ n: 6 });
  });

  it("previews new candidates without creating leads and rejects invalid limits", () => {
    const app = setup(); seed(app);
    run(app.db, "delete from distill_leads");
    const output = execFileSync(process.execPath, ["src/cli.ts", "--home", app.home, "wiki", "miss-scout", "--limit", "5", "--dry-run"], { encoding: "utf8" });
    expect(JSON.parse(output)).toHaveLength(1);
    expect(all(app.db, "select * from distill_leads")).toEqual([]);
    expect(() => execFileSync(process.execPath, ["src/cli.ts", "--home", app.home, "wiki", "miss-scout", "--limit", "0", "--dry-run"], { stdio: "pipe" })).toThrow();
  });

  it("reports an unavailable AI before writing leads or consuming the daily allowance", async () => {
    const app = setup(); seed(app); run(app.db, "delete from distill_leads");
    app.config.agents.capacity.limits = [{ profile: "fake", max: 0 }];
    expect(planMissScout(app, { limit: 5 })).toHaveLength(1);
    await expect(scheduleMissScout(app, { limit: 5 })).rejects.toThrow("并行上限设成了 0");
    expect(all(app.db, "select id from distill_leads")).toEqual([]);
    expect(all(app.db, "select id from runs where kind='miss-scout'")).toEqual([]);
    writeHomeConfig(app.home, { agents: app.config.agents });
    let stderr = "";
    try {
      execFileSync(process.execPath, ["src/cli.ts", "--home", app.home, "wiki", "miss-scout", "--limit", "5"], { encoding: "utf8", stdio: "pipe" });
    } catch (e) { stderr = String((e as { stderr: string }).stderr); }
    expect(stderr).toContain("miss-scout 的 AI 暂不可用：并行上限设成了 0");
    expect(stderr).not.toContain("没有候选");
    expect(all(app.db, "select id from distill_leads")).toEqual([]);
    expect(planMissScout(app, { limit: 5 })).toHaveLength(1);
  });

  it("uses configured daily limits, starts automatically only after enabling, and batches one space", async () => {
    const app = setup(); createSpace(app, { id: "team", name: "项目 A" }); seed(app, 12); seed(app, 12, "team");
    run(app.db, "update schedules set enabled=1,config='{\"batchesPerDay\":1}' where id='miss-scout'");
    const jobs = await scheduleScout(app, Date.now(), { only: "miss-scout" });
    expect(jobs).toHaveLength(1);
    const spaces = all(app.db, "select distinct space_id from distill_leads where run_id=?", jobs[0].id);
    expect(spaces).toHaveLength(1);
    expect((jobs[0].input.leads as string[]).length).toBe(10);
    expect(await scheduleMissScout(app)).toEqual([]);
  });

  it("keeps the original asker and recorded scope in separate batches, including dry-run", async () => {
    const app = setup(); createSpace(app, { id: "shared", name: "项目 A" });
    createUser(app, { id: "member", name: "测试成员" }); addMember(app, "shared", "member", "reader");
    seed(app, 2, "shared"); seed(app, 2, "shared", "member");
    const preview = planMissScout(app, { limit: 20 });
    const jobs = await scheduleMissScout(app, { limit: 20 });
    expect(jobs).toHaveLength(2);
    expect(jobs.flatMap(j => j.input.leads as string[])).toEqual(preview.map(c => c.id));
    for (const job of jobs) expect(all(app.db, `select distinct json_extract(miss,'$.userId') userId
      from distill_leads where run_id=?`, job.id)).toHaveLength(1);
  });

  it("keeps additional read spaces out of the write scope", () => {
    const app = setup(); createSpace(app, { id: "team", name: "项目 A" });
    app.baseUrl = "http://127.0.0.1:4317";
    const prepared = prepareRun(app, { actor: { role: "miss-scout" }, spaceId: "personal", spaces: ["personal"],
      readScope: ["personal", "team"], alsoRead: ["personal", "team"], userId: "owner", runId: null });
    const context = toolContextForToken(app, prepared.token)!;
    expect(context.spaces).toEqual(["personal", "team"]);
    expect(context.writable).toEqual(["personal"]);
    revokeToolToken(prepared.token);
  });

  it.each(["manual", "automatic"])("skips revoked leads before %s scheduling without hiding the next readable lead", async mode => {
    const app = setup(); createSpace(app, { id: "shared", name: "项目 A" });
    createUser(app, { id: "member", name: "测试成员" }); addMember(app, "shared", "member", "reader");
    const revoked = seed(app, 60, "shared", "member");
    run(app.db, "update distill_leads set created_at=?", new Date(Date.now() - 86400_000).toISOString());
    run(app.db, "delete from space_members where space_id='shared' and user_id='member'");
    const [valid] = seed(app);
    const before = all(app.db, "select * from distill_leads");
    expect(planMissScout(app).map(c => c.id)).toEqual([valid]);
    expect(all(app.db, "select * from distill_leads")).toEqual(before);
    const jobs = mode === "manual" ? await scheduleMissScout(app)
      : await scheduleScout(app, Date.now(), { only: "miss-scout", force: true });
    expect(jobs).toHaveLength(1);
    expect(jobs[0].input.leads).toEqual([valid]);
    expect(all(app.db, `select distinct outcome,note,tries,failures,run_id from distill_leads
      where id in (select value from json_each(?))`, JSON.stringify(revoked)))
      .toEqual([{ outcome: "skipped", note: "原提问人已读不到这个空间", tries: 0, failures: 0, run_id: null }]);
    expect(one(app.db, "select count(*) n from runs where kind='miss-scout'")).toEqual({ n: 1 });
  });

  it("settles a queued batch whose asker loses the lead space before the model starts", async () => {
    const app = setup(); createSpace(app, { id: "shared", name: "项目 A" });
    createUser(app, { id: "member", name: "测试成员" }); addMember(app, "shared", "member", "reader");
    const [lead] = seed(app, 1, "shared", "member");
    const [job] = await scheduleMissScout(app);
    run(app.db, "delete from space_members where space_id='shared' and user_id='member'");
    expect(await handleScout(app, job.id)).toEqual({ quiet: true, summary: "原提问人已读不到这个空间" });
    expect(one(app.db, "select outcome,note,tries,failures from distill_leads where id=?", lead))
      .toEqual({ outcome: "skipped", note: "原提问人已读不到这个空间", tries: 0, failures: 0 });
    expect(all(app.db, "select seq from run_events where run_id=?", job.id)).toEqual([]);
  });

  it.each([false, true])("finds coverage in another readable space through ACP/MCP (related=%s)", async related => {
    const home = mkdtempSync(join(tmpdir(), "omem-miss-scope-"));
    const seedApp = testApp(home); createSpace(seedApp, { id: "team", name: "项目 A" });
    const [lead] = seed(seedApp);
    if (related) {
      relateSpaces(seedApp, "personal", "team", { origin: "owner" });
      run(seedApp.db, "update runs set scope='[\"personal\"]' where id=(select ref_id from distill_leads where id=?)", lead);
    }
    writePage(seedApp, "team", "renewal", { meta: { title: "服务续期条件" }, body: "服务续期前先确认服务范围和合同期限。" }, { commit: false });
    seedApp.db.close();
    const steps = [
      { name: "search", arguments: { query: "服务续期条件", space: "*" }, expectText: "服务续期条件" },
      { name: "read_page", arguments: { space: "team", page: "renewal" }, expectText: "服务续期前先确认服务范围" },
      { name: "settle_leads", arguments: { leads: [{ id: lead, outcome: "covered", note: "项目 A 空间的 renewal 已有续期条件" }] } },
    ];
    writeHomeConfig(home, { agents: { default: "fake", profiles: [fake({ FAKE_SEARCH_STEPS: JSON.stringify(steps) })] } });
    const app = testApp(home);
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const [job] = await scheduleMissScout(app);
      expect(await handleScout(app, job.id)).toMatchObject({ covered: 1, nothing: 0 });
      expect(one(app.db, "select asks from pages where id='team/renewal'")).toEqual({ asks: "[]" });
    } finally { releaseAll(); await server.close(); app.db.close(); }
  }, 60000);

  it.each(["scope", "access"])("intersects the original run's scope with current asker access (%s)", async restriction => {
    const home = mkdtempSync(join(tmpdir(), "omem-miss-restricted-"));
    const seedApp = testApp(home); createSpace(seedApp, { id: "team", name: "项目 A" });
    createSpace(seedApp, { id: "shared", name: "项目 B" });
    createUser(seedApp, { id: "member", name: "测试成员" });
    addMember(seedApp, "shared", "member", "reader"); addMember(seedApp, "team", "member", "reader");
    const [lead] = seed(seedApp, 1, "shared", "member");
    run(seedApp.db, "update runs set scope=? where id=(select ref_id from distill_leads where id=?)",
      JSON.stringify(restriction === "scope" ? ["shared"] : ["shared", "team"]), lead);
    if (restriction === "access") run(seedApp.db, "delete from space_members where space_id='team' and user_id='member'");
    seedApp.db.close();
    writeHomeConfig(home, { agents: { default: "fake", profiles: [fake({
      FAKE_SEARCH_STEPS: JSON.stringify([{ name: "search", arguments: { query: "服务续期条件", space: "team" } }]),
    })] } });
    const app = testApp(home);
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const [job] = await scheduleMissScout(app);
      await expect(handleScout(app, job.id)).rejects.toThrow("不能访问空间 team");
      expect(one(app.db, "select outcome from distill_leads where id=?", lead)).toEqual({ outcome: null });
    } finally { releaseAll(); await server.close(); app.db.close(); }
  }, 60000);

  it("keeps a nomination where its material is when the target would widen the audience", async () => {
    const app = setup(); createSpace(app, { id: "team", name: "项目 A" });
    const [lead] = seed(app); const [job] = await scheduleMissScout(app);
    writePage(app, "team", "guide", { meta: { title: "服务续期" }, body: "先确认服务范围。" }, { commit: false });
    const context = { ...toolCtx(app, job.id), writable: ["personal"] };
    const result = await callTool(context, "nominate_distill", { leads: [lead], kind: "knowledge", target: "page:team/guide",
      conclusion: "续期前确认适用条件", detail: "服务续期前确认服务范围、合同期限及适用条件，核对后再执行。" });
    expect(result.isError).toBe(false);
    expect(one(app.db, "select space_id,status from distill_nominations where run_id=?", job.id)).toEqual({ space_id: "personal", status: "pending" });
    expect((await callTool(context, "add_asks", { lead, target: "page:team/guide", asks: ["服务怎么续期"] })).isError).toBe(true);
  });

  it("requeues AI errors without counting an inconclusive attempt, then drops after two missing conclusions", async () => {
    const app = setup(); const [lead] = seed(app);
    for (let i = 0; i < 2; i++) {
      const [job] = await scheduleMissScout(app);
      run(app.db, "update runs set status='failed' where id=?", job.id); settleScouts(app);
      expect(one(app.db, "select tries,failures,outcome from distill_leads where id=?", lead)).toEqual({ tries: 0, failures: i + 1, outcome: null });
    }
    for (let i = 0; i < 2; i++) {
      const [job] = await scheduleMissScout(app);
      run(app.db, "update runs set status='done' where id=?", job.id); settleScouts(app);
    }
    expect(one(app.db, "select tries,failures,outcome from distill_leads where id=?", lead)).toEqual({ tries: 2, failures: 2, outcome: "skipped" });
  });

  it.each(["covered", "nothing", "not_knowledge", "unclear"])("settles %s only for this run's leads", async outcome => {
    const app = setup(); const [lead] = seed(app); const [job] = await scheduleMissScout(app);
    expect((await callTool(toolCtx(app, job.id), "settle_leads", { leads: [{ id: lead, outcome, note: "缺少续期说明" }] })).isError).toBe(false);
    expect(one(app.db, "select outcome from distill_leads where id=?", lead)).toEqual({ outcome });
    expect(textOf(await callTool(toolCtx(app, job.id), "settle_leads", { leads: [{ id: "outside", outcome, note: "其他批次线索" }] }))).toContain("不在这次核查里");
  });

  it("checks the lead space and original asker's reading capabilities for pages and memories", async () => {
    const app = setup(); createSpace(app, { id: "team", name: "项目 A" });
    createSpace(app, { id: "shared", name: "项目 B" });
    createUser(app, { id: "member", name: "测试成员" });
    addMember(app, "shared", "member", "reader");
    const [lead] = seed(app, 1, "shared", "member"); const [job] = await scheduleMissScout(app);
    run(app.db, "delete from space_members where space_id='shared' and user_id='member'");
    const mem = remember(app, { spaceId: "shared", kind: "fact", content: "合同续期须先确认服务范围", sourceRefs: ["msg:test"] });
    writePage(app, "shared", "guide", { meta: { title: "合同续期" }, body: "先确认服务范围。" }, { commit: false });
    writePage(app, "team", "guide", { meta: { title: "合同续期" }, body: "先确认服务范围。" }, { commit: false });
    const ctx = toolCtx(app, job.id);
    const args = { lead, asks: ["合同怎么续期"] };
    for (const target of ["page:team/guide", "page:shared/guide", `mem:${mem.id}`])
      expect((await callTool(ctx, "add_asks", { ...args, target })).isError).toBe(true);
    addMember(app, "shared", "member", "reader");
    expect((await callTool(ctx, "add_asks", { ...args, target: "page:team/guide" })).isError).toBe(true);
    expect((await callTool(ctx, "add_asks", { ...args, target: "page:shared/guide", lead: "outside" })).isError).toBe(true);
    expect((await callTool(ctx, "add_asks", { ...args, target: "page:shared/guide" })).isError).toBe(false);
    expect((await callTool(ctx, "add_asks", { ...args, target: `mem:${mem.id}` })).isError).toBe(false);
    run(app.db, "update runs set input=json_set(input,'$.missAsks',20) where id=?", job.id);
    expect(textOf(await callTool(ctx, "add_asks", { ...args, target: `mem:${mem.id}` }))).toContain("20 次");
  });

  it("has exact read tools and only three writes", () => {
    const app = setup();
    expect(loadRole("miss-scout", app).body).toContain('search(space: "*")');
    expect(loadRole("miss-scout", app).tools).toEqual(["search", "scan", "read_source", "source_outline", "list_sources", "read_findings", "list_pages", "read_page", "recall", "read_run", "read_conversation", "add_asks", "nominate_distill", "settle_leads"]);
  });

  it("runs the fake ACP/MCP path, adds asks and nominates with a draft", async () => {
    const home = mkdtempSync(join(tmpdir(), "omem-miss-acp-"));
    const seedApp = testApp(home);
    const leads = seed(seedApp, 2);
    // Queued before the one-day outcome sweep; the scout must read its current result.
    const answer = one<{ ref_id: string }>(seedApp.db, "select ref_id from distill_leads where id=?", leads[0])!.ref_id;
    run(seedApp.db, `insert into reply_tasks(id,place,first_at,last_at,title,outcome,corrections,created_at,updated_at)
      values('late-task','conversation',?,?,'服务续期回扫','unfinished',1,?,?)`, now(), now(), now(), now());
    run(seedApp.db, "insert into reply_outcomes(run_id,at,due_at,task_id) values(?,?,?,'late-task')", answer, now(), now());
    const mem = remember(seedApp, { spaceId: "personal", kind: "fact", content: "合同续期须先确认服务范围", sourceRefs: ["msg:test"] });
    seedApp.db.close();
    const steps = [
      { name: "search", arguments: { query: "合同延期条件" } },
      { name: "search", arguments: { query: "服务续签流程" } },
      { name: "recall", arguments: { query: "合同续期" } },
      { name: "add_asks", arguments: { lead: leads[0], target: `mem:${mem.id}`, asks: ["合同怎么续期"] } },
      { name: "settle_leads", arguments: { leads: [{ id: leads[0], outcome: "covered", note: `补到 mem:${mem.id}` }] } },
      { name: "nominate_distill", arguments: { leads: [leads[1]], kind: "knowledge", conclusion: "服务续期应先确认适用条件", detail: "服务续期前核对范围。问法：服务续期怎么处理？", refs: [`mem:${mem.id}`] } },
    ];
    const promptLog = join(home, "prompts.jsonl");
    writeHomeConfig(home, { agents: { default: "fake", profiles: [fake({ FAKE_SEARCH_STEPS: JSON.stringify(steps), FAKE_PROMPT_LOG: promptLog })] } });
    const { app, server } = await boot(readyHome(home), { port: 0, quiet: true, background: false });
    try {
      const [job] = await scheduleMissScout(app, { limit: 5 });
      const done = await waitForRun(app, job.id);
      expect(done.error).toBeNull();
      expect(done.output).toMatchObject({ covered: 1, nominated: 1 });
      expect(readFileSync(promptLog, "utf8")).toContain("对应的事「服务续期回扫」：unfinished，更正 1，补充 0");
      expect(one(app.db, "select asks from memories where id=?", mem.id)).toEqual({ asks: '["合同怎么续期"]' });
      expect(one(app.db, "select origin,detail from distill_nominations where run_id=?", job.id)).toMatchObject({ origin: "scout", detail: expect.stringContaining("问法") });
    } finally { stopWorker(); releaseAll(); await server.close(); app.db.close(); }
  }, 60000);
});
