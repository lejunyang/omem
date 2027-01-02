import { seqMap } from "../../../src/core/seq.ts";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import "../../../src/main.ts";
import { toolList } from "../../../src/agents/tools.ts";
import { ROLE_TOOLS, TOOL_GROUPS } from "../../../src/agents/tool-help.ts";
import type { App } from "../../../src/core/app.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { all, one, run, dbTurn } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { loadRole } from "../../../src/kernel/agent/run/runner.ts";
import { __testHandlers, createRun, getRun, listRuns, type Run } from "../../../src/kernel/agent/run/runs.ts";
import { declaredRole, roleFile, roleGroupOf, upkeepRoles } from "../../../src/kernel/agent/role-catalog.ts";
import { ROUTE_RULES } from "../../../src/kernel/identity/routes.ts";
import { contextConsumers } from "../../../src/kernel/modules/context-registry.ts";
import { setModulesForTests, syncModules } from "../../../src/kernel/modules/host.ts";
import { pullTables } from "../../../src/kernel/peers/pull-data.ts";
import { findProposalKind, listProposalKinds } from "../../../src/kernel/proposals/registry.ts";
import { defaultSchedule, ensureDefaultSchedules, listSchedules, triggerSchedule } from "../../../src/kernel/runs/scheduler.ts";
import { registeredRoutes, startServer } from "../../../src/app/http/server.ts";
import { setAttention } from "../../../src/context/sources/intake/attention.ts";
import { findSourceByUri, upsertSource } from "../../../src/context/sources/store.ts";
import { auditCandidates } from "../../../src/context/sources/quality/audit.ts";
import { remember } from "../../../src/context/memory/store.ts";
import * as distill from "../../../src/context/wiki/distill.ts";
import { readPage, writePage } from "../../../src/context/wiki/store.ts";
import { wikiModule } from "../../../src/context/wiki/module.ts";
import { getGeneration, settleWikiRun, startGeneration } from "../../../src/context/wiki/verify.ts";
import { testApp, testHome, writeHomeConfig } from "../../helpers.ts";

const closed = { modules: { disabled: ["wiki"] } };
const roles = ["wiki-planner", "wiki-writer", "wiki-linter", "wiki-organizer", "wiki-gate", "distill-scout", "file-scout", "miss-scout"];
/** wiki-gate 是做成模块之后才加的，没有要接管的旧名字。 */
const adopted = (name: string) => name !== "wiki-gate";
const sharedRoles = ["wiki-checker", "distiller", "asks-writer"];
const kinds = ["wiki-plan", "wiki-write", "wiki-lint", "wiki-organize", "wiki-resolve", "wiki-sweep", "wiki-gate", "distill", "distill-scout", "file-scout", "miss-scout"];
const tools = ["list_pages", "read_page", "nominate_distill", "settle_leads", "settle_nominations", "correct_page", "write_page", "settle_wiki_question", "answer_wiki_question", "move_page", "confirm_page", "generate_wiki", "submit_plan", "submit_page_check", "submit_organization", "propose_page_merge", "submit_outline", "list_wiki_sections", "save_wiki_section", "submit_page_gate"];
const handIn = ["submit_organization", "submit_plan", "submit_outline", "submit_page_check", "submit_page_gate", "settle_wiki_question", "settle_leads", "settle_nominations"];
const tables = ["wiki_questions", "wiki_coverage_tries", "page_corrections", "distill_nominations", "distill_leads"];
const schedules = {
  "wiki-coverage": { cron: "10 4 * * *", enabled: true },
  "miss-scout": { cron: "30 4 * * *", enabled: false },
  "wiki-resolve": { cron: "40 5 * * *", enabled: true },
};
const commands = {
  "wiki-restore-aliases": "找回 Wiki 页面丢掉的旧路径：移动过的页面被重写后旧路径不再能打开，从知识库的 Git 历史里补回（现有页面占着的路径不补）；默认只列出（dryRun），dryRun: false 才写回",
  "wiki-coverage": "各空间重点文档已有多少份被 Wiki 引用（只读）",
};
const legacy = ["GET /api/graph", "GET /api/distill/nominations", "GET /api/distill/backlog", "POST /api/distill/backlog", "POST /api/distill/nominations/:id"];
const server = (app: App) => startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
const url = (key: string) => key.split(" ")[1].replace(":space", "personal").replace(":id", "q0000000").replace("*", "guide") + (key === "GET /api/graph" ? "?space=personal" : "");
const HOUR = 3600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();

afterEach(async () => {
  setModulesForTests(); syncModules({}); registeredRoutes.clear();
  await new Promise<void>(r => setImmediate(r));
});

