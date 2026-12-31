// The modules integrated so far (docs/v2/restructure/context.md §3): learn, insights, studies, designs,
// improve and profiles. Each has its own test of being turned off alone;
// this one turns them off together, in pairs and back on, through the real entry points: opening a data
// directory, the worker after a restart (in a child: it is process-wide and starts once), the HTTP server,
// the tools, the flows and coding. A module turned off takes away only what is its own.
import { seqMap } from "../../../src/core/seq.ts";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import YAML from "yaml";
import { callTool, toolList, type ToolContext } from "../../../src/agents/tools.ts";
import { CODE_STARTERS, CORE_TOOLS, ROLE_TOOLS, TOOL_GROUPS } from "../../../src/agents/tool-help.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { all, one, run, dbTurn } from "../../../src/core/db.ts";
import { git } from "../../../src/core/git.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { now } from "../../../src/core/util.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { profilesModule } from "../../../src/context/profiles/module.ts";
import { peerToolContext } from "../../../src/kernel/agent/host/peer-agent.ts";
import { roleGroupOf, roleGroups, roleNames, upkeepRoles } from "../../../src/kernel/agent/role-catalog.ts";
import { loadRole, prepareRun } from "../../../src/kernel/agent/run/runner.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { __testHandlers, createRun, getRun, setRunOutput, type Run, type RunContext } from "../../../src/kernel/agent/run/runs.ts";
import { receive } from "../../../src/kernel/agent/session/inbox.ts";
import { releaseAll } from "../../../src/kernel/agent/session/sessions.ts";
import { createThread } from "../../../src/kernel/agent/session/threads.ts";
import "../../../src/kernel/agent/jobs.ts";
import { answerAsk, getAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { sweepStaleAsks } from "../../../src/kernel/asks/ask-expiry.ts";
import { disabledAskModule } from "../../../src/kernel/asks/handlers.ts";
import { ROUTE_RULES } from "../../../src/kernel/identity/routes.ts";
import { contextConsumers } from "../../../src/kernel/modules/context-registry.ts";
import { extensions, registeredExtensions, type ExtensionPoints } from "../../../src/kernel/modules/extension-points.ts";
import { setModulesForTests, syncModules } from "../../../src/kernel/modules/host.ts";
import type { ModuleManifest } from "../../../src/kernel/modules/manifest.ts";
import { modulePeerCommands, peerDiagnostics } from "../../../src/kernel/peers/peer-commands.ts";
import { pullTables } from "../../../src/kernel/peers/pull-data.ts";
import { defaultSchedule, ensureDefaultSchedules, scheduleLabels, triggerSchedule } from "../../../src/kernel/runs/scheduler.ts";
import { registeredRoutes, startServer } from "../../../src/app/http/server.ts";
import { runCodeTask } from "../../../src/loops/coding/code.ts";
import { codeChainFor } from "../../../src/loops/coding/tasks/code-chain.ts";
import { designsModule } from "../../../src/loops/designs/module.ts";
import { createDesign, designForWork, submitRevision } from "../../../src/loops/designs/store.ts";
import { saveFlow } from "../../../src/loops/flows/definitions.ts";
import { advance, ownerAction, startFlow } from "../../../src/loops/flows/engine.ts";
import { getStage, itemFlow } from "../../../src/loops/flows/store.ts";
import { isTaped } from "../../../src/loops/improve/evals/tape.ts";
import { improveModule } from "../../../src/loops/improve/module.ts";
import { insightsModule } from "../../../src/loops/insights/module.ts";
import { learnModule } from "../../../src/loops/learn/module.ts";
import { studiesModule } from "../../../src/loops/studies/module.ts";
import { proposeDirections } from "../../../src/loops/studies/service.ts";
import { trials } from "../../../src/loops/studies/store.ts";
// Loaded up front: asking for a design's confirmation refreshes a follow-up's card through them, in the background.
import "../../../src/loops/supervise/supervisor-code.ts";
import "../../../src/loops/supervise/supervisor-report.ts";
import { branches, generatePrompt, type PromptReceipt } from "../agent/context-prompt-helpers.ts";
import { testApp, testHome, writeHomeConfig } from "../../helpers.ts";

type App = Awaited<ReturnType<typeof testApp>>;
const manifests = { learn: learnModule, insights: insightsModule, studies: studiesModule, designs: designsModule, improve: improveModule, profiles: profilesModule } satisfies Record<string, ModuleManifest>;
type Id = keyof typeof manifests;
const SIX = Object.keys(manifests) as Id[];
const off = (...ids: Id[]) => ({ modules: { disabled: ids } });
const POINTS = ["briefSections", "studySummary", "codeDesigns", "flowObjectKinds", "flowObjectStages", "flowStageDrivers", "flowLedgers", "peerCommands", "insightSections", "learningDigestParts"] as const satisfies readonly (keyof ExtensionPoints)[];
const later = () => new Date(Date.now() + 3600_000).toISOString();
const flow = (id: string, stages: object[]) => YAML.stringify({ id, name: "示例流程", stages });
const reply = { text: "改好了", stopReason: "end_turn", agent: "fake", profileId: "fake", ai: { profile: "fake" } };

afterEach(async () => {
  vi.restoreAllMocks();
  await releaseAll();
  setModulesForTests(); syncModules({}); registeredRoutes.clear();
  await new Promise<void>(r => setImmediate(r));
});

/** Every process-wide table the six modules put something into, in its order. */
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

/** What the all-on tables look like with the modules `gone` turned off: theirs taken out, everything else in place and order. */
function without(on: Registrations, gone: Id[]): Registrations {
  const ms = gone.map(id => manifests[id]);
  const set = <T>(f: (m: ModuleManifest) => T[]) => new Set(ms.flatMap(f));
  const groups = set(m => (m.toolGroups ?? []).map(g => g.id)), handIn = set(m => m.toolMarks?.handIn ?? []);
  const roles = set(m => (m.roles ?? []).map(r => r.name)), kinds = set(m => Object.keys(m.runKinds ?? {}));
  const schedules = set(m => (m.schedules ?? []).map(s => s.kind)), routes = set(m => Object.keys(m.routes?.rules ?? {}));
  const sets = ms.flatMap(m => m.extends?.peerCommands ?? []);
  const commands = new Set(sets.flatMap(s => Object.keys(s.commands))), diagnostics = new Set(sets.flatMap(s => Object.keys(s.diagnostics ?? {})));
  const pull = set(m => m.pull?.enabledOnly ? (m.pull.tables ?? []).map(t => t.name) : []);
  const consumers = set(m => (m.consumers ?? []).map(c => `${m.id}:${c.id}`));
  const lost = (p: typeof POINTS[number]) => ms.reduce((n, m) => n + (m.extends?.[p]?.length ?? 0), 0)
    + registeredExtensions(p).filter(r => (gone as string[]).includes(r.module)).length;
  return {
    tools: on.tools.filter(([, m]) => !(gone as string[]).includes(m)),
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

/** A repository space with one commit, a conversation the delegations report to, and the fake Agent's profile. */
async function workspace(app: App) {
  app.config.agents.profiles.push(agentProfileSchema.parse({ id: "fake", name: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], idleTimeoutMs: 60_000 }));
  app.config.agents.default = "fake";
  const dir = join(app.home, "repo");
  mkdirSync(dir);
  git(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, "app.ts"), "export const value = 1;\n");
  git(dir, ["add", "."]);
  git(dir, ["-c", "user.name=Example", "-c", "user.email=example@example.com", "commit", "-qm", "初始代码"]);
  await createSpace(app, { id: "project-a", name: "项目 A", kind: "repo", rootPath: dir });
  const t = await createThread(app, { channel: "web", spaceId: "project-a", userId: "owner" });
  const ask = await dbTurn(async () => {
    const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "project-a", title: "交办", input: { conversationId: t.id } });
    await run(app.db, "update runs set status='done', finished_at=? where id=?", now(), ask.id);
    return ask;
  });
  return ask;
}
/** A delegation's first round as the worker starts it, the settings wanting a design first. */
async function delegation(app: App, ask: Run, title: string) {
  const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "project-a", title, parentId: ask.id,
    input: { task: title, repos: ["project-a"], taskMode: false, preCheck: false, design: "always" } });
  await codeChainFor(app, r);
  return r;
}
const round = async (app: App, r: Run) => runCodeTask({ app, run: await getRun(app, r.id), signal: new AbortController().signal, event() {}, output: data => setRunOutput(app, r.id, data) });
/** The turns a run would get (role, tools, task), without an Agent. */
function turns() {
  const seen: { role: string; tools: Set<string>; task: string }[] = [];
  vi.spyOn(runner, "runRole").mockImplementation(async (app, input) => {
    const prepared = await prepareRun(app, { ...input, actor: { role: input.role! } });
    seen.push({ role: input.role!, tools: prepared.tools, task: input.task });
    return reply as Awaited<ReturnType<typeof runner.runRole>>;
  });
  return seen;
}
const agentCtx = (app: App, runId: string): ToolContext => ({ app, runId, spaceId: "project-a", spaces: ["project-a", "personal"], tools: null, actor: "agent", userId: "owner" });

