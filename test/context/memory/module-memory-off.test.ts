import { seqMap } from "../../../src/core/seq.ts";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { callTool, toolList, type ToolContext } from "../../../src/agents/tools.ts";
import { TOOL_GROUPS } from "../../../src/agents/tool-help.ts";
import type { App } from "../../../src/core/app.ts";
import { all, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId } from "../../../src/core/users.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { revokeToolToken } from "../../../src/agents/tools.ts";
import { loadRole, runRole } from "../../../src/kernel/agent/run/runner.ts";
import { __testHandlers, createRun } from "../../../src/kernel/agent/run/runs.ts";
import { roleFile, roleGroupOf, roleNames, upkeepRoles } from "../../../src/kernel/agent/role-catalog.ts";
import { ROUTE_RULES } from "../../../src/kernel/identity/routes.ts";
import { contextConsumers } from "../../../src/kernel/modules/context-registry.ts";
import { setModulesForTests, syncModules } from "../../../src/kernel/modules/host.ts";
import { openProposalAsk } from "../../../src/kernel/proposals/asks.ts";
import { findProposalKind, listProposalKinds } from "../../../src/kernel/proposals/registry.ts";
import { decideProposal, listVisibleProposals, readProposalDetail, submitProposal, sweepProposals } from "../../../src/kernel/proposals/service.ts";
import { pullTables } from "../../../src/kernel/peers/pull-data.ts";
import { defaultSchedule, ensureDefaultSchedules, triggerSchedule } from "../../../src/kernel/runs/scheduler.ts";
import { registeredRoutes, startServer } from "../../../src/app/http/server.ts";
import { setRange } from "../../../src/context/shared/range.ts";
import { ensureFolder } from "../../../src/context/memory/folders.ts";
import { logRejection } from "../../../src/context/memory/quality.ts";
import { memoryModule } from "../../../src/context/memory/module.ts";
import { getMemory, remember, retract, supersede } from "../../../src/context/memory/store.ts";
import { prepareRun } from "../../../src/kernel/agent/run/prepare.ts";
import { receive } from "../../../src/kernel/agent/session/inbox.ts";
import { passiveForTurn } from "../../../src/kernel/agent/session/recall.ts";
import { nearMemories, passiveRecall, memoriesNearWrite } from "../../../src/context/memory/passive.ts";
import { markUsed, recordRecalls } from "../../../src/context/memory/recall-stats.ts";
import { organizeMemories, reviewMemories, scheduleMemoryReview, scheduleMemoryOrganize } from "../../../src/context/memory/jobs/review.ts";
import { closeReadProcess } from "../../../src/context/search/read-process.ts";
import { embedPendingRows, setEmbedderForTests } from "../../../src/context/search/vectors/embeddings.ts";
import { fakeEmbedder, testApp, testHome, writeHomeConfig } from "../../helpers.ts";

const closed = { modules: { disabled: ["memory"] } };
const kinds = ["memory-review", "memory-organize", "dream"];
const roles = ["dreamer", "memory-reviewer", "memory-organizer"] as const;
const names = ["recall", "remember", "supersede", "forget", "review_memories", "list_memory_folders", "organize_memories"];
const consumers = ["memory-review", "memory-organize", "dream", "memory.digest-merge"];
const rules = {
  "GET /api/memories": { cap: "memories.view", at: "list" },
  "GET /api/memories/:id": { cap: "memories.view", at: "mem:p.id" },
  "POST /api/memories": { s: "memory.write", at: "b.space" },
  "POST /api/memories/:id/supersede": { s: "memory.write", at: "mem:p.id" },
  "PATCH /api/memories/:id": { s: "memory.write", at: "mem:p.id" },
  "PUT /api/memories/:id/asks": { s: "memory.write", at: "mem:p.id", visible: "memories.view" },
  "DELETE /api/memories/:id": { s: "memory.write", at: "mem:p.id" },
  "GET /api/memory-folders": { cap: "memories.view", at: "list" },
  "POST /api/memory-folders": { s: "memory.write", at: "b.space" },
  "PATCH /api/memory-folders": { s: "memory.write", at: "b.space" },
  "DELETE /api/memory-folders": { s: "memory.write", at: "q.space" },
  "POST /api/memory-folders/move": { s: "memory.write", at: "b.space" },
  "POST /api/memory-folders/organize": { s: "memory.write", at: "b.space" },
  "GET /api/memory-tags": { cap: "memories.view", at: "list" },
  "GET /api/memory-recall-stats": { g: "agents.manage" },
  "GET /api/shortcomings": { g: "agents.manage" },
  "GET /api/dream/status": { g: "agents.manage" },
  "GET /api/memory-quality": { g: "agents.manage" },
};
const commands = { "memories-stats": "按模型的记忆质量统计", rejections: "最近被写入检查拒绝的记忆" };
const server = (app: App) => startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
const agent = (app: App): ToolContext => ({ app, runId: null, spaceId: "personal", spaces: null, userId: "owner", actor: "agent", tools: new Set(toolList().map(t => t.name)) });