it("全开沿用原规则、定时、角色、工具组、命令、拉取表和提议种类", async () => {
  const app = await testApp();
  const http = await server(app);
  try {
    expect(wikiModule.adopts).toEqual({ roles: roles.filter(adopted), runKinds: kinds.filter(adopted), schedules: ["wiki-coverage", "wiki-resolve", "miss-scout"] });
    expect(wikiModule.routes!.legacy).toEqual(legacy);
    const shelf = ["POST /api/wiki/:space/shelve", "POST /api/wiki/:space/unshelve", "GET /api/wiki/:space/shelved"];
    for (const key of shelf) expect(wikiModule.routes!.rules[key]).toEqual(wikiModule.routes!.rules["DELETE /api/wiki/:space/page/*"]);
    expect(wikiModule.routes!.rules["POST /api/wiki/:space/sections/:id/preview"]).toEqual(wikiModule.routes!.rules["PUT /api/wiki/:space/sections/:id"]);
    const directory = ["GET /api/wiki/:space/sections/:id/open", "GET /api/wiki/:space/sections/filing",
      "GET /api/wiki/:space/records", "GET /api/wiki/:space/records/:kind/:tag"];
    for (const key of directory) expect(wikiModule.routes!.rules[key]).toEqual({ cap: "wiki.view", at: "p.space" });
    expect(wikiModule.routes!.rules["POST /api/wiki/:space/sections/filing"]).toEqual({ s: "wiki.write", at: "p.space", visible: "wiki.view" });
    expect(wikiModule.routes!.rules["PUT /api/wiki/:space/records/definitions/:tag"]).toEqual(wikiModule.routes!.rules["PUT /api/wiki/:space/sections/:id"]);
    expect(wikiModule.routes!.rules["GET /api/wiki/:space/organization"]).toEqual({ s: "wiki.write", at: "p.space", visible: "wiki.view" });
    const planning = ["GET /api/wiki/:space/planning", "GET /api/wiki/:space/planning/branches", "POST /api/wiki/:space/planning/write"];
    for (const key of planning) expect(wikiModule.routes!.rules[key]).toEqual({ s: "wiki.write", at: "p.space", visible: "wiki.view" });
    expect(Object.keys(wikiModule.routes!.rules)).toHaveLength(36 + shelf.length + directory.length + 3 + planning.length + legacy.length);
    expect(ROUTE_RULES["GET /api/graph"]).toEqual({ cap: "search.use", at: "q.space" });
    expect(ROUTE_RULES["PUT /api/wiki/:space/asks/*"]).toEqual({ s: "wiki.write", at: "p.space", visible: "wiki.view" });
    for (const key of Object.keys(wikiModule.routes!.rules)) {
      expect(ROUTE_RULES[key], key).toEqual(wikiModule.routes!.rules[key]);
      expect(registeredRoutes.has(key), key).toBe(true);
    }
    for (const path of ["/api/wiki/personal", "/api/graph?space=personal", "/api/distill/backlog", "/api/distill/nominations"])
      expect((await http.inject(path)).statusCode, path).toBe(200);
    for (const [id, d] of Object.entries(schedules)) expect(defaultSchedule(id)).toMatchObject({ id, kind: id, ...d });
    expect(roleGroupOf("wiki-writer")?.roles).toEqual([...sharedRoles, ...roles, "tutor"]);
    for (const role of roles) {
      expect(upkeepRoles.has(role), role).toBe(role.startsWith("wiki-"));
      expect(roleFile(role).pathname).toMatch(new RegExp(`context/wiki/roles/${role}\\.md$`));
    }
    expect(TOOL_GROUPS.find(g => g.id === "wiki")).toMatchObject({ capability: "wiki.write", doc: "wiki", tools: wikiModule.toolGroups![0].tools });
    expect(TOOL_GROUPS.find(g => g.id === "wiki-organize")).toMatchObject({ capability: "wiki.write", doc: "wiki", tools: ["submit_organization", "propose_page_merge"] });
    const list = toolList();
    expect(list.filter(t => t.module === "wiki").map(t => t.name)).toEqual(tools);
    expect(list.find(t => t.name === "add_asks")?.module).toBeUndefined();
    for (const name of handIn) expect(ROLE_TOOLS).toContain(name);
    for (const kind of kinds) expect(__testHandlers.has(kind), kind).toBe(true);
    const order = pullTables.map(t => t.name);
    expect(order.slice(order.indexOf("ui_pages"), order.indexOf("ui_pages") + 4)).toEqual(["ui_pages", ...tables.slice(0, 3)]);
    expect(order.slice(order.indexOf("data_queries"), order.indexOf("data_queries") + 3)).toEqual(["data_queries", ...tables.slice(3)]);
    const listed = (await http.inject("/api/peer/commands")).json();
    for (const [name, description] of Object.entries(commands)) expect(listed[name]).toBe(description);
    expect(listProposalKinds().map(k => k.id)).toEqual(expect.arrayContaining(["wiki.promote", "distill.nomination", "wiki-outline"]));
  } finally { await http.close(); app.db.close(); }
}, 120000);