it("全开时六个模块的登记与各自单独测试记下的一致，关掉任一、任两个或全部只撤自己的，再开恢复原样，提示词字节不变", async () => {
  const app = await testApp();
  try {
    const on = registrations();
    // Each module's own, as its module-*-off test has it.
    expect(learnModule.adopts).toEqual({ roles: ["tutor"], runKinds: ["tutor", "learn-feed"], schedules: ["learn"] });
    expect(insightsModule.adopts).toEqual({ schedules: ["learning-digest"] });
    expect(studiesModule.adopts).toEqual({ runKinds: ["peer-trial"] });
    expect(designsModule.adopts).toEqual({ roles: ["tech-designer"], runKinds: ["design"] });
    expect(improveModule.adopts).toEqual({ roles: ["replay-judge", "eval-judge", "eval-author"], runKinds: ["replay", "replay-arm", "replay-judge", "eval", "eval-arm", "eval-judge", "eval-author"], schedules: ["replay", "eval-collect"] });
    expect(profilesModule.adopts).toEqual({ runKinds: ["profile-review", "role-merge"] });
    expect(on.groups.map(([id]) => id).filter(id => ["learning", "evals", "study", "design"].includes(id))).toEqual(["learning", "evals", "study", "design"]);
    expect(TOOL_GROUPS.find(g => g.id === "code-handin")?.tools).toContain("submit_design");
    expect(ROLE_TOOLS).toContain("submit_design");
    expect(roleGroupOf("tutor")).toMatchObject({ id: "wiki" });
    expect(roleGroupOf("tutor")!.roles.at(-1)).toBe("tutor");
    expect(roleGroupOf("replay-judge")!.roles.slice(-3)).toEqual(["replay-judge", "eval-author", "eval-judge"]);
    expect(roleGroupOf("tech-designer")?.id).toBe("code");
    for (const role of ["tutor", "replay-judge", "eval-judge", "eval-author"]) expect(upkeepRoles.has(role)).toBe(true);
    for (const kind of ["tutor", "learn-feed", "peer-trial", "design", "replay", "replay-arm", "replay-judge", "eval", "eval-arm", "eval-judge", "eval-author", "profile-review", "role-merge"]) expect(__testHandlers.has(kind)).toBe(true);
    expect(on.schedules.filter(k => ["learn", "learning-digest", "replay", "eval-collect"].includes(k))).toEqual(["learn", "learning-digest", "replay", "eval-collect"]);
    expect(defaultSchedule("learn")).toMatchObject({ cron: "12-59/15 * * * *", enabled: true });
    expect(defaultSchedule("learning-digest")).toMatchObject({ cron: "20 9 * * *", enabled: true });
    expect(defaultSchedule("replay")).toMatchObject({ cron: "30 4 * * *", enabled: false });
    expect(defaultSchedule("eval-collect")).toMatchObject({ cron: "50 4 * * *", enabled: true });
    for (const m of Object.values(manifests)) for (const [key, rule] of Object.entries(m.routes?.rules ?? {})) expect(ROUTE_RULES[key], key).toEqual(rule);
    expect(on.commands).toEqual(expect.arrayContaining(["insights", "replays", "replay-run"]));
    expect(on.diagnostics).toContain("replay");
    const slice = (from: string, to: string) => on.pull.slice(on.pull.indexOf(from), on.pull.indexOf(to) + 1);
    expect(slice("runs", "messages")).toEqual(["runs", "cards", "learn_goals", "card_interactions", "messages"]);
    expect(slice("run_scope", "notifications")).toEqual(["run_scope", "card_reviews", "notifications"]);
    expect(slice("item_stage_log", "item_changes")).toEqual(["item_stage_log", "study_scopes", "study_directions", "study_trials", "study_findings", "study_pushes", "item_tickets", "item_changes"]);
    expect(on.pull.slice(on.pull.indexOf("voice_sessions"), on.pull.indexOf("voice_sessions") + 4)).toEqual(["voice_sessions", "designs", "design_revisions", "item_events"]);
    expect(on.pull.slice(on.pull.indexOf("file_variants"), on.pull.indexOf("file_variants") + 4)).toEqual(["file_variants", "replays", "replay_effects", "req_nodes"]);
    expect(new Set(on.pull).size).toBe(on.pull.length);
    expect(on.consumers.filter(c => /^(learn|insights|studies|designs|improve|profiles):/.test(c)).sort()).toEqual([
      ...learnModule.consumers!.map(c => `learn:${c.id}`), "insights:insights.statistics", "insights:insights.learning-digest",
      "studies:study-trial", "studies:studies.ledger", "studies:studies.auto-follow", "designs:design", "designs:designs.store",
      ...["replay-judge", "eval-judge", "replay", "replay-arm", "eval", "eval-arm", "improve.eval-collect", "improve.retrieval", "eval-author"].map(id => `improve:${id}`),
      ...["improve.coach", "outcome-review", "ai-policy-draft", "improve.behavior-changes", "improve.meeting-outcomes"].map(id => `improve:${id}`),
      ...profilesModule.consumers!.map(c => `profiles:${c.id}`),
    ].sort());
    expect(Object.fromEntries(on.extensions)).toMatchObject({ briefSections: 1, studySummary: 1, codeDesigns: 1, flowObjectStages: 1, flowLedgers: 1 });
    expect(extensions("flowObjectKinds").map(k => k.kind)).toEqual(expect.arrayContaining(["design", "trials"]));
    for (const handler of ["study-plan", "study-escalate", "study-next-round", "design-confirm"]) expect(disabledAskModule(handler)).toBeUndefined();
    // Registered once each.
    for (const key of ["roles", "runKinds", "schedules", "commands", "diagnostics", "consumers"] as const) expect(new Set(on[key]).size, key).toBe(on[key].length);
    for (const key of ["tools", "groups", "routes"] as const) expect(new Set(on[key].map(([id]) => id)).size, key).toBe(on[key].length);

    // Every module alone, every pair and all six: only their own entries go, the rest stays in place and order.
    const subsets: Id[][] = [...SIX.map(id => [id]), ...SIX.flatMap((a, i) => SIX.slice(i + 1).map(b => [a, b])), SIX];
    for (const gone of subsets) {
      syncModules(off(...gone));
      expect(registrations(), gone.join("+")).toEqual(without(on, gone));
      for (const m of gone) for (const h of manifests[m].askHandlers ?? []) expect(disabledAskModule(h)).toBe(m);
      syncModules({});
      expect(registrations(), `${gone.join("+")} 再开`).toEqual(on);
    }
  } finally { app.db.close(); }

  // The prompt-equivalence fixtures still hold after the round trip.
  for (const branch of ["session-first", "task-with-vectors", "replay"] as const) {
    expect(branches).toContain(branch);
    const { receipts } = await generatePrompt(branch);
    expect(receiptBytes(receipts).equals(fixture(branch)), branch).toBe(true);
  }
}, 240000);