afterEach(async () => {
  setEmbedderForTests(null);
  setModulesForTests(); syncModules({}); registeredRoutes.clear();
  await new Promise<void>(r => setImmediate(r));
});

it("全开保持记忆的接口规则、角色、工具、定时、拉取表与多设备命令", async () => {
  const app = await testApp();
  const http = await server(app);
  try {
    expect(memoryModule.routes!.rules).toEqual(rules);
    expect(memoryModule.routes!.legacy).toEqual(Object.keys(rules));
    for (const [key, rule] of Object.entries(rules)) {
      expect(ROUTE_RULES[key]).toEqual(rule);
      expect(registeredRoutes.has(key)).toBe(true);
    }
    expect(TOOL_GROUPS.find(g => g.id === "memory")).toEqual({ id: "memory", capability: "memory.write", label: "记忆", doc: "memory", tools: names });
    for (const name of names) expect(toolList().find(t => t.name === name)?.module).toBe("memory");
    for (const role of roles) {
      expect(loadRole(role, app).name).toBe(role);
      expect(roleFile(role).pathname).toMatch(new RegExp(`context/memory/roles/${role}\\.md$`));
      expect(upkeepRoles.has(role)).toBe(true);
    }
    expect(roleGroupOf("dreamer")?.roles).toEqual(["skill-organizer", ...roles]);
    for (const kind of kinds) expect(__testHandlers.has(kind)).toBe(true);
    expect(kinds.map(id => defaultSchedule(id))).toEqual([
      { id: "memory-review", kind: "memory-review", cron: "20 * * * *", enabled: true, spaceId: null, config: {}, lastRunAt: null },
      { id: "memory-organize", kind: "memory-organize", cron: "50 */2 * * *", enabled: true, spaceId: null, config: {}, lastRunAt: null },
      { id: "dream", kind: "dream", cron: "30 3 * * *", enabled: true, spaceId: null, config: {}, lastRunAt: null },
    ]);
    const order = pullTables.map(t => t.name);
    expect(order.slice(order.indexOf("space_relation_declines"), order.indexOf("items") + 1)).toEqual(["space_relation_declines", "memory_folders", "memories", "items"]);
    expect(order.slice(order.indexOf("chat_settings"), order.indexOf("shadow_writes") + 1)).toEqual(["chat_settings", "memory_rejections", "shadow_writes"]);
    expect(pullTables.filter(t => ["memory_folders", "memories", "memory_rejections"].includes(t.name))).toEqual(memoryModule.pull!.tables);
    const listed = (await http.inject("/api/peer/commands")).json();
    for (const [command, description] of Object.entries(commands)) {
      expect(listed[command]).toBe(description);
      const result = await http.inject({ method: "POST", url: "/api/peer/exec", payload: { command, args: {} } });
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json().result).toEqual([]);
    }
    const memory = (day: string) => remember(app, { spaceId: "personal", kind: "fact", content: `发布日程在${day}。` });
    const old = await memory("周一");
    const current = await supersede(app, old.id, { content: "发布日程改到周二。", createdBy: "user" });
    const pending = await memory("周三");
    const gone = await retract(app, (await memory("周四")).id);
    const matching = async (filter: string) => {
      const result = await http.inject(`/api/memories?q=${encodeURIComponent("发布日程")}&${filter}`);
      expect(result.statusCode, result.body).toBe(200);
      return result.json<{ id: string }[]>().map(r => r.id);
    };
    expect(await matching("status=superseded")).toEqual([old.id]);
    expect(await matching("status=retracted")).toEqual([gone.id]);
    expect(await matching("review=pending")).toEqual([pending.id]);
    expect(await matching("review=keep")).toEqual([current.id]);
    expect(await matching("status=all&review=keep")).toEqual([current.id]);
    expect(await matching("status=all&kind=agreement")).toEqual([]);
    await createUser(app, { id: "editor", name: "项目成员" });
    const space = personalSpaceId("editor");
    await ensureFolder(app, space, "工作", "原说明", "user");
    const visible = await remember(app, { spaceId: space, kind: "fact", content: "发布计划。", folder: "工作" });
    const secret = await remember(app, { spaceId: space, kind: "fact", content: "私人计划。", folder: "工作/排期" });
    await setRange(app, "editor", "memory", secret.id, "private");
    const move = await http.inject({ method: "POST", url: "/api/memory-folders/move", payload: { space, ids: [secret.id], folder: "项目" } });
    expect(move.statusCode).toBe(404);
    const wrongSpace = (id: string) => http.inject({ method: "POST", url: "/api/memory-folders/move", payload: { space: "personal", ids: [id], folder: "项目" } });
    expect((await wrongSpace(secret.id)).statusCode).toBe(404);
    expect((await wrongSpace("missing")).statusCode).toBe(404);
    expect((await wrongSpace(visible.id)).statusCode).toBe(400);
    const rename = () => http.inject({ method: "PATCH", url: "/api/memory-folders", payload: { space, path: "工作", to: "项目", description: "改过的说明" } });
    const remove = () => http.inject({ method: "DELETE", url: `/api/memory-folders?space=${space}&path=${encodeURIComponent("工作")}` });
    expect((await rename()).statusCode).toBe(404);
    expect((await remove()).statusCode).toBe(404);
    expect((await http.inject(`/api/memory-folders?space=${space}`)).json().folders).toContainEqual(expect.objectContaining({ path: "工作", total: 1, description: "原说明" }));
    expect((await getMemory(app, visible.id)).folder).toBe("工作");
    expect((await getMemory(app, secret.id)).folder).toBe("工作/排期");
    await setRange(app, "editor", "memory", secret.id, "mine");
    expect((await rename()).statusCode).toBe(200);
    expect((await getMemory(app, secret.id)).folder).toBe("项目/排期");
    expect(findProposalKind("memory.promote")?.promotions).toEqual([{ from: "personal", to: "space" }, { from: "space", to: "library" }]);
  } finally { await http.close(); app.db.close(); }
}, 120000);