it("关闭后撤下 Wiki 专用登记，保留共用角色、工具和拉取表，再开恢复", async () => {
  for (const config of [closed, {}]) {
    const app = await testApp(await testHome(config));
    const http = await server(app);
    const off = config === closed;
    try {
      for (const [key, rule] of Object.entries(wikiModule.routes!.rules)) {
        expect(ROUTE_RULES[key], key).toEqual(off ? undefined : rule);
        if (off) {
          const method = key.split(" ")[0] as "GET" | "POST" | "PUT" | "DELETE";
          expect((await http.inject({ method, url: url(key), payload: method === "GET" ? undefined : {} })).statusCode, key).toBe(404);
        }
      }
      const listed = (await http.inject("/api/peer/commands")).json();
      for (const name of Object.keys(commands)) expect(listed[name]).toBe(off ? undefined : commands[name as keyof typeof commands]);
      const exec = await http.inject({ method: "POST", url: "/api/peer/exec", payload: { command: "wiki-coverage", args: {} } });
      expect(exec.statusCode).toBe(off ? 400 : 200);
      const list = toolList();
      const names = list.map(t => t.name);
      for (const name of tools) expect(names.includes(name), name).toBe(!off);
      expect(names).toContain("add_asks");
      expect(list.find(t => t.name === "submit_level_check")).toMatchObject({ name: "submit_level_check" });
      expect(list.find(t => t.name === "submit_level_check")?.module).toBeUndefined();
      expect(ROLE_TOOLS).toContain("submit_level_check");
      expect(TOOL_GROUPS.some(g => g.id === "wiki")).toBe(!off);
      for (const name of handIn) expect(ROLE_TOOLS.includes(name), name).toBe(!off);
      expect(loadRole("assistant", app).tools.includes("read_page")).toBe(!off);
      for (const role of roles) {
        expect(declaredRole(role)).toBe(true);
        if (off) {
          expect(() => loadRole(role, app)).toThrow(/模块 wiki 已关闭/);
          expect(roleGroupOf(role)).toBeUndefined();
          expect(upkeepRoles.has(role)).toBe(false);
        } else expect(loadRole(role, app).name).toBe(role);
      }
      expect(roleGroupOf("wiki-checker")?.roles.slice(0, sharedRoles.length)).toEqual(sharedRoles);
      expect(upkeepRoles.has("wiki-checker")).toBe(true);
      expect(loadRole("wiki-checker", app).tools).toContain("submit_level_check");
      for (const kind of kinds) expect(__testHandlers.has(kind), kind).toBe(!off);
      expect(__testHandlers.has("sync")).toBe(true);
      for (const id of ["wiki.promote", "distill.nomination"]) expect(findProposalKind(id)?.id).toBe(off ? undefined : id);
      const consumers = contextConsumers().filter(c => c.owner === "wiki").map(c => c.consumer.id);
      expect(consumers.includes("wiki-write")).toBe(!off);
      expect(consumers.filter(id => id === "digest" || id === "sync").sort()).toEqual(["digest", "sync"]);
      if (off) expect(consumers.sort()).toEqual(["digest", "sync"]);
      expect((await http.inject("/api/me")).json().modulesOff.includes("wiki")).toBe(off);
      expect(pullTables.filter(t => tables.includes(t.name)).map(t => t.name)).toEqual(tables);
    } finally { await http.close(); app.db.close(); }
  }
}, 120000);