/** A study waiting on the owner's choice of directions (the `study-plan` card), as module-studies-off.test.ts makes it. */
async function plannedStudy(app: App) {
  const item = await upsertItem(app, undefined, { spaceId: "personal", kind: "watch", title: "示例研究" }, "user");
  await saveFlow(app, flow("plan-study", [
    { id: "plan", name: "定方向", by: { run: {} }, tools: ["propose_directions"] },
    { id: "try", name: "试验", by: { object: "trials" } },
  ]), "user");
  await startFlow(app, item.id, "plan-study", { actor: "owner", userId: "owner" });
  const runId = (await getStage(app, item.id, "plan")).control.runId!;
  await proposeDirections(app, { item: item.id, directions: [{ goal: "核对退出码", approach: "运行示例", acceptance: "逐项通过", trials: [{ object: "示例命令", check: "检查退出码" }] }] },
    { actor: "assistant", userId: "owner", runId });
  await run(app.db, "update runs set status='done',started_at=?,finished_at=? where id=?", now(), now(), runId);
  return { item, ask: (await getStage(app, item.id, "plan")).askId! };
}

/** The ordinary question path down to the Agent's boundary: only the ACP session is a stand-in. */
async function answer(app: App, runId: string) {
  const acp = await import("../../../src/kernel/agent/acp/acp.ts");
  vi.spyOn(acp, "openAcp").mockImplementation(async (_profile, options) => ({
    sessionId: options.resumeSessionId ?? "demo-session", agent: "fake-agent", resumed: !!options.resumeSessionId,
    system: false, alive: () => true, close() {}, discard: async () => {}, steer: async () => "unsupported" as const,
    prompt: async () => ({ text: "演示回答。", agent: "fake-agent", stopReason: "end_turn" }),
  }));
  const prompts: string[] = [];
  const ctx: RunContext = { app, run: await getRun(app, runId), signal: new AbortController().signal, output() {},
    event: (type, data) => { if (type === "prompt") prompts.push(JSON.stringify(data)); } };
  return { output: await __testHandlers.get("ask")!(ctx), prompts };
}

