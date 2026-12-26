// R2（docs/v2/restructure/context.md §2.4、R2 那一行）：2b 的模块（Wiki、记忆、指标、档案复盘、工作近况、技能、事项、
// 工作线）一起关、两两关、再开，登记只撤自己的；巡检、启动这些核心里的调用方按同一份生效快照（modules.disabled 和
// context.disabled）不调关着的；context.disabled 单独关口径、聊天、人物卡时，模块都开着，经设置、打开数据目录和真实的
// 工具、接口入口拒绝它们，再开原样。全开时提示词字节不变。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import "../../../src/main.ts";
import { boot } from "../../../src/main.ts";
import { callTool, toolList, type ToolContext } from "../../../src/agents/tools.ts";
import { CODE_STARTERS, CORE_TOOLS, ROLE_TOOLS, TOOL_GROUPS } from "../../../src/agents/tool-help.ts";
import * as httpServer from "../../../src/app/http/server.ts";
import { registeredRoutes, startServer } from "../../../src/app/http/server.ts";
import { App as AppClass } from "../../../src/core/app.ts";
import { configSchema } from "../../../src/core/config.ts";
import { one, run } from "../../../src/core/db.ts";
import { itemsModule } from "../../../src/context/items/module.ts";
import { linesModule } from "../../../src/context/items/lines/module.ts";
import * as linesHeartbeat from "../../../src/context/items/lines/heartbeat.ts";
import * as lifecycle from "../../../src/context/items/changes/lifecycle.ts";
import * as deadlines from "../../../src/context/items/changes/deadline-check.ts";
import * as reminders from "../../../src/context/items/reminders.ts";
import * as today from "../../../src/context/items/today.ts";
import { setParent } from "../../../src/context/items/parent.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { memoryModule } from "../../../src/context/memory/module.ts";
import { metricsModule } from "../../../src/context/metrics/module.ts";
import * as metrics from "../../../src/context/metrics/collect.ts";
import { profilesModule } from "../../../src/context/profiles/module.ts";
import { closeReadProcess } from "../../../src/context/search/read-process.ts";
import { search } from "../../../src/context/search/search.ts";
import { skillsModule } from "../../../src/context/skills/module.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { wikiModule } from "../../../src/context/wiki/module.ts";
import * as distill from "../../../src/context/wiki/distill.ts";
import { wikiDir } from "../../../src/context/wiki/pages/storage.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { workModule } from "../../../src/context/work/module.ts";
import { roleGroups, roleNames, upkeepRoles } from "../../../src/kernel/agent/role-catalog.ts";
import { __testHandlers, listRuns } from "../../../src/kernel/agent/run/runs.ts";
import { addMessage, createThread } from "../../../src/kernel/agent/session/threads.ts";
import { ROUTE_RULES } from "../../../src/kernel/identity/routes.ts";
import { contextOffText } from "../../../src/kernel/modules/context-classes.ts";
import { contextConsumers, contextDeclarations } from "../../../src/kernel/modules/context-registry.ts";
import { consumerActive, contextActive, contextState } from "../../../src/kernel/modules/context-state.ts";
import { extensions, registeredExtensions, type ExtensionPoints } from "../../../src/kernel/modules/extension-points.ts";
import { moduleSwitch, setModulesForTests, syncModules } from "../../../src/kernel/modules/host.ts";
import type { ModuleManifest } from "../../../src/kernel/modules/manifest.ts";
import { moduleEnabled } from "../../../src/kernel/modules/switch.ts";
import { modulePeerCommands, peerDiagnostics } from "../../../src/kernel/peers/peer-commands.ts";
import { pullTables } from "../../../src/kernel/peers/pull-data.ts";
import * as engine from "../../../src/loops/flows/engine.ts";
import { moduleList } from "../../../src/app/module-list.ts";
import * as commits from "../../../src/loops/flows/commits.ts";
import * as follow from "../../../src/loops/flows/follow/index.ts";
import * as signals from "../../../src/loops/flows/signals.ts";
import * as replyOutcomes from "../../../src/loops/chat/reply-outcomes.ts";
import * as outcomeReview from "../../../src/loops/improve/outcome-review.ts";
import * as listenAssist from "../../../src/loops/intake/listen-assist.ts";
import * as coach from "../../../src/loops/intake/listen-coach.ts";
import * as listenItems from "../../../src/loops/intake/listen-items.ts";
import * as problems from "../../../src/loops/intake/listen-problems.ts";
import * as heartbeatGate from "../../../src/loops/supervise/heartbeat-gate.ts";
import { ensureDefaultSchedules, scheduleLabels, triggerSchedule } from "../../../src/kernel/runs/scheduler.ts";
import { branches, generatePrompt, type PromptReceipt } from "../agent/context-prompt-helpers.ts";
import { testApp, testHome, writeHomeConfig } from "../../helpers.ts";