it("关闭时三个定时不列不跑，库里的行原样；再开沿用本人改过的值", async () => {
  let app = await testApp();
  const home = app.home;
  await ensureDefaultSchedules(app);
  await run(app.db, "update schedules set enabled=1,config='{\"batchesPerDay\":2}' where id='miss-scout'");
  await run(app.db, "update schedules set cron='45 5 * * *' where id='wiki-resolve'");
  const stored = () => all(app.db, "select * from schedules where id in ('wiki-coverage','miss-scout','wiki-resolve') order by id");
  const before = await stored();
  expect(before).toHaveLength(3);
  app.db.close(); writeHomeConfig(home, closed); app = await testApp(home);
  let http = await server(app);
  try {
    await ensureDefaultSchedules(app);
    const listed = (await http.inject("/api/schedules")).json().schedules.map((s: { id: string }) => s.id);
    for (const id of Object.keys(schedules)) {
      expect(listed).not.toContain(id);
      expect(defaultSchedule(id)).toBeUndefined();
      expect(await triggerSchedule(app, id)).toBe(false);
    }
    await new Promise<void>(r => setImmediate(r));
    expect(await all(app.db, "select id from runs where kind like 'wiki-%' or kind like '%scout'")).toEqual([]);
    expect(await stored()).toEqual(before);
  } finally { await http.close(); app.db.close(); }
  writeHomeConfig(home, {}); app = await testApp(home);
  http = await server(app);
  try {
    await ensureDefaultSchedules(app);
    expect(await stored()).toEqual(before);
    const s = await listSchedules(app);
    expect(s.find(x => x.id === "miss-scout")).toMatchObject({ enabled: true, config: { batchesPerDay: 2 } });
    expect(s.find(x => x.id === "wiki-resolve")?.cron).toBe("45 5 * * *");
    expect(await triggerSchedule(app, "wiki-coverage")).toBe(true);
  } finally { await http.close(); app.db.close(); }
}, 120000);

it("全开、关闭和再开都能通过真实抽检运行提交材料定级结论，关闭时跳过页面", async () => {
  const config = {
    agents: { default: "fake", profiles: [{ id: "fake", command: process.execPath, transport: "acp", args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "wiki" } }] },
    quality: { audit: { fix: "off" } },
  };
  const home = await testHome(config);
  for (const phase of ["on", "off", "reopened"]) {
    const off = phase === "off";
    writeHomeConfig(home, off ? { ...config, ...closed } : config);
    let app = await testApp(home);
    const source = await upsertSource(app, { spaceId: "personal", uri: `audit-${phase}.md`, kind: "doc", title: "示例材料", text: "示例材料有日常使用价值。" });
    await setAttention(app, [source.id], "reference", "agent");
    if (phase !== "reopened") {
      const writer = await dbTurn(async () => {
        const writer = await createRun(app, { userId: "owner", kind: "ingest", spaceId: "personal", title: "示例材料整理" });
        await run(app.db, "update runs set status = 'done' where id = ?", writer.id);
        return writer;
      });
      await writePage(app, "personal", `audit-${phase}`, { meta: { title: "抽检示例", kind: "guide" }, body: `示例正文[材料](src:${source.id}#L1-L1)` }, { actor: "agent", runId: writer.id, commit: false });
    }
    app.db.close();

    const script = `
      import assert from "node:assert/strict";
      import "./src/main.ts";
      import { startServer } from "./src/app/http/server.ts";
      import { startWorker, stopWorker, waitForRun } from "./src/kernel/agent/run/runs.ts";
      import { openHome } from "./test/helpers.ts";
      const app = await openHome(${JSON.stringify(home)});
      const http = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
      try {
        const res = await http.inject({ method: "POST", url: "/api/quality/audit" });
        assert.equal(res.statusCode, 200, res.body);
        const { runId } = res.json();
        assert.ok(runId, res.body);
        await startWorker(app);
        const done = await waitForRun(app, runId);
        assert.equal(done.status, "done", done.error);
        assert.equal(done.output.audited, ${off ? 0 : 1});
        assert.deepEqual(done.output.levels, { audited: 1, wrong: 0, unchecked: 0 });
      } finally { stopWorker(); await http.close(); app.db.close(); }
    `;
    const worker = spawnSync(process.execPath, ["--input-type=module", "-e", script], { windowsHide: true, encoding: "utf8", timeout: 45_000 });
    expect(worker.status, `${phase}: ${worker.error?.message ?? worker.stderr + worker.stdout}`).toBe(0);

    app = await testApp(home);
    try {
      expect(await one(app.db, "select verdict, review_reason from quality_audits where target = ?", `level-source:${source.id}`))
        .toEqual({ verdict: "ok", review_reason: "示例材料仍有日常使用价值" });
      expect(await all(app.db, "select target, verdict from quality_audits where category = 'page' order by target"))
        .toEqual(phase === "reopened"
          ? [{ target: "audit-off", verdict: "ok" }, { target: "audit-on", verdict: "ok" }]
          : [{ target: "audit-on", verdict: "ok" }]);
    } finally { app.db.close(); }
  }
}, 150_000);