const studyTables = ["study_scopes", "study_directions", "study_trials", "study_findings", "study_pushes"];
const kept = ["cards", "learn_goals", "card_reviews", ...studyTables, "designs", "design_revisions", "replays", "replay_effects", "eval_cases"];
const moduleSchedules = ["learn", "learning-digest", "replay", "eval-collect"];

it("六个一起关走真实重启：入口都撤下，排队的运行取消并写原因，问答、直接编码和流程里不依赖它们的阶段照常；再开数据和定时原样、登记各一次", async () => {
  let app = await testApp();
  const home = app.home;
  app.config.flows.autoAdvance = 100;
  let server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  const on = registrations();
  await ensureDefaultSchedules(app);
  // Learning: a goal and a card. Schedules: each module's, changed by the owner.
  const goal = (await server.inject({ method: "POST", url: "/api/learn/goals", payload: { title: "项目 A 常用知识", spaceId: "personal" } })).json();
  const learning = await peerToolContext(app, { userId: "owner", caller: "test", session: "learning" }, null);
  expect((await callTool(learning, "create_card", { front: "测试问题", back: "测试答案", goal: goal.id })).isError).toBe(false);
  expect((await server.inject({ method: "PUT", url: "/api/schedules/learn", payload: { enabled: false, cron: "43 6 * * *", config: { batch: 7 } } })).statusCode).toBe(200);
  await run(app.db, "update schedules set cron='43 7 * * *',enabled=0 where id='learning-digest'");
  await run(app.db, "update schedules set enabled=1,cron='35 3 * * *',config='{\"max\":2}' where id='replay'");
  await run(app.db, "update schedules set cron='55 2 * * *' where id='eval-collect'");
  // Studies: a card waiting on the owner, and a trials stage whose trial's run is queued.
  const study = await plannedStudy(app);
  const tried = await upsertItem(app, undefined, { spaceId: "personal", kind: "watch", title: "示例试验" }, "user");
  await saveFlow(app, flow("trial-study", [{ id: "try", name: "试验", by: { object: "trials" } }, { id: "check", name: "核对", by: "owner" }]), "user");
  await startFlow(app, tried.id, "trial-study", { actor: "owner", userId: "owner" });
  const trialRun = (await createRun(app, { kind: "study-trial", spaceId: "personal", userId: "owner", title: "试验",
    input: { itemId: tried.id, flowStartedAt: (await itemFlow(app, tried.id))!.startedAt, stageId: "try", trialId: "st-none" } })).id;
  const { changeStage } = await import("../../../src/loops/flows/store.ts");
  await changeStage(app, tried.id, "try", "doing", { waitingOn: null, control: { runId: trialRun } }, { actor: "host" }, "按确认的方向逐个去试");
  // Designs: a delegation waiting on its design's card, someone else's design to assess, and a flow stage writing one.
  const ask = await workspace(app);
  const waiting = await delegation(app, ask, "调整金额");
  const own = await createDesign(app, { userId: "owner", spaceId: "project-a", title: "调整金额", origin: "own", workId: waiting.id });
  await submitRevision(app, own.id, { decisions: [{ kind: "change", title: "金额在订单行上算", reqs: [], fields: {
    behavior: { brief: "页面合计 → 订单行计算", table: { head: ["情况", "结果"], rows: [["部分发货", "按行计算"]] } },
    where: { brief: "app.ts" }, callers: { brief: "页面" }, migration: { brief: "不涉及" } } }] });
  vi.spyOn(runner, "runRole").mockResolvedValue(reply as Awaited<ReturnType<typeof runner.runRole>>);
  expect((await round(app, waiting)).verdict).toBe("awaiting-design");
  vi.restoreAllMocks();
  await run(app.db, "update runs set status='done', finished_at=? where id=?", now(), waiting.id);
  const card = (await listAsks(app, { status: "pending" })).find(a => a.handler === "design-confirm" && a.runId === waiting.id)!;
  expect(card).toBeTruthy();
  const external = await createDesign(app, { userId: "owner", spaceId: "project-a", title: "示例方案", origin: "external", author: "小王" });
  const written = await upsertItem(app, undefined, { spaceId: "personal", kind: "watch", title: "示例方案流程" }, "user");
  await saveFlow(app, flow("design-flow", [{ id: "write", name: "写方案", by: { object: "design" } }, { id: "check", name: "核对", by: "owner" }]), "user");
  await startFlow(app, written.id, "design-flow", { actor: "owner", userId: "owner" });
  const writeRun = (await getStage(app, written.id, "write")).control.runId!;
  expect(await getRun(app, writeRun)).toMatchObject({ status: "queued" });
  const madeDesign = String((await getRun(app, writeRun)).input.designId);
  expect(await getStage(app, written.id, "write")).toMatchObject({ state: "doing", by: `design:${madeDesign}` });
  // What the queue holds of each module.
  const queue = async (module: Id, kind: string, input: Record<string, unknown> = {}, notBefore?: string) =>
    [(await createRun(app, { kind: kind as "code", spaceId: "personal", userId: "owner", title: "模块关闭前排上的", input, notBefore })).id, module] as const;
  const cancelled = [
    await queue("learn", "tutor", { goalId: goal.id }), await queue("learn", "learn-feed", { goalId: goal.id }, later()),
    await queue("studies", "peer-trial"), await queue("studies", "code", { itemId: study.item.id, studyFindingId: "sf-example" }),
    [(await createRun(app, { kind: "design", spaceId: "project-a", userId: "owner", title: "评估方案：示例方案", input: { designId: external.id, mode: "assess", readSpaces: ["project-a"] } })).id, "designs"] as const,
    ...await seqMap(["replay", "replay-arm", "replay-judge", "eval", "eval-arm", "eval-judge", "eval-author"], kind => queue("improve", kind)),
  ];
  const watched = [trialRun, writeRun, ...cancelled.map(([id]) => id)];
  await run(app.db, `update runs set status='done',finished_at=? where status='queued' and id not in (${watched.map(() => "?").join(",")})`, now(), ...watched);
  const stored = async (): Promise<Record<string, unknown[]>> => ({
    ...Object.fromEntries(await seqMap(kept, async t => [t, await all(app.db, `select * from ${t} order by 1, 2`)])),
    schedules: await all(app.db, `select * from schedules where id in (${moduleSchedules.map(() => "?").join(",")}) order by id`, ...moduleSchedules),
  });
  const before = await stored();
  expect(before.schedules).toHaveLength(4);
  await new Promise<void>(r => setImmediate(r));
  await server.close(); app.db.close();
  writeHomeConfig(home, off(...SIX));

  // The worker is process-wide and starts only once: its real restart path runs in a child.
  const script = `
    import assert from "node:assert/strict";
    import { openHome } from "./test/helpers.ts";
    import { startWorker, stopWorker, waitForRun } from "./src/kernel/agent/run/runs.ts";
    import { getStage } from "./src/loops/flows/store.ts";
    import "./src/kernel/agent/jobs.ts";
    import { attachFlows } from "./src/loops/flows/engine.ts";
    const app = await openHome(${JSON.stringify(home)});
    try {
      // As the service's start-up does (src/main.ts): the flows follow their runs.
      attachFlows(app);
      await startWorker(app);
      for (const [id, module] of ${JSON.stringify(cancelled)}) {
        const r = await waitForRun(app, id);
        assert.equal(r.status, "cancelled", id);
        assert.equal(r.error, "模块 " + module + " 已关闭", id);
      }
      assert.notEqual((await waitForRun(app, ${JSON.stringify(trialRun)})).status, "cancelled");
      assert.deepEqual([(await getStage(app, ${JSON.stringify(tried.id)}, "try")).state, (await getStage(app, ${JSON.stringify(tried.id)}, "try")).note], ["blocked", "无法开始：研究功能不可用"]);
      // The run made earlier for a design cannot run (flows/objects.ts stageOfRun).
      const write = await waitForRun(app, ${JSON.stringify(writeRun)});
      assert.deepEqual([write.status, write.error], ["failed", "方案功能不可用"]);
    } finally { stopWorker(); app.db.close(); }
  `;
  const worker = spawnSync(process.execPath, ["--input-type=module", "-e", script], { windowsHide: true, encoding: "utf8", timeout: 180000 });
  expect(worker.status, worker.error?.message ?? worker.stderr + worker.stdout).toBe(0);

  app = await testApp(home);
  server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  let after: Awaited<ReturnType<typeof stored>>;
  try {
    expect(registrations()).toEqual(without(on, SIX));
    expect((await server.inject("/api/me")).json().modulesOff).toEqual(expect.arrayContaining(SIX));
    // Old cards lapse at start-up and cannot be answered.
    expect((await sweepStaleAsks(app)).module).toBe(2);
    for (const id of [study.ask, card.id]) {
      expect(await getAsk(app, id)).toMatchObject({ status: "cancelled", lapsedAs: "模块已关闭" });
      expect((await server.inject({ method: "POST", url: `/api/asks/${id}/answer`, payload: { choice: 0 } })).statusCode).toBe(409);
    }
    // Tools, roles, routes, schedules and device commands are gone.
    const ctx = agentCtx(app, ask.id);
    for (const name of on.tools.filter(([, m]) => (SIX as string[]).includes(m)).map(([name]) => name)) {
      expect((await callTool(ctx, name, {})).isError, name).toBe(true);
    }
    for (const [role, module] of [["tutor", "learn"], ["tech-designer", "designs"], ["replay-judge", "improve"], ["eval-judge", "improve"], ["eval-author", "improve"]]) {
      expect(() => loadRole(role, app)).toThrow(`模块 ${module} 已关闭`);
    }
    for (const m of Object.values(manifests)) for (const key of Object.keys(m.routes?.rules ?? {})) {
      const [method, path] = key.split(" ") as ["GET" | "POST" | "PUT" | "PATCH" | "DELETE", string];
      expect(server.hasRoute({ method, url: path }), key).toBe(false);
      expect((await server.inject({ method, url: path.replace(/:\w+/g, "x0000000"), payload: method === "GET" ? undefined : {} })).statusCode, key).toBe(404);
    }
    const listed = (await server.inject("/api/schedules")).json().schedules.map((s: { id: string }) => s.id);
    for (const id of moduleSchedules) {
      expect(listed).not.toContain(id);
      expect(await triggerSchedule(app, id)).toBe(false);
      expect((await server.inject({ method: "PUT", url: `/api/schedules/${id}`, payload: { enabled: true, cron: "0 1 * * *" } })).statusCode).toBe(404);
    }
    const commands = (await server.inject("/api/peer/commands")).json();
    for (const name of ["insights", "replays", "replay-run"]) expect(commands[name]).toBeUndefined();
    await ensureDefaultSchedules(app);
    expect(await stored()).toEqual(before);

    // An ordinary question goes in and is answered, its calls not recorded for the evaluation set.
    const asked = await receive(app, { userId: "owner", channel: "web", chatId: "five-off", text: "项目 A 的排期？" });
    expect(await getRun(app, asked.runId!)).toMatchObject({ kind: "ask", status: "queued" });
    expect(await isTaped(app, asked.runId)).toBe(false);
    const answered = await answer(app, asked.runId!);
    expect(answered.output).toMatchObject({ answer: "演示回答。" });
    expect(answered.prompts).toHaveLength(1);
    vi.restoreAllMocks();
    // Coding straight away: no design, no change description, the coder's own tools.
    const seen = turns();
    const fresh = await delegation(app, ask, "调整功能");
    expect((await round(app, fresh)).verdict).toBe("no-changes");
    expect(seen.map(t => t.role)).toEqual(["coder"]);
    expect(seen[0].tools.has("submit_design")).toBe(false);
    expect(seen[0].task).not.toContain("## 方案");
    expect(await designForWork(app, fresh.id)).toBeNull();
    // The delegation that waited on its design goes on without it.
    const said = await callTool(ctx, "continue_code_run", { run_id: waiting.id, task: "不等方案了，直接改" });
    expect(said.isError, said.text).toBe(false);
    expect(await getRun(app, waiting.id)).toMatchObject({ status: "queued" });
    expect((await round(app, await getRun(app, waiting.id))).verdict).toBe("no-changes");
    expect(seen.map(t => t.role)).toEqual(["coder", "coder"]);
    expect(seen[1].task).toContain("不等方案了，直接改");
    await run(app.db, "update runs set status='done', finished_at=? where id in (?, ?)", now(), waiting.id, fresh.id);
    // The stage that started writing a design before the restart follows the design it made: nothing more is run for it.
    await advance(app, written.id);
    expect(await all(app.db, "select id from runs where kind in ('design','flow-stage') and status='queued' and json_extract(input,'$.itemId')=?", written.id)).toEqual([]);
    // Its run over and no module to give it the design, it waits for the owner, as a stage that cannot start does.
    expect(await getStage(app, written.id, "write")).toMatchObject({ state: "blocked", waitingOn: "owner", note: "方案功能不可用", by: `design:${madeDesign}` });
    // Flows: the stages that need neither module go on; a trials or design stage stops as unavailable.
    await saveFlow(app, flow("owner-then-design", [{ id: "check", name: "核对", by: "owner" }, { id: "write", name: "写方案", by: { object: "design" } }]), "user");
    await saveFlow(app, flow("owner-then-trials", [{ id: "check", name: "核对", by: "owner" }, { id: "try", name: "试验", by: { object: "trials" } }]), "user");
    await saveFlow(app, flow("plain", [{ id: "work", name: "处理", by: { run: {} } }]), "user");
    for (const [id, stage, note] of [["owner-then-design", "write", /方案功能不可用/], ["owner-then-trials", "try", /研究功能不可用/]] as const) {
      const item = await upsertItem(app, undefined, { spaceId: "personal", kind: "watch", title: `关着时开始的 ${id}` }, "user");
      await startFlow(app, item.id, id, { actor: "owner", userId: "owner" });
      expect((await getStage(app, item.id, "check")).state).not.toBe("blocked");
      await ownerAction(app, item.id, "check", "done", "已核对", "owner");
      expect((await getStage(app, item.id, "check")).state).toBe("done");
      expect(await getStage(app, item.id, stage)).toMatchObject({ state: "blocked", note: expect.stringMatching(note) });
    }
    const plain = await upsertItem(app, undefined, { spaceId: "personal", kind: "watch", title: "关着时开始的普通流程" }, "user");
    await startFlow(app, plain.id, "plain", { actor: "owner", userId: "owner" });
    expect((await getStage(app, plain.id, "work")).state).toBe("doing");
    expect(await getRun(app, (await getStage(app, plain.id, "work")).control.runId!)).toMatchObject({ kind: "flow-stage", status: "queued" });
    // What the owner's design kept: its versions; only its tie to the delegation that stopped waiting is gone.
    after = await stored();
    expect(after.design_revisions).toEqual(before.design_revisions);
    expect(await one(app.db, "select work_id from designs where id=?", own.id)).toEqual({ work_id: null });
    expect({ ...after, designs: [], design_revisions: [] }).toEqual({ ...before, designs: [], design_revisions: [] });
  } finally { await server.close(); app.db.close(); }

  // Back on, the same data directory: data and the owner's schedule settings as they were, each registration once.
  writeHomeConfig(home, {});
  app = await testApp(home);
  server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  try {
    expect(registrations()).toEqual(on);
    await ensureDefaultSchedules(app);
    expect(await stored()).toEqual(after);
    for (const id of moduleSchedules) expect((await server.inject("/api/schedules")).json().schedules.filter((s: { id: string }) => s.id === id)).toHaveLength(1);
    for (const url of ["/api/cards", "/api/learn/goals", "/api/insights", `/api/items/${study.item.id}/study`, "/api/designs", `/api/designs/${own.id}`, "/api/evals/status", "/api/replays"]) {
      expect((await server.inject(url)).statusCode, url).toBe(200);
    }
    expect(JSON.stringify((await server.inject(`/api/items/${study.item.id}/study`)).json())).toContain("核对退出码");
    expect((await server.inject("/api/peer/commands")).json()).toMatchObject({ insights: expect.any(String), replays: expect.any(String) });
    for (const role of ["tutor", "tech-designer", "replay-judge", "eval-judge"]) expect(loadRole(role, app).name).toBe(role);
    // A lapsed card stays lapsed and a cancelled run cancelled: the owner starts them again.
    expect((await getAsk(app, study.ask)).status).toBe("cancelled");
    expect((await getAsk(app, card.id)).status).toBe("cancelled");
    for (const [id, module] of cancelled) expect(await getRun(app, id)).toMatchObject({ status: "cancelled", error: `模块 ${module} 已关闭` });
    expect(await triggerSchedule(app, "learn")).toBe(true);
    // The design stage stays with the owner until they pick it up: redone, it writes the design it made again.
    await advance(app, written.id);
    expect(await getStage(app, written.id, "write")).toMatchObject({ state: "blocked", note: "方案功能不可用" });
    await ownerAction(app, written.id, "write", "reopen", "方案功能开了，接着写", "owner");
    const rewrite = await getStage(app, written.id, "write");
    expect(rewrite.state).toBe("doing");
    expect(await getRun(app, rewrite.control.runId!)).toMatchObject({ kind: "flow-stage", status: "queued", input: { designId: madeDesign } });
    expect(await all(app.db, "select id from designs where item_id=?", written.id)).toEqual([{ id: madeDesign }]);
  } finally { await server.close(); app.db.close(); }
  const { receipts } = await generatePrompt("session-first");
  expect(receiptBytes(receipts).equals(fixture("session-first"))).toBe(true);
}, 360000);