type App = Awaited<ReturnType<typeof testApp>>;
const manifests = {
  wiki: wikiModule, memory: memoryModule, metrics: metricsModule, profiles: profilesModule,
  work: workModule, skills: skillsModule, items: itemsModule, lines: linesModule,
} satisfies Record<string, ModuleManifest>;
type Id = keyof typeof manifests;
const EIGHT = Object.keys(manifests) as Id[];
const POINTS = ["briefSections", "studySummary", "codeDesigns", "flowObjectKinds", "flowObjectStages", "flowStageDrivers", "flowLedgers", "peerCommands", "insightSections", "learningDigestParts"] as const satisfies readonly (keyof ExtensionPoints)[];
const tool = (app: App): ToolContext => ({ app, userId: "owner", runId: null, actor: "agent", spaceId: "personal", spaces: null, tools: null });
const serve = (app: App) => startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
/** A route's answer refusing because `kind` is off (409 with the kind and why), not for some other conflict. */
const closedAnswer = (res: { statusCode: number; json(): { error?: string } }, kind: string) =>
  expect([res.statusCode, res.json().error]).toEqual([409, expect.stringContaining(contextOffText(kind))]);
const opened: App[] = [];
const open = async (home?: string) => { const app = await testApp(home); opened.push(app); return app; };

afterEach(async () => {
  vi.restoreAllMocks();
  setModulesForTests(); syncModules({}); registeredRoutes.clear();
  for (const app of opened.splice(0)) { closeReadProcess(app); try { app.db.close(); } catch { /* closed by the test */ } }
  await new Promise<void>(r => setImmediate(r));
});

/** Every process-wide table the modules put something into, in its order (as context-module-integration.test.ts has it). */
function registrations() {
  return {
    tools: toolList().map(t => [t.name, t.module ?? ""] as const),
    groups: TOOL_GROUPS.map(g => [g.id, [...g.tools]] as const),
    roleTools: [...ROLE_TOOLS], starters: [...CODE_STARTERS], coreTools: [...CORE_TOOLS],
    roles: [...roleNames],
    roleGroups: roleGroups.map(g => [g.id, [...g.roles]] as const),
    upkeep: [...upkeepRoles].sort(),
    runKinds: [...__testHandlers.keys()],
    schedules: Object.keys(scheduleLabels),
    routes: Object.entries(ROUTE_RULES).map(([k, v]) => [k, JSON.stringify(v)] as const),
    commands: Object.keys(modulePeerCommands), diagnostics: [...peerDiagnostics.keys()],
    pull: pullTables.map(t => t.name),
    consumers: contextConsumers().map(c => `${c.owner}:${c.consumer.id}`),
    extensions: POINTS.map(p => [p, extensions(p).length] as const),
  };
}
type Registrations = ReturnType<typeof registrations>;