/** An answer the sweep already judged (as the distill tests set it up). */
async function task(app: App, id: string, corrections = 0) {
  const answer = await dbTurn(async () => {
    const answer = await createRun(app, { userId: "owner", kind: "ask", spaceId: "shop", title: "退款申请页 UV" });
    await run(app.db, "update runs set status = 'done', created_at = ? where id = ?", ago(30), answer.id);
    return answer;
  });
  await run(app.db, "insert into reply_outcomes(run_id, at, due_at, label, task_id, swept_at, missing) values(?,?,?,?,?,?,?) on conflict(run_id) do update set label = excluded.label, task_id = excluded.task_id",
    answer.id, ago(30), ago(24), corrections ? "corrected" : "resolved", id, ago(1), corrections ? "用错了表" : null);
  await run(app.db, `insert into reply_tasks(id, place, first_at, last_at, title, topics, outcome, rounds, corrections, run_id, created_at, updated_at)
    values(?,?,?,?,?,?,?,?,?,?,?,?)`, id, `c:${id}`, ago(30), ago(30), "退款申请页 UV", JSON.stringify(["退款"]), "done", 1, corrections, null, ago(1), ago(1));
  return answer.id;
}

function repo(app: App) {
  const root = join(app.home, "project");
  mkdirSync(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  writeFileSync(join(root, "guide.md"), "第一版\n");
  git("add", "guide.md");
  git("-c", "user.name=fixture", "-c", "user.email=t@example.com", "commit", "-qm", "init");
  return root;
}

const execute = async (app: App, r: Run) => __testHandlers.get(r.kind)!({ app, run: await getRun(app, r.id), signal: new AbortController().signal, event() {}, output() {} });

it("关闭时巡检、回扫、同步、抽检和启动不排 Wiki 的活，同步照常；再开照常排", async () => {
  for (const config of [closed, {}]) {
    const app = await testApp(await testHome(config));
    const off = config === closed;
    try {
      app.config.agents.profiles = [agentProfileSchema.parse({ id: "strong", transport: "acp", command: process.execPath, model: "model-x" })];
      app.config.agents.default = "strong";
      await createSpace(app, { id: "shop", name: "示例商城" });
      // Patrol: three nominations waiting for a writing batch.
      for (let i = 0; i < 3; i++) {
        await task(app, `rt${i}`);
        await distill.nominate(app, { userId: "owner", kind: "experience", conclusion: `第 ${i} 条做法`, taskId: `rt${i}`, origin: "backfill", space: "shop" });
      }
      const batches = await distill.scheduleDistill(app);
      expect(batches.map(r => r.kind)).toEqual(off ? [] : ["distill"]);
      // The sweep's backfill of tasks from before nominating existed.
      await distill.startBacklog(app, ["tasks"]);
      expect(await distill.backlogStarted(app, "tasks")).toBe(!off);
      expect((await distill.backfillRun(app))?.kind).toBe(off ? undefined : "outcome-review");
      if (off) await expect(() => distill.backfillTask(app, ["rt0"])).rejects.toThrow(/模块 wiki 已关闭/);
      else expect(await distill.backfillTask(app, ["rt0"])).toContain("rt0");
      // What the sweep leaves behind: a corrected task whose memory goes back to review.
      const answer = await task(app, "rtc", 1);
      const memory = await remember(app, { spaceId: "shop", kind: "fact", content: "退款页 UV 用订单表算", runId: answer });
      await run(app.db, "update memories set reviewed_at = ?, created_by = 'agent' where id = ?", ago(2), memory.id);
      const sweep = await createRun(app, { userId: "owner", kind: "outcome-review", spaceId: "personal", title: "回扫" });
      await run(app.db, "update reply_tasks set run_id = ? where id = 'rtc'", sweep.id);
      expect(await distill.afterSweep(app, sweep.id)).toMatchObject(off ? { tasks: 0, memories: 0, pages: 0 } : { tasks: 1, memories: 1 });
      expect(await one(app.db, "select nominated_at is not null done from reply_tasks where id = 'rtc'")).toEqual({ done: off ? 0 : 1 });
      await writePage(app, "personal", "notes/a", { meta: { title: "a", summary: "", kind: "howto" }, body: "关于 a 的内容。" }, { actor: "agent", runId: sweep.id, commit: false });
      // The nightly audit: pages an agent wrote on its own are sampled only with the module on.
      expect((await auditCandidates(app)).map(c => c.slug)).toEqual(off ? [] : ["notes/a"]);
      // Syncing a directory space: always done; the pages it affected are checked only with the module on.
      const root = repo(app);
      await createSpace(app, { id: "project", name: "项目 A", rootPath: root });
      const sync = async () => execute(app, await createRun(app, { userId: "owner", kind: "sync", spaceId: "project", title: "同步" }));
      await sync();
      const doc = (await findSourceByUri(app, "project", "guide.md"))!;
      await writePage(app, "project", "guide", { meta: { title: "说明", summary: "说明", kind: "guide" }, body: `[说明](src:${doc.id}#L1-L1)` }, { commit: false });
      await run(app.db, "insert into page_reads(space_id, slug, day, n) values('project', 'guide', ?, 1)", new Date().toISOString().slice(0, 10));
      writeFileSync(join(root, "guide.md"), "改过的第二版\n");
      expect(await sync()).toMatchObject({ updated: 1 });
      expect((await one<{ text: string }>(app.db, "select text from sources where id = ?", doc.id))?.text).toContain("第二版");
      expect(await listRuns(app, { kind: "wiki-lint" })).toHaveLength(off ? 0 : 1);
      if (off) expect(await all(app.db, `select id from runs where kind in (${kinds.map(() => "?").join(",")})`, ...kinds)).toEqual([]);
    } finally { app.db.close(); }
  }
}, 180000);

it("关闭后重启取消排队的 Wiki 运行，保留页面、提名和生成记录，再开后可以收尾", async () => {
  let app = await testApp();
  const home = app.home;
  await writePage(app, "personal", "guide", { meta: { title: "说明", summary: "说明", kind: "guide" }, body: "项目 A 的说明。" }, { commit: false });
  const brief = { slug: "guide", title: "说明", kind: "guide", question: "项目 A 如何开始？", outline: "说明流程", entry_points: [] };
  const queued = await seqMap(kinds, kind => createRun(app, {
    kind: kind as "wiki-plan", title: "排队的 Wiki 运行", userId: "owner", spaceId: "personal",
    input: kind === "wiki-write" ? { brief, distill: ["n1"] } : {},
  }));
  const writer = queued.find(r => r.kind === "wiki-write")!;
  const resolver = queued.find(r => r.kind === "wiki-resolve")!;
  const generation = await startGeneration(app, { spaceId: "personal", userId: "owner", writes: [{ slug: brief.slug, title: brief.title, runId: writer.id }] });
  const written = await dbTurn(async () => {
    const written = await createRun(app, { kind: "wiki-write", title: "已写好的示例页", userId: "owner", spaceId: "personal", input: { brief } });
    await run(app.db, "update runs set status = 'done' where id = ?", written.id);
    return written;
  });
  const resolving = await startGeneration(app, { spaceId: "personal", userId: "owner", writes: [{ slug: brief.slug, title: brief.title, runId: written.id }] });
  await run(app.db, "update kv set value = ? where key = ?", JSON.stringify({ ...resolving, resolveRunId: resolver.id }), `wiki-gen:${resolving.id}`);
  await run(app.db, "update runs set input = ? where id = ?", JSON.stringify({ generation: resolving.id, questionIds: ["wq2"] }), resolver.id);
  const at = new Date().toISOString();
  await run(app.db, "insert into wiki_questions(id,space_id,page,question,source,status,created_at,updated_at,run_id) values('wq1','personal','guide','项目 A 的口径是什么','write','open',?,?,?)", at, at, writer.id);
  await run(app.db, "insert into wiki_questions(id,space_id,page,question,source,status,created_at,updated_at,run_id) values('wq2','personal','guide','示例流程是什么','write','open',?,?,?)", at, at, written.id);
  await run(app.db, "insert into wiki_coverage_tries(space_id,source_id,at,generation_id) values('personal','s1',?,'g1')", at);
  await run(app.db, `insert into page_corrections(id,space_id,slug,wrong,"right","by",at,updated_at) values('pc1','personal','guide','三天','五天','owner',?,?)`, at, at);
  await run(app.db, `insert into distill_nominations(id,kind,conclusion,why,detail,target,space_id,origin_space,refs,status,created_at,updated_at,tries,write_run)
    values('n1','data','按用户去重统计','统一统计口径','先按用户去重',null,'personal','personal','[]','pending',?,?,1,?)`, at, at, writer.id);
  await run(app.db, "insert into distill_leads(id,kind,ref_id,space_id,created_at) values('l1','file','s1','personal',?)", at);
  const rows = () => seqMap(tables, t => all(app.db, `select * from ${t}`));
  const reports = () => all(app.db, "select title from notifications where title like 'Wiki「%'");
  const before = await rows();
  const generations = await seqMap([generation.id, resolving.id], id => getGeneration(app, id));
  app.db.close();
  writeHomeConfig(home, closed);
  // The worker is process-wide and starts only once: exercise its real restart path in a child.
  const script = `
    import assert from "node:assert/strict";
    import { openHome } from "./test/helpers.ts";
    import { createRun, startWorker, stopWorker, waitForRun } from "./src/kernel/agent/run/runs.ts";
    import "./src/kernel/agent/jobs.ts";
    const app = await openHome(${JSON.stringify(home)});
    try {
      await startWorker(app);
      for (const id of ${JSON.stringify(queued.map(r => r.id))}) {
        const r = await waitForRun(app, id);
        assert.equal(r.status, "cancelled");
        assert.equal(r.error, "模块 wiki 已关闭");
      }
      const later = await createRun(app, { kind: "wiki-lint", title: "关闭后的检查", userId: "owner", spaceId: "personal", input: {} });
      assert.equal((await waitForRun(app, later.id)).error, "模块 wiki 已关闭");
      // Cancellation dispatches both settlement callbacks via dynamic imports.
      await Promise.all([import("./src/context/wiki/distill.ts"), import("./src/context/wiki/verify.ts")]);
      await new Promise(resolve => setImmediate(resolve));
    } finally { stopWorker(); app.db.close(); }
  `;
  const worker = spawnSync(process.execPath, ["--input-type=module", "-e", script], { windowsHide: true, encoding: "utf8", timeout: 120000 });
  expect(worker.status, worker.error?.message ?? worker.stderr + worker.stdout).toBe(0);
  app = await testApp(home);
  try {
    // Off: the page is still read from its file, its index rebuilt at start-up; the tables stay as they were.
    expect((await readPage(app, "personal", "guide")).body).toContain("项目 A 的说明");
    expect((await listRuns(app, { kind: "wiki-resolve" })).map(r => r.id)).toEqual([resolver.id]);
    expect(await reports()).toEqual([]);
    expect(await rows()).toEqual(before);
    expect(await seqMap([generation.id, resolving.id], id => getGeneration(app, id))).toEqual(generations);
    expect(await all(app.db, "select id from runs where status='cancelled'")).toHaveLength(kinds.length + 1);
  } finally { app.db.close(); }
  writeHomeConfig(home, {}); app = await testApp(home);
  try {
    expect((await readPage(app, "personal", "guide")).body).toContain("项目 A 的说明");
    expect(await rows()).toEqual(before);
    expect(await settleWikiRun(app, await getRun(app, writer.id))).toBeNull();
    const followup = (await getGeneration(app, generation.id))!.resolveRunId!;
    expect(await getRun(app, followup)).toMatchObject({ kind: "wiki-resolve", status: "queued", input: { generation: generation.id, questionIds: ["wq1"] } });
    expect(await settleWikiRun(app, await getRun(app, resolver.id))).toMatchObject({ written: [{ slug: "guide", title: "说明" }], questionsLeft: 1 });
    expect((await getGeneration(app, resolving.id))?.reportedAt).toBeTruthy();
    expect(await reports()).toHaveLength(1);
  } finally { app.db.close(); }
}, 120000);

it("关闭 Wiki 后补写问法的命令行预览和定时只选记忆", async () => {
  const home = await testHome(closed);
  const app = await testApp(home);
  try {
    await writePage(app, "personal", "guide", { meta: { title: "示例协议" }, body: "核对登记资料。" }, { commit: false });
    const memory = await remember(app, { spaceId: "personal", kind: "experience", content: "核对协议中的登记资料。", createdBy: "user" });
    const target = `mem:${memory.id}`;
    const preview = execFileSync(process.execPath, ["src/cli.ts", "--home", home, "wiki", "asks-backfill", "--dry-run"],
      { encoding: "utf8", timeout: 45_000 });
    expect(JSON.parse(preview).map((row: { target: string }) => row.target)).toEqual([target]);
    expect(await listRuns(app, { kind: "asks-backfill" })).toEqual([]);
    await ensureDefaultSchedules(app);
    expect(await triggerSchedule(app, "asks-backfill")).toBe(true);
    expect(await listRuns(app, { kind: "asks-backfill" })).toMatchObject([{ status: "queued", input: { targets: [target] } }]);
  } finally { app.db.close(); }
}, 60_000);

it("重启关闭 Wiki 后旧批次跳过页面且不计次，重开后页面恢复候选", async () => {
  const config = {
    agents: { default: "fake", profiles: [{ id: "fake", command: process.execPath, transport: "acp", args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "echo" } }] },
  };
  const home = await testHome(config);
  const app = await testApp(home);
  const targets: string[] = [];
  let mixedId: string;
  let pagesOnlyId: string;
  let memoryTarget: string;
  try {
    await createSpace(app, { id: "team", name: "项目 A" });
    for (const space of ["personal", "team"]) {
      const page = await writePage(app, space, "guide", { meta: { title: "示例协议" }, body: "核对登记资料。" }, { commit: false });
      const target = `page:${page.id}`;
      targets.push(target);
      await run(app.db, "insert into kv(key,value) values(?,?)", `asks_backfill:${target}`, JSON.stringify({ attempts: 1 }));
    }
    const memory = await remember(app, { spaceId: "personal", kind: "experience", content: "核对协议中的登记资料。", createdBy: "user" });
    memoryTarget = `mem:${memory.id}`;
    await ensureDefaultSchedules(app);
    expect(await triggerSchedule(app, "asks-backfill")).toBe(true);
    const jobs = await listRuns(app, { kind: "asks-backfill" });
    const mixed = jobs.find(job => job.spaceId === "personal")!;
    const pagesOnly = jobs.find(job => job.spaceId === "team")!;
    expect((mixed.input.targets as string[]).toSorted()).toEqual([targets[0], memoryTarget].toSorted());
    expect(pagesOnly.input.targets).toEqual([targets[1]]);
    mixedId = mixed.id;
    pagesOnlyId = pagesOnly.id;
  } finally { app.db.close(); }

  writeHomeConfig(home, { ...config, ...closed });
  const script = `
    import assert from "node:assert/strict";
    import "./src/main.ts";
    import { startServer } from "./src/app/http/server.ts";
    import { runEvents, startWorker, stopWorker, waitForRun } from "./src/kernel/agent/run/runs.ts";
    import { openHome } from "./test/helpers.ts";
    const app = await openHome(${JSON.stringify(home)});
    const http = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
    try {
      await startWorker(app);
      const mixed = await waitForRun(app, ${JSON.stringify(mixedId)});
      assert.equal(mixed.status, "done", mixed.error);
      const { prompt } = JSON.parse(mixed.output.summary);
      assert.ok(prompt.includes(${JSON.stringify(memoryTarget)}), prompt);
      assert.ok(!prompt.includes(${JSON.stringify(targets[0])}), "旧批次指定了页面目标");
      assert.equal(mixed.output.attempted, 1);
      const pagesOnly = await waitForRun(app, ${JSON.stringify(pagesOnlyId)});
      assert.equal(pagesOnly.status, "done", pagesOnly.error);
      assert.equal(pagesOnly.output.attempted, 0);
      assert.equal(pagesOnly.output.written, 0);
      assert.ok(!(await runEvents(app, pagesOnly.id)).some(event => event.type === "session"));
    } finally { stopWorker(); await http.close(); app.db.close(); }
  `;
  const worker = spawnSync(process.execPath, ["--input-type=module", "-e", script], { windowsHide: true, encoding: "utf8", timeout: 45_000 });
  expect(worker.status, worker.error?.message ?? worker.stderr + worker.stdout).toBe(0);

  writeHomeConfig(home, config);
  const reopened = await testApp(home);
  try {
    for (const [target, runId] of [[targets[0], mixedId], [targets[1], pagesOnlyId], [memoryTarget, mixedId]]) {
      const row = await one<{ value: string }>(reopened.db, "select value from kv where key=?", `asks_backfill:${target}`);
      expect(JSON.parse(row!.value), target).toEqual({ attempts: 1, runId });
    }
  } finally { reopened.db.close(); }
  const preview = execFileSync(process.execPath, ["src/cli.ts", "--home", home, "wiki", "asks-backfill", "--dry-run"],
    { encoding: "utf8", timeout: 45_000 });
  expect(JSON.parse(preview).map((row: { target: string }) => row.target).sort()).toEqual([...targets, memoryTarget].sort());
}, 120_000);