it.each([[["studies", "designs"]], [["studies"]], [["designs"]]] as Id[][][])("流程里 %j 关着：依赖它的阶段停在功能不可用，另一个和不依赖它们的阶段照常", async gone => {
  const app = await testApp(await testHome(off(...gone)));
  try {
    app.config.flows.autoAdvance = 100;
    await saveFlow(app, flow("owner-then-trials", [{ id: "check", name: "核对", by: "owner" }, { id: "try", name: "试验", by: { object: "trials" } }]), "user");
    await saveFlow(app, flow("owner-then-design", [{ id: "check", name: "核对", by: "owner" }, { id: "write", name: "写方案", by: { object: "design" } }, { id: "end", name: "收尾", by: "owner" }]), "user");
    await saveFlow(app, flow("plain", [{ id: "work", name: "处理", by: { run: {} } }]), "user");
    const started = async (id: string) => {
      const item = await upsertItem(app, undefined, { spaceId: "personal", kind: "watch", title: `示例 ${id}` }, "user");
      await startFlow(app, item.id, id, { actor: "owner", userId: "owner" });
      if (id !== "plain") await ownerAction(app, item.id, "check", "done", "已核对", "owner");
      return item.id;
    };
    const tried = await started("owner-then-trials");
    if (gone.includes("studies")) expect(await getStage(app, tried, "try")).toMatchObject({ state: "blocked", note: "无法开始：研究功能不可用" });
    else expect(await getStage(app, tried, "try")).toMatchObject({ state: "done" });
    const written = await started("owner-then-design");
    if (gone.includes("designs")) expect(await getStage(app, written, "write")).toMatchObject({ state: "blocked", note: expect.stringContaining("方案功能不可用") });
    else {
      expect((await getStage(app, written, "write")).state).toBe("doing");
      expect(await all(app.db, "select id from designs where item_id=?", written)).toHaveLength(1);
    }
    const plain = await started("plain");
    expect((await getStage(app, plain, "work")).state).toBe("doing");
    expect(await getRun(app, (await getStage(app, plain, "work")).control.runId!)).toMatchObject({ kind: "flow-stage", status: "queued" });
  } finally { app.db.close(); }
}, 120000);