/** The all-on tables with the modules `gone` off (those named and the ones that require them): theirs out, the rest in place and order. */
function without(on: Registrations, gone: string[]): Registrations {
  const ms = gone.map(id => {
    const manifest = moduleList.find(m => m.id === id);
    if (!manifest) throw new Error("缺少模块清单：" + id);
    return manifest;
  });
  const set = <T>(f: (m: ModuleManifest) => T[]) => new Set(ms.flatMap(f));
  const groups = set(m => (m.toolGroups ?? []).map(g => g.id)), handIn = set(m => m.toolMarks?.handIn ?? []);
  const roles = set(m => (m.roles ?? []).map(r => r.name)), kinds = set(m => Object.keys(m.runKinds ?? {}));
  const schedules = set(m => (m.schedules ?? []).map(s => s.kind)), routes = set(m => Object.keys(m.routes?.rules ?? {}));
  const sets = ms.flatMap(m => m.extends?.peerCommands ?? []);
  const commands = new Set(sets.flatMap(s => Object.keys(s.commands))), diagnostics = new Set(sets.flatMap(s => Object.keys(s.diagnostics ?? {})));
  const pull = set(m => m.pull?.enabledOnly ? (m.pull.tables ?? []).map(t => t.name) : []);
  const consumers = set(m => (m.consumers ?? []).map(c => `${m.id}:${c.id}`));
  const lost = (p: typeof POINTS[number]) => ms.reduce((n, m) => n + (m.extends?.[p]?.length ?? 0), 0)
    + registeredExtensions(p).filter(r => gone.includes(r.module)).length;
  return {
    tools: on.tools.filter(([, m]) => !gone.includes(m)),
    groups: on.groups.filter(([id]) => !groups.has(id)),
    roleTools: on.roleTools.filter(t => !handIn.has(t)), starters: on.starters, coreTools: on.coreTools.filter(t => !handIn.has(t)),
    roles: on.roles.filter(r => !roles.has(r)),
    roleGroups: on.roleGroups.map(([id, list]) => [id, list.filter(r => !roles.has(r))] as const),
    upkeep: on.upkeep.filter(r => !roles.has(r)),
    runKinds: on.runKinds.filter(k => !kinds.has(k)),
    schedules: on.schedules.filter(k => !schedules.has(k)),
    routes: on.routes.filter(([k]) => !routes.has(k)),
    commands: on.commands.filter(c => !commands.has(c)), diagnostics: on.diagnostics.filter(d => !diagnostics.has(d)),
    pull: on.pull.filter(t => !pull.has(t)),
    consumers: on.consumers.filter(c => !consumers.has(c)),
    extensions: on.extensions.map(([p, n]) => [p, n - lost(p)] as const),
  };
}

/** The receipt bytes as context-prompt-equivalence.test.ts writes them (kept in step with it by hand: that file is G0's). */
function receiptBytes(receipts: PromptReceipt[]) {
  const header = "# 旧入口提示词回执（UTF-8，LF）\n# 占位符：<DATA_DIR> 替换隔离临时数据目录；该目录内的路径分隔符固定为 /。\n# 时间、用户、消息及数据 id 均由固定输入生成；不替换或规整提示词空白。\n";
  return Buffer.from(header + receipts.map((r, i) => `\n=== 第 ${i + 1} 轮；systemSent=${r.systemSent} ===\n--- system (${Buffer.byteLength(r.system, "utf8")} bytes) ---\n${r.system}\n--- message (${Buffer.byteLength(r.message, "utf8")} bytes) ---\n${r.message}\n`).join(""), "utf8");
}
const fixture = (branch: string) => readFileSync(fileURLToPath(new URL(`../agent/context-prompt-fixtures/${branch}.txt`, import.meta.url)));

/** The snapshot agrees with the switch: the kinds of every module off are off for it, the other kinds off only by a requirement. */
function expectSnapshot(label: string) {
  const gone = new Set(moduleSwitch().off.map(o => o.id));
  const off = contextState().off;
  for (const { owner, declaration } of contextDeclarations()) if (gone.has(owner)) expect(off, `${label}: ${declaration.id}`).toContainEqual({ id: declaration.id, owner, reason: "module" });
  for (const o of off) expect(o.reason === "module" ? gone.has(o.owner) : o.reason.startsWith("requires "), `${label}: ${o.id} ${o.reason}`).toBe(true);
}