it("命令行在模块关闭时拒绝 omem wiki（asks-backfill 除外），新文件可单独原生加载", async () => {
  const home = await testHome(closed);
  const env = { ...process.env, OMEM_URL: "", OMEM_TOKEN: "", OMEM_HOME: home };
  const cli = (...args: string[]) => spawnSync(process.execPath, ["src/cli.ts", ...args], { env, windowsHide: true, encoding: "utf8", timeout: 120000 });
  for (const args of [["wiki", "show", "personal"], ["wiki", "miss-scout", "--dry-run"]]) {
    const denied = cli(...args);
    expect(denied.status, args.join(" ")).toBe(1);
    expect(denied.stderr).toContain("模块 wiki 已关闭");
  }
  const asks = cli("wiki", "asks-backfill", "--dry-run");
  expect(asks.status, asks.stderr).toBe(0);
  writeHomeConfig(home, {});
  const shown = cli("wiki", "show", "personal");
  expect(shown.status, shown.stderr).toBe(0);
  for (const file of ["module.ts", "http/distill.ts", ...["data", "http", "hooks", "bound", "bind"].map(f => `module/${f}.ts`)]) {
    expect(existsSync(resolve("src/context/wiki", file)), file).toBe(true);
    const native = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(resolve("src/context/wiki", file)).href)})`],
      { windowsHide: true, encoding: "utf8", timeout: 120000 });
    expect(native.status, `${file}: ${native.error?.message ?? native.stderr}`).toBe(0);
  }
}, 180000);