it("关闭撤下记忆入口而保留材料复核，再开恢复", async () => {
  const home = await testHome();
  for (const config of [{}, closed, {}]) {
    writeHomeConfig(home, config);
    const app = await testApp(home);
    const http = await server(app);
    const off = config === closed;
    try {
      for (const [key, rule] of Object.entries(rules)) {
        const [method, url] = key.split(" ") as ["GET" | "POST" | "PUT" | "PATCH" | "DELETE", string];
        expect(http.hasRoute({ method, url }), key).toBe(!off);
        expect(ROUTE_RULES[key]).toEqual(off ? undefined : rule);
        if (off) expect((await http.inject({ method, url: url.replace(":id", "m0000001"), payload: method === "GET" ? undefined : {} })).statusCode, key).toBe(404);
      }
      for (const name of names) expect(toolList().some(t => t.name === name), name).toBe(!off);
      expect(TOOL_GROUPS.some(g => g.id === "memory")).toBe(!off);
      expect(loadRole("assistant", app).tools.includes("recall")).toBe(!off);
      for (const role of roles) {
        expect(roleNames.includes(role)).toBe(!off);
        expect(upkeepRoles.has(role)).toBe(!off);
        if (off) expect(() => loadRole(role, app)).toThrow(/模块 memory 已关闭/);
      }
      for (const kind of kinds) expect(__testHandlers.has(kind)).toBe(!off);
      expect(contextConsumers().filter(c => c.owner === "memory").map(c => c.consumer.id).sort()).toEqual((off ? ["note-review"] : ["note-review", ...consumers]).sort());
      expect(listProposalKinds().some(k => k.id === "memory.promote")).toBe(!off);
      for (const command of Object.keys(commands)) {
        const response = await http.inject({ method: "POST", url: "/api/peer/exec", payload: { command, args: {} } });
        expect(response.statusCode).toBe(off ? 400 : 200);
      }
      expect(toolList().find(t => t.name === "review_notes")?.module).toBeUndefined();
      expect(toolList().some(t => t.name === "review_notes")).toBe(true);
      expect(loadRole("note-reviewer", app).tools).toContain("review_notes");
      expect(__testHandlers.has("note-review")).toBe(true);
      expect(__testHandlers.has("digest")).toBe(true);
      expect((await http.inject("/api/digest-jobs")).statusCode).toBe(200);
      expect((await http.inject("/api/peer/commands")).json()["digest-status"]).toBeTruthy();
      expect(pullTables.filter(t => ["memory_folders", "memories", "memory_rejections"].includes(t.name))).toEqual(memoryModule.pull!.tables);
      if (off) expect((await callTool(agent(app), "remember", { content: "项目 A 每周二发布。", kind: "fact", source_refs: [] })).isError).toBe(true);
    } finally { await http.close(); app.db.close(); }
  }
}, 120000);