it("2b 的八个模块全开、单独关、两两关和全关：登记只撤自己的（含跟着关的），快照和开关一致，再开原样；只关种类不撤登记；提示词字节不变", async () => {
  const app = await open();
  const on = registrations();
  expect(moduleSwitch().off).toEqual([]);
  expect(contextState().off).toEqual([]);
  for (const key of ["roles", "runKinds", "schedules", "commands", "diagnostics", "consumers"] as const) expect(new Set(on[key]).size, key).toBe(on[key].length);
  for (const key of ["tools", "groups", "routes"] as const) expect(new Set(on[key].map(([id]) => id)).size, key).toBe(on[key].length);
  expect(workModule.requires).toEqual(["wiki"]);
  expect(linesModule.requires).toEqual(["items"]);

  const subsets: Id[][] = [...EIGHT.map(id => [id]), ...EIGHT.flatMap((a, i) => EIGHT.slice(i + 1).map(b => [a, b])), EIGHT];
  for (const named of subsets) {
    const label = named.join("+");
    syncModules({ modules: { disabled: named } });
    const gone = moduleSwitch().off.map(o => o.id);
    // Closing items also closes flows, so studies follows transitively; team tracking needs items too.
    expect(new Set(gone), label).toEqual(new Set([...named, ...(named.includes("wiki") ? ["work"] : []), ...(named.includes("items") ? ["lines", "tracking", "flows", "studies"] : [])]));
    expect(registrations(), label).toEqual(without(on, gone));
    expectSnapshot(label);
    syncModules({});
    expect(registrations(), `${label} 再开`).toEqual(on);
    expect(contextState().off, `${label} 再开`).toEqual([]);
  }

  // Kinds off by `context.disabled` alone take nothing out of the tables: their entries refuse at the boundary (the tests below).
  syncModules({ context: { disabled: ["definitions", "chats", "people", "lines", "items", "memory"] } });
  expect(moduleSwitch().off).toEqual([]);
  expect(registrations()).toEqual(on);
  expect(contextState().off.map(o => o.id).sort()).toEqual(["chats", "definitions", "flows", "items", "lines", "memory", "people"]);
  syncModules({});
  app.db.close();

  for (const branch of ["session-first", "task-with-vectors", "replay"] as const) {
    expect(branches).toContain(branch);
    const { receipts } = await generatePrompt(branch);
    expect(receiptBytes(receipts).equals(fixture(branch)), branch).toBe(true);
  }
}, 300_000);

/** The heartbeat's own handler on a real scheduled run (as module-lines-off.test.ts runs it). */
async function heartbeat(app: App) {
  await ensureDefaultSchedules(app);
  if (!(await listRuns(app, { kind: "heartbeat" })).length) expect(await triggerSchedule(app, "heartbeat")).toBe(true);
  const [job] = await listRuns(app, { kind: "heartbeat" });
  return __testHandlers.get("heartbeat")!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
}