it("评测关而研究开：研究的试验照常跑完、交结果，不录工具录像", async () => {
  const app = await testApp(await testHome(off("improve")));
  const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  try {
    app.config.flows.autoAdvance = 100;
    const item = await upsertItem(app, undefined, { spaceId: "personal", kind: "watch", title: "示例研究" }, "user");
    await saveFlow(app, flow("trial-run", [
      { id: "plan", name: "定方向", by: { run: {} }, tools: ["propose_directions"] },
      { id: "try", name: "试验", by: { object: "trials" } },
      { id: "check", name: "核对", by: "owner" },
    ]), "user");
    await startFlow(app, item.id, "trial-run", { actor: "owner", userId: "owner" });
    const stage = (id: string) => getStage(app, item.id, id);
    await proposeDirections(app, { item: item.id, directions: [{ goal: "核对退出码", approach: "运行示例", acceptance: "逐项通过", trials: [{ object: "示例命令", check: "检查退出码" }] }] },
      { actor: "assistant", userId: "owner", runId: (await stage("plan")).control.runId });
    await answerAsk(app, (await stage("plan")).askId!, { choice: 0, text: "仅用测试样本", by: "owner" });
    const trialRun = (await stage("try")).control.runId!;
    expect(await getRun(app, trialRun)).toMatchObject({ kind: "study-trial", status: "queued" });
    const tools: Set<string>[] = [];
    vi.spyOn(runner, "runRole").mockImplementation(async (app, input) => {
      const prepared = await prepareRun(app, { ...input, actor: { role: input.role! } });
      tools.push(prepared.tools);
      const ctx: ToolContext = { app, runId: input.runId!, spaceId: "personal", spaces: ["personal"], writable: ["personal"], tools: prepared.tools, actor: "agent", userId: "owner", role: "assistant" };
      const said = await callTool(ctx, "trial_report", { trial: (await stage("try")).control.trialId, result: "passed", summary: "按步骤执行，关键输出可复现" });
      if (said.isError) throw new Error(said.text);
      return reply as Awaited<ReturnType<typeof runner.runRole>>;
    });
    await run(app.db, "update runs set status='running',started_at=? where id=?", now(), trialRun);
    await __testHandlers.get("study-trial")!({ app, run: await getRun(app, trialRun), signal: new AbortController().signal, event() {}, output() {} });
    expect(tools).toHaveLength(1);
    expect(tools[0].has("trial_report")).toBe(true);
    expect(tools[0].has("collect_eval_case")).toBe(false);
    expect((await trials(app, item.id))[0]).toMatchObject({ state: "reported", result: "passed" });
    expect(await isTaped(app, trialRun)).toBe(false);
    await run(app.db, "update runs set status='done',finished_at=? where id=?", now(), trialRun);
    await advance(app, item.id);
    expect((await stage("try")).state).toBe("done");
    expect((await stage("check")).state).not.toBe("blocked");
  } finally { await server.close(); app.db.close(); }
}, 120000);