it("关闭后三个定时不列不跑，库里改过的值在重开后保留，dream 原样排队", async () => {
  let app = await testApp();
  const home = app.home;
  await ensureDefaultSchedules(app);
  await run(app.db, "update schedules set cron='5 2 * * *',enabled=0,config='{}',last_run_at='2026-12-01T00:00:00.000Z' where id in ('memory-review','memory-organize','dream')");
  const stored = () => all(app.db, "select * from schedules where id in ('memory-review','memory-organize','dream') order by id");
  const before = await stored();
  app.db.close();
  for (const config of [closed, {}]) {
    writeHomeConfig(home, config); app = await testApp(home);
    const http = await server(app);
    try {
      await ensureDefaultSchedules(app);
      expect(await stored()).toEqual(before);
      const listed = (await http.inject("/api/schedules")).json().schedules.map((s: { id: string }) => s.id);
      for (const id of kinds) {
        expect(listed.includes(id)).toBe(config !== closed);
        if (config === closed) {
          expect(defaultSchedule(id)).toBeUndefined();
          expect(await triggerSchedule(app, id)).toBe(false);
          expect((await http.inject({ method: "POST", url: `/api/schedules/${id}/run` })).json()).toEqual({ ok: false });
          expect((await http.inject({ method: "PUT", url: `/api/schedules/${id}`, payload: { enabled: true } })).statusCode).toBe(404);
        }
      }
      if (config !== closed) {
        expect(await triggerSchedule(app, "dream")).toBe(true);
        await expect.poll(() => all(app.db, "select kind,title,status,user_id,space_id from runs where kind='dream'")).toEqual([
          { kind: "dream", title: "整理记忆与页面", status: "queued", user_id: "owner", space_id: "personal" },
        ]);
      }
    } finally { await http.close(); app.db.close(); }
  }
}, 120000);

it("关闭保留等待决定的晋升和提问，再开后由原空间管理者处理", async () => {
  let app = await testApp();
  const home = app.home;
  await createUser(app, { id: "writer", name: "小王" }); await createUser(app, { id: "lead", name: "小林" });
  await createSpace(app, { id: "project-a", name: "项目 A" });
  await addMember(app, "project-a", "writer", "editor"); await addMember(app, "project-a", "lead", "manager");
  const source = await remember(app, { spaceId: personalSpaceId("writer"), userId: "writer", kind: "preference", content: "答复先写结论，再列依据。", createdBy: "user" });
  const p = await submitProposal(app, { userId: "writer", runId: null }, { kind: "memory.promote", input: {
    source: `mem:${source.id}`, to: { level: "space", spaceId: "project-a" },
    content: { kind: "agreement", subject: "评审答复", content: "团队评审答复先写结论，再列依据。", sourceRefs: [], excerpt: { start: 0, end: source.content.length } },
  } });
  expect(await openProposalAsk(app, p.ref)).toBeTruthy();
  const records = async () => ({ proposals: await all(app.db, "select * from proposals"), asks: await all(app.db, "select * from asks") });
  const before = await records();
  app.db.close(); writeHomeConfig(home, closed); app = await testApp(home);
  try {
    expect((await listVisibleProposals(app, { userId: "writer", runId: null }, { limit: 10 })).entries).toEqual([]);
    await expect(decideProposal(app, { userId: "lead", runId: null }, p.ref, { action: "adopt", version: p.version })).rejects.toThrow(/已停用/);
    expect(await sweepProposals(app, Date.now() + 30 * 86400_000)).toEqual({ rerouted: 0, reminded: 0, expired: 0, folded: 0 });
    expect(await records()).toEqual(before);
  } finally { app.db.close(); }
  writeHomeConfig(home, {}); app = await testApp(home);
  try {
    expect(await records()).toEqual(before);
    const detail = await readProposalDetail(app, { userId: "lead", runId: null }, p.ref);
    expect(detail.proposal.decision).toEqual({ action: "space.manage", spaceId: "project-a" });
    const adopted = await decideProposal(app, { userId: "lead", runId: null }, p.ref, { action: "adopt", version: p.version });
    expect(adopted.state).toBe("applied");
  } finally { app.db.close(); }
}, 120000);