it("巡检按快照拆分：模块关、种类关都不调关着的杂事，其余照常；再开都调", async () => {
  const app = await open();
  const chores = {
    offerDeadlineChecks: vi.spyOn(deadlines, "offerDeadlineChecks"),
    queueDeadlineCheck: vi.spyOn(deadlines, "queueDeadlineCheck"),
    deliverDueReminders: vi.spyOn(reminders, "deliverDueReminders"),
    collectOwnerReplies: vi.spyOn(coach, "collectOwnerReplies"),
    coachDue: vi.spyOn(coach, "coachDue"),
    problemsDue: vi.spyOn(problems, "problemsDue"),
    collectDue: vi.spyOn(metrics, "collectDue"),
    assistDue: vi.spyOn(listenAssist, "assistDue"),
    sharedLinesDue: vi.spyOn(linesHeartbeat, "sharedLinesDue"),
    morningDue: vi.spyOn(today, "morningDue"),
    lineLifecycleDue: vi.spyOn(lifecycle, "lineLifecycleDue"),
    checkStageGitSignals: vi.spyOn(signals, "checkStageGitSignals"),
    flowReminders: vi.spyOn(engine, "flowReminders"),
    checkUnclaimedCommits: vi.spyOn(commits, "checkUnclaimedCommits"),
    followContexts: vi.spyOn(follow, "followContexts"),
    labelReplies: vi.spyOn(replyOutcomes, "labelReplies"),
    scheduleOutcomeReview: vi.spyOn(outcomeReview, "scheduleOutcomeReview"),
    scheduleDistill: vi.spyOn(distill, "scheduleDistill"),
  };
  type Chore = keyof typeof chores;
  const stages: Chore[] = ["checkStageGitSignals", "flowReminders"];
  const items: Chore[] = ["offerDeadlineChecks", "queueDeadlineCheck", "deliverDueReminders", "morningDue", "followContexts", "checkUnclaimedCommits", ...stages];
  const lines: Chore[] = ["assistDue", "sharedLinesDue", "lineLifecycleDue"];
  // What each setting leaves out; everything else is called. With the switch and the snapshot both saying so.
  const cases: [string, Parameters<typeof syncModules>[0], Chore[]][] = [
    ["全开", {}, []],
    ...EIGHT.map(id => [`关 ${id}`, { modules: { disabled: [id] } }, {
      wiki: ["scheduleDistill"], memory: [], metrics: ["collectDue"], profiles: [], work: [], skills: [],
      items: [...items, ...lines], lines,
    }[id] as Chore[]] as [string, Parameters<typeof syncModules>[0], Chore[]]),
    ["八个全关", { modules: { disabled: EIGHT } }, ["scheduleDistill", "collectDue", ...items, ...lines]],
    ["关闭流程模块", { modules: { disabled: ["flows"] } }, stages],
    ["只关闭流程种类", { context: { disabled: ["flows"] } }, stages],
    ["context.disabled 关线", { context: { disabled: ["lines"] } }, lines],
    ["context.disabled 关事项", { context: { disabled: ["items"] } }, [...items, ...lines]],
    // The owner's answers become cases, problems are followed up, replies labelled and answers swept only from chats.
    ["context.disabled 关聊天", { context: { disabled: ["chats"] } }, ["collectOwnerReplies", "problemsDue", "labelReplies", "scheduleOutcomeReview"]],
    ["context.disabled 关口径和人物卡", { context: { disabled: ["definitions", "people"] } }, []],
    ["再开", {}, []],
  ];
  for (const [label, config, skipped] of cases) {
    syncModules(config);
    for (const spy of Object.values(chores)) spy.mockClear();
    await heartbeat(app);
    const called = Object.fromEntries(Object.entries(chores).map(([name, spy]) => [name, spy.mock.calls.length > 0]));
    expect(called, label).toEqual(Object.fromEntries(Object.keys(chores).map(name => [name, !skipped.includes(name as Chore)])));
  }
  // The gate is the snapshot's: what was left out is what it says is stopped.
  syncModules({ context: { disabled: ["chats", "lines"] } });
  expect(["intake.cases", "problem-follow", "chat.reply-outcomes", "outcome-review", "items.lines"].map(consumerActive)).toEqual([false, false, false, false, false]);
  expect(["item-deadline-check", "listen-coach", "metrics.collect-due", "flows.engine", "distill"].map(consumerActive)).toEqual([true, true, true, true, true]);
}, 180_000);

it("巡检交给预筛的新材料不带关着的聊天，再开照带", async () => {
  const app = await open();
  await upsertItem(app, undefined, { kind: "watch", title: "关注项目 A 的发布" }, "user");
  const chat = (await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "chat:group-a/2026-12", title: "项目 A 群", text: "小王：发布推迟到周五" })).id;
  const doc = (await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "发布说明", title: "发布说明", text: "项目 A 的发布说明" })).id;
  const gate = vi.spyOn(heartbeatGate, "heartbeatGate").mockResolvedValue({ look: false, why: "没有要说的" });
  const handed = async (config: Parameters<typeof syncModules>[0]) => {
    syncModules(config);
    gate.mockClear();
    // Each snapshot tests admission of the same fresh fixture, not resuming completed patrol pages.
    await run(app.db, "delete from kv where key='heartbeat_source_cursor'");
    await run(app.db, "insert into kv(key,value) values('heartbeat_at', ?) on conflict(key) do update set value = excluded.value", new Date(Date.now() - 3600_000).toISOString());
    await heartbeat(app);
    return gate.mock.calls.flatMap(c => c[2].map(f => f.id)).sort();
  };
  expect(await handed({})).toEqual([chat, doc].sort());
  expect(await handed({ context: { disabled: ["chats"] } })).toEqual([doc]);
  expect(await handed({})).toEqual([chat, doc].sort());
}, 120_000);