it("方案关而编码开：交办直接编码，continue_code_run 照常排下一轮，提示里没有方案", async () => {
  const app = await testApp(await testHome(off("designs")));
  const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  try {
    const ask = await workspace(app);
    const seen = turns();
    const first = await delegation(app, ask, "调整功能");
    expect((await round(app, first)).verdict).toBe("no-changes");
    await run(app.db, "update runs set status='done', finished_at=? where id=?", now(), first.id);
    const said = await callTool(agentCtx(app, ask.id), "continue_code_run", { run_id: first.id, task: "再补一个示例" });
    expect(said.isError, said.text).toBe(false);
    const next = await one<{ id: string }>(app.db, "select id from runs where kind='code' and status='queued' and id<>?", first.id);
    expect(next).toBeTruthy();
    expect((await round(app, await getRun(app, next!.id))).verdict).toBe("no-changes");
    expect(seen.map(t => t.role)).toEqual(["coder", "coder"]);
    expect(seen[1].task).toContain("再补一个示例");
    for (const t of seen) expect(t.tools.has("submit_design") || t.tools.has("settle_design")).toBe(false);
    expect(await all(app.db, "select id from designs")).toEqual([]);
  } finally { await server.close(); app.db.close(); }
}, 120000);

it("洞察开、学习研究评测关：数据页、多设备命令、简报和“学到了什么”照常", async () => {
  const app = await testApp(await testHome(off("learn", "studies", "improve")));
  const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  try {
    expect((await server.inject("/api/insights")).statusCode).toBe(200);
    expect((await server.inject({ method: "POST", url: "/api/peer/exec", payload: { command: "insights", args: {} } })).statusCode).toBe(200);
    expect(extensions("studySummary")).toEqual([]);
    expect(extensions("briefSections")).toEqual([]);
    const tasks: string[] = [];
    vi.spyOn(runner, "runRole").mockImplementation(async (app, input) => {
      await prepareRun(app, { ...input, actor: { role: input.role! } });
      tasks.push(input.task);
      return reply as Awaited<ReturnType<typeof runner.runRole>>;
    });
    const brief = await createRun(app, { kind: "brief", title: "简报", userId: "owner" });
    await __testHandlers.get("brief")!({ app, run: brief, signal: new AbortController().signal, event() {}, output() {} });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toContain("时间范围：");
    expect(tasks[0]).not.toMatch(/张卡片到期待复习|上一轮的探索/);
    await ensureDefaultSchedules(app);
    await writePage(app, "personal", "example", { meta: { title: "项目 A" }, body: "示例内容" }, { actor: "agent" });
    expect(await triggerSchedule(app, "learning-digest")).toBe(true);
    await expect.poll(async () => (await all(app.db, "select id from notifications where title like 'omem 学到了什么%'")).length).toBe(1);
  } finally { await server.close(); app.db.close(); }
}, 120000);