it("记忆清单及部件可分别原生加载", () => {
  for (const file of ["module.ts", ...["data", "http", "hooks"].map(f => `module/${f}.ts`)]) {
    const native = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(resolve("src/context/memory", file)).href)})`],
      { windowsHide: true, encoding: "utf8", timeout: 120000 });
    expect(native.status, `${file}: ${native.error?.message ?? native.stderr}`).toBe(0);
  }
}, 120000);

it("prepareRun 和假 ACP 的真实运行入口在关闭时没有经验和被动记忆，取数与记账停止，再开恢复召回与版本链", async () => {
  let app = await testApp();
  const home = app.home;
  const preference = await remember(app, { spaceId: "personal", kind: "preference", content: "项目 A 的答复先写发布时间。", createdBy: "user", userId: "owner" });
  const experience = await remember(app, { spaceId: "personal", kind: "experience", content: "项目 A 发布前应核对验收。", createdBy: "user", agent: "assistant" });
  await ensureFolder(app, "personal", "项目 A", "项目 A 的发布约定", "user");
  await logRejection(app, "personal", { tool: "remember", kind: "fact", content: "重复的发布约定" }, [{ code: "duplicate", message: "已有发布约定" }], {});
  const old = await remember(app, { spaceId: "personal", kind: "fact", content: "项目 A 每周一发布。", createdBy: "user", folder: "项目 A" });
  const current = await supersede(app, old.id, { content: "项目 A 每周二发布。", createdBy: "user" });
  setEmbedderForTests(fakeEmbedder());
  app.config.embeddings.provider = "local";
  await embedPendingRows(app);
  await recordRecalls(app, [current.id], { runId: "old-run" });
  const stored = async () => ({ memories: await all(app.db, "select * from memories order by id"), rows: await all(app.db, "select * from search_rows order by id"), recalls: await all(app.db, "select * from memory_recalls order by id"),
    folders: await all(app.db, "select * from memory_folders order by path"), rejections: await all(app.db, "select * from memory_rejections order by id") });
  const before = await stored();
  app.db.close();
  const task = "项目 A 每周二发布前要做什么？";
  for (const config of [{}, closed, {}]) {
    writeHomeConfig(home, config); app = await testApp(home);
    const off = config === closed;
    const promptFile = join(home, `prompt-${off ? "off" : "on"}.jsonl`);
    app.config.embeddings.provider = "local";
    app.config.memory.passive.threshold = app.config.memory.lessonFloor = 0.1;
    app.config.agents.ownSandbox.mode = "off";
    app.config.agents.routing.automatic = false;
    app.config.agents.default = "fake";
    const profile = agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath,
      args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", FAKE_PROMPT_LOG: promptFile } });
    app.config.agents.profiles = [profile];
    const http = await server(app);
    try {
      expect(await stored()).toEqual(before);
      const job = await createRun(app, { kind: "agent", userId: "owner", spaceId: "personal", title: task, input: {} });
      // Give prepareRun already-selected experience, as runner does; the provider must suppress it even then.
      const prep = await prepareRun(app, { actor: { role: "assistant" }, userId: "owner", spaceId: "personal", runId: job.id, profile,
        lessons: experience.content, lessonIds: [experience.id] });
      try {
        expect(prep.system.includes(experience.content)).toBe(!off);
        expect(prep.system.includes("本人的偏好与以往经验")).toBe(!off);
        expect((await passiveForTurn(app, job.id, `thread-${off}`, prep, task, false)).length > 0).toBe(!off);
      } finally { await revokeToolToken(prep.token); }
      const input = { text: task, spaces: ["personal"], userId: "owner", threshold: 0.1, limit: 5 };
      if (off) {
        expect(await nearMemories(app, input)).toEqual([]);
        expect(await passiveRecall(app, input)).toEqual([]);
        expect(await memoriesNearWrite(app, { spaceId: "personal", content: current.content, subject: "项目 A" })).toEqual([]);
        await recordRecalls(app, [current.id], { runId: job.id });
        await markUsed(app, "old-run", [current.id]);
        expect(await stored()).toEqual(before);
        expect(await scheduleMemoryReview(app)).toEqual([]);
        expect(await scheduleMemoryOrganize(app)).toEqual([]);
        const ctx = { app, run: job, signal: new AbortController().signal, event: () => {}, output: () => {} };
        expect(await organizeMemories(ctx)).toEqual({ quiet: true, summary: "模块 memory 已关闭" });
        expect(await reviewMemories(ctx, () => new Map())).toEqual({ quiet: true, summary: "模块 memory 已关闭" });
      } else {
        // The recall tool traverses the real search path and finds the latest version.
        const recalled = await callTool(agent(app), "recall", { query: "项目 A 每周二发布", space: "personal" });
        expect(recalled.isError).toBe(false);
        expect(recalled.text).toContain(current.id);
        expect(recalled.text).toContain(current.content);
      }
      await runRole(app, { role: "assistant", userId: "owner", spaceId: "personal", runId: job.id, profileId: "fake", task });
      const received = readFileSync(promptFile, "utf8").trim().split("\n").map(line => JSON.parse(line) as string).at(-1)!;
      expect(received).toContain(task);
      for (const text of [preference.content, experience.content, current.content, "本人的偏好与以往经验", "可能相关的记忆"]) {
        expect(received.includes(text), text).toBe(!off);
      }
      if (off) expect(await stored()).toEqual(before);
      // Keep the accounting baseline fixed across the three startups.
      else await run(app.db, "delete from memory_recalls where run_id is null or run_id<>?", "old-run");
      expect(await stored()).toEqual(before);
    } finally { await http.close(); await closeReadProcess(app); app.db.close(); }
  }
}, 120000);

it("聊天 /remember 在关闭时拒绝写入，再开后直接记住", async () => {
  const home = await testHome();
  for (const config of [closed, {}]) {
    writeHomeConfig(home, config);
    const app = await testApp(home);
    try {
      const result = await receive(app, { userId: "owner", channel: "web", chatId: "memory-switch", text: "/remember 项目 A 每周二发布。" });
      expect(result.reply).toContain(config === closed ? "模块 memory 已关闭" : "已记住");
      expect(await all(app.db, "select id from memories")).toHaveLength(config === closed ? 0 : 1);
    } finally { app.db.close(); }
  }
}, 120000);

it("关闭后重启同一数据目录的 worker 取消三种排队运行并写明原因", async () => {
  const app = await testApp();
  const home = app.home;
  const queued = await seqMap(kinds, async kind => (await createRun(app, { kind: kind as "dream", title: "排队的记忆维护", userId: "owner", spaceId: "personal", input: {} })).id);
  app.db.close(); writeHomeConfig(home, closed);
  const script = `
    import assert from "node:assert/strict";
    import { openHome } from "./test/helpers.ts";
    import { startWorker, stopWorker, waitForRun } from "./src/kernel/agent/run/runs.ts";
    import "./src/kernel/agent/jobs.ts";
    const app = await openHome(${JSON.stringify(home)});
    try {
      await startWorker(app);
      for (const id of ${JSON.stringify(queued)}) {
        const r = await waitForRun(app, id);
        assert.equal(r.status, "cancelled");
        assert.equal(r.error, "模块 memory 已关闭");
      }
    } finally { stopWorker(); app.db.close(); }
  `;
  const worker = spawnSync(process.execPath, ["--input-type=module", "-e", script], { windowsHide: true, encoding: "utf8", timeout: 120000 });
  expect(worker.status, worker.error?.message ?? worker.stderr + worker.stdout).toBe(0);
}, 120000);

it("命令行 omem memories 在关闭时拒绝所有子命令，再开恢复", async () => {
  const home = await testHome(closed);
  const env = { ...process.env, OMEM_URL: "", OMEM_TOKEN: "", OMEM_HOME: home };
  const cli = (...args: string[]) => spawnSync(process.execPath, ["src/cli.ts", "memories", ...args], { env, windowsHide: true, encoding: "utf8", timeout: 120000 });
  for (const command of ["stats", "check", "prune", "rejections"]) {
    const denied = cli(command);
    expect(denied.status, denied.stderr).toBe(1);
    expect(denied.stderr).toContain("模块 memory 已关闭");
  }
  writeHomeConfig(home, {});
  const listed = cli("stats");
  expect(listed.status, listed.stderr).toBe(0);
  expect(listed.stdout).toContain("共 0 条");
}, 120000);