it("context.disabled 单独关线：模块开着，线本身读不到、挂不上、建不了，线下的事项照常；重启再开原样", async () => {
  const home = await testHome();
  let app = await open(home);
  const line = await upsertItem(app, undefined, { kind: "line", title: "项目 A 的发布" }, "user");
  const item = await upsertItem(app, undefined, { title: "核对发布清单" }, "user");
  await setParent(app, item.id, line.id);
  const loose = await upsertItem(app, undefined, { title: "约小王回访" }, "user");
  app.db.close();

  writeHomeConfig(home, { context: { disabled: ["lines"] } });
  app = await open(home);
  const http = await serve(app);
  try {
    expect([moduleEnabled("lines"), contextActive("lines"), contextActive("items")]).toEqual([true, false, true]);
    expect(contextState().off).toEqual([{ id: "lines", owner: "lines", reason: "config" }]);
    const read = await callTool(tool(app), "read_item", { item_id: line.id });
    expect([read.isError, read.text]).toEqual([true, expect.stringContaining("（lines）已关闭：设置 context.disabled 关掉了")]);
    expect((await callTool(tool(app), "read_item", { item_id: item.id })).isError).toBe(false);
    const listed = (await callTool(tool(app), "list_items", {})).text;
    expect(listed).toContain("核对发布清单");
    expect(listed).not.toContain("项目 A 的发布");
    expect((await callTool(tool(app), "upsert_item", { kind: "line", title: "项目 B" })).isError).toBe(true);
    closedAnswer(await http.inject(`/api/items/${line.id}`), "lines");
    expect((await http.inject(`/api/items/${item.id}`)).statusCode).toBe(200);
    closedAnswer(await http.inject({ method: "POST", url: "/api/items", payload: { title: "项目 B", kind: "line" } }), "lines");
    closedAnswer(await http.inject({ method: "PUT", url: `/api/items/${loose.id}/parent`, payload: { parent: line.id } }), "lines");
    closedAnswer(await http.inject({ method: "PATCH", url: `/api/items/${loose.id}`, payload: { kind: "line" } }), "lines");
    expect((await http.inject("/api/listen/shared-lines")).json()).toEqual({ lines: [] });
    expect(await one(app.db, "select parent_id from items where id = ?", loose.id)).toEqual({ parent_id: null });
  } finally { await http.close(); app.db.close(); }

  writeHomeConfig(home, {});
  app = await open(home);
  expect(contextActive("lines")).toBe(true);
  expect((await callTool(tool(app), "read_item", { item_id: line.id })).text).toContain("项目 A 的发布");
  expect((await callTool(tool(app), "list_items", {})).text).toContain("项目 A 的发布");
  await setParent(app, loose.id, line.id);
  expect(await one(app.db, "select parent_id from items where id = ?", loose.id)).toEqual({ parent_id: line.id });
}, 120_000);

it("启动按快照：关着的种类不建索引、不播种、不迁移，日志说明关了什么、哪些不认识、哪些不能关；再开启动时补上", async () => {
  const home = await testHome({ context: { disabled: ["skills", "items", "pages", "bogus", "sources"] } });
  const page = () => one(opened.at(-1)!.db, "select id from pages where slug = 'guides/手册'");
  const start = async () => {
    const app = await open(home);
    // Written by hand while the service was down: the start indexes it.
    mkdirSync(join(wikiDir(app, "personal"), "guides"), { recursive: true });
    writeFileSync(join(wikiDir(app, "personal"), "guides", "手册.md"), "---\ntitle: 手册\n---\n\n项目 A 的上线手册。\n");
    vi.spyOn(AppClass, "open").mockResolvedValue(app);
    // Stopped at the HTTP boundary: everything the start does before it serves has run.
    const checkpoint = new Error("test boot checkpoint");
    vi.spyOn(httpServer, "startServer").mockRejectedValue(checkpoint);
    await expect(boot(home, { quiet: true, background: false })).rejects.toBe(checkpoint);
    vi.mocked(AppClass.open).mockRestore(); vi.mocked(httpServer.startServer).mockRestore();
    return app;
  };
  const log = vi.spyOn(console, "log");
  const warn = vi.spyOn(console, "warn");
  const migrate = vi.spyOn(listenItems, "migrateItemContexts");
  const attach = vi.spyOn(engine, "attachFlows");
  let app = await start();
  expect(app.config.context.disabled).toEqual(["skills", "items", "pages", "bogus", "sources"]);
  const off = contextState().off.map(o => o.id);
  expect(off).toEqual(expect.arrayContaining(["skills", "items", "lines", "flows", "pages", "work"]));
  expect(contextState().unknown).toEqual(["bogus"]);
  expect(contextState().refused).toContainEqual({ id: "sources", reason: "config" });
  const logged = log.mock.calls.map(c => String(c[0]));
  for (const id of off) expect(logged, id).toContain(`[omem] ${contextOffText(id)}`);
  const warned = warn.mock.calls.map(c => String(c[0]));
  expect(warned).toContain("[omem] 设置 context.disabled 里的 bogus 不是已声明的种类，忽略");
  expect(warned).toContain("[omem] 种类 sources 不能关，照常开着");
  expect(await page()).toBeUndefined();
  expect(existsSync(join(app.libraryDir, "_skills", "data-sources", "SKILL.md"))).toBe(false);
  expect(await one(app.db, "select key from kv where key like 'rule_pack_seeded:%'")).toBeUndefined();
  expect(existsSync(join(app.libraryDir, "_flows", "delivery.yaml"))).toBe(false);
  expect(migrate).not.toHaveBeenCalled();
  expect(attach).not.toHaveBeenCalled();
  expect(moduleSwitch().off).toEqual([]);
  app.db.close();

  writeHomeConfig(home, {});
  log.mockClear();
  app = await start();
  expect(contextState().off).toEqual([]);
  expect(log.mock.calls.map(c => String(c[0])).filter(l => l.includes("已关闭："))).toEqual([]);
  expect(await page()).toEqual({ id: "personal/guides/手册" });
  expect(existsSync(join(app.libraryDir, "_skills", "data-sources", "SKILL.md"))).toBe(true);
  expect(await one(app.db, "select key from kv where key like 'rule_pack_seeded:%'")).toBeTruthy();
  expect(existsSync(join(app.libraryDir, "_flows", "delivery.yaml"))).toBe(true);
  expect(migrate).toHaveBeenCalledOnce();
  expect(attach).toHaveBeenCalledOnce();
}, 180_000);

it("context.disabled 单独关口径、聊天、人物卡：经设置存下、重启生效，模块都开着；工具、接口和检索拒绝或排掉它们，别的照常；再开原样", async () => {
  const home = await testHome();
  let app = await open(home);
  const def = (await upsertSource(app, { spaceId: "personal", kind: "work", uri: "work/数据/口径/示例系统/订单.md", title: "订单", text: "订单口径：只统计已提交的订单" })).id;
  const chat = (await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "chat:group-a/2026-12", title: "项目 A 群", text: "小王：订单口径要改成按支付时间" })).id;
  const doc = (await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "订单说明", title: "订单说明", text: "订单流程的说明" })).id;
  await writePage(app, "personal", "people/小王", { meta: { title: "小王", kind: "person" }, body: "小王负责订单流程" });
  await writePage(app, "personal", "guides/订单", { meta: { title: "订单指南" }, body: "订单流程的指南" });
  const thread = await createThread(app, { channel: "web", spaceId: "personal", userId: "owner" });
  await addMessage(app, thread.id, "user", "订单口径是什么");
  const msg = (await one<{ id: string }>(app.db, "select id from messages where conversation_id = ?", thread.id))!.id;
  const disabled = ["definitions", "chats", "people"];
  expect(configSchema.parse({ context: { disabled } }).context).toEqual({ disabled });
  expect(configSchema.parse({}).context).toEqual({ disabled: [] });

  // Saved through the settings: kept in config.json, nothing changes until the next start.
  let http = await serve(app);
  try {
    const saved = await http.inject({ method: "PUT", url: "/api/settings", payload: { context: { disabled } } });
    expect(saved.statusCode, saved.body).toBe(200);
    expect((await http.inject("/api/settings")).json().config.context).toEqual({ disabled });
    expect(contextActive("chats")).toBe(true);
    expect((await callTool(tool(app), "read_source", { source: def })).isError).toBe(false);
  } finally { await http.close(); app.db.close(); }
  expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).context).toEqual({ disabled });

  app = await open(home);
  http = await serve(app);
  try {
    expect(moduleSwitch().off).toEqual([]);
    expect(contextState().off.map(o => [o.id, o.owner, o.reason]).sort()).toEqual([["chats", "sources", "config"], ["definitions", "sources", "config"], ["people", "sources", "config"]]);
    const refused = async (name: string, args: object, kind: string) => {
      const r = await callTool(tool(app), name, args);
      expect([r.isError, r.text], name).toEqual([true, expect.stringContaining(`${contextOffText(kind)}，不能`)]);
    };
    expect(contextOffText("definitions")).toBe("口径（definitions）已关闭：设置 context.disabled 关掉了");
    // 口径.
    await refused("read_source", { source: def }, "definitions");
    await refused("write_file", { space: "personal", path: "数据/口径/示例系统/退款.md", content: "# 退款\n\n只算已到账的。" }, "definitions");
    // 聊天.
    await refused("read_source", { source: chat }, "chats");
    await refused("read_source", { source: `msg:${msg}` }, "chats");
    await refused("list_conversations", {}, "chats");
    await refused("read_conversation", { conversation: thread.id }, "chats");
    // 人物卡.
    await refused("read_page", { page: "people/小王" }, "people");
    await refused("write_page", { page: "people/小林", title: "小林", summary: "小林", body: "小林负责回访", kind: "person" }, "people");
    await refused("read_profile", { subject: "person:people/小王" }, "people");
    const pages = (await callTool(tool(app), "list_pages", { space: "personal" })).text;
    expect(pages).toContain("guides/订单");
    expect(pages).not.toContain("people/小王");
    // The rest as before.
    expect((await callTool(tool(app), "read_source", { source: doc })).text).toContain("订单流程的说明");
    expect((await callTool(tool(app), "read_page", { page: "guides/订单" })).text).toContain("订单流程的指南");
    // The routes.
    closedAnswer(await http.inject(`/api/sources/${def}`), "definitions");
    closedAnswer(await http.inject(`/api/sources/${chat}`), "chats");
    expect((await http.inject(`/api/sources/${doc}`)).statusCode).toBe(200);
    closedAnswer(await http.inject(`/api/messages/${msg}`), "chats");
    closedAnswer(await http.inject({ method: "POST", url: `/api/sources/${def}/move`, payload: { space: "personal", hash: "stale", reason: "挪到别处" } }), "definitions");
    const tree = (await http.inject("/api/sources/tree?space=personal")).body;
    expect(tree).not.toContain(def);
    expect(tree).not.toContain(chat);
  } finally { await http.close(); app.db.close(); }

  writeHomeConfig(home, {});
  app = await open(home);
  expect(contextState().off).toEqual([]);
  expect((await callTool(tool(app), "read_source", { source: def })).text).toContain("只统计已提交的订单");
  expect((await callTool(tool(app), "read_source", { source: `msg:${msg}` })).text).toContain("订单口径是什么");
  expect((await callTool(tool(app), "read_conversation", { conversation: thread.id })).text).toContain("订单口径是什么");
  expect((await callTool(tool(app), "read_page", { page: "people/小王" })).text).toContain("小王负责订单流程");
  expect((await callTool(tool(app), "list_pages", { space: "personal" })).text).toContain("people/小王");
  // The search on the same data, with the three on and off (its reader keeps the data file open, so this comes last:
  // on Windows the file is not opened again while it runs).
  const hits = async () => (await search(app, "订单", { userId: "owner", limit: 10 })).map(h => h.sourceId ?? h.id);
  const on = await hits();
  expect(on).toEqual(expect.arrayContaining([def, chat, doc]));
  syncModules({ context: { disabled } });
  const off = await hits();
  expect(off).toContain(doc);
  for (const id of [def, chat, "page:people/小王"]) expect(off.some(h => h.includes(id)), id).toBe(false);
  syncModules({});
  expect(await hits()).toEqual(on);
}, 180_000);
