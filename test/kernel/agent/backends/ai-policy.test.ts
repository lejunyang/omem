import { seqMap } from "../../../../src/core/seq.ts";
import { expect, it } from "vitest";
import { testApp } from "../../../helpers.ts";
import { runKinds } from "../../../../src/kernel/agent/run/run-kinds.ts";
import { classIds, internalKinds, runClass, runClasses } from "../../../../src/kernel/agent/run/run-classes.ts";
import { categoryCatalog, taskOrigin, resolveCategory } from "../../../../src/kernel/agent/ai/categories.ts";
import { moveOldSettings, saveConfig, loadConfig } from "../../../../src/core/config.ts";
import { policySchema } from "../../../../src/kernel/agent/ai/ai-policy-schema.ts";
import { quickRoleAI } from "../../../../src/kernel/agent/backends/quick-role-ai.ts";
import { chooseAI } from "../../../../src/kernel/agent/backends/choose-ai.ts";
import { declarePluginBackends } from "../../../../src/kernel/agent/backends/catalog.ts";
import { groupPick, inHours, matchesSelector, policyReason, policyScope } from "../../../../src/kernel/agent/prompt/ai-policy.ts";
import { validateExecution } from "../../../../src/kernel/agent/execution.ts";
import { failoverProfiles } from "../../../../src/kernel/agent/run/runner.ts";
import type { AgentProfile } from "../../../../src/core/config.ts";

const profile = (id: string, model: string): AgentProfile => ({ id, model, transport: "acp", command: process.execPath, args: [], env: {}, idleTimeoutMs: 1000 });

it("每一种运行恰有一个归属，内部对比不受档案规则影响", () => {
  const classified = classIds.flatMap(id => runClasses[id].kinds as string[]);
  for (const kind of runKinds) expect([...classified, ...internalKinds].filter(k => k === kind), kind).toHaveLength(1);
  expect(runClass("agent", "supervisor")).toBe("supervise");
  expect(runClass("replay", "ingest", "routine")).toBeUndefined();
});
it("同为交办，按入口分开，改名和移动只影响选型，档案及规则可以另选", () => {
  const policy = policySchema.parse({ categories: { agents: { name: "对话交办" }, "custom-report": { name: "报告" } },
    assign: { "agent:schedule": "custom-report", code: "custom-report", "ask:watch": "alerts" } });
  const decide = (input: Record<string, unknown>) => resolveCategory(policy, "agent", "assistant", undefined, taskOrigin("agent", input));
  expect(decide({ task: "每周定时写周报" })).toMatchObject({ classId: "agents", className: "对话交办", route: "agent" });
  expect(decide({ fromPeer: "device" })?.classId).toBe("peer");
  expect(decide({ lineWrapUp: true })?.classId).toBe("background");
  expect(decide({ routine: true, rule: { event: "message" } })?.classId).toBe("alerts");
  expect(decide({ rule: { event: "schedule" } })).toMatchObject({ classId: "custom-report", purpose: "scheduled" });
  expect(resolveCategory(policy, "agent", undefined, "writing", taskOrigin("agent", { rule: { event: "schedule" } }))?.classId).toBe("writing");
  expect(resolveCategory(policy, "agent", undefined, "writing", taskOrigin("agent", { rule: { event: "doc", category: "custom-report" } }))?.classId).toBe("custom-report");
  expect(resolveCategory(policy, "code")).toMatchObject({ classId: "custom-report", purpose: "coding" });
  expect(resolveCategory(policy, "ask", "assistant", undefined, { route: "ask:watch" })).toMatchObject({ classId: "alerts", purpose: "watch" });
  expect(resolveCategory(policy, "unknown")?.classId).toBe("other");
  expect(resolveCategory(policy, "eval", "assistant", "custom-report")).toBeUndefined();
  const catalog = categoryCatalog(policy);
  expect(catalog["custom-report"].kinds.sort()).toEqual(["agent:schedule", "code"]);
  expect(catalog.scheduled.kinds).not.toContain("agent:schedule");
  expect(() => resolveCategory(policy, "agent", undefined, "custom-missing")).toThrow("找不到任务类别");
  for (const bad of [{ categories: { "custom-a": { name: "对话" } } }, { categories: { bad: { name: "无编号" } } },
    { assign: { agent: "custom-missing" } }, { classes: { "custom-missing": {} } }, { assign: { nonsense: "agents" } },
    { classes: { agents: { memberOwn: true, lend: true } } }]) expect(policySchema.safeParse(bad).success).toBe(false);
});

it("只在读旧配置时拆出原交办限制，之后各自保存或清空", async () => {
  const raw = { agents: { policy: { classes: { agents: { use: ["ai:first"], deny: ["ai:second"], strict: true } } } } };
  moveOldSettings(raw);
  const split = policySchema.parse(raw.agents.policy);
  for (const id of ["background", "alerts", "scheduled", "peer", "other"] as const) expect(split.classes[id]).toEqual(split.classes.agents);
  delete split.classes.scheduled;
  split.classes.agents!.use = [];
  moveOldSettings({ agents: { policy: split } });
  expect(split.classes.scheduled).toBeUndefined();
  expect(split.classes.alerts?.use).toEqual(["ai:first"]);
  const app = await testApp();
  try {
    app.config.agents.policy = policySchema.parse({ classes: { agents: { deny: ["ai:first"] } } });
    await saveConfig(app.config, app.home);
    const reloaded = loadConfig(app.home).agents.policy;
    expect(reloaded.assign).toEqual({});
    expect(reloaded.classes.scheduled).toBeUndefined();
  } finally { app.db.close(); }
});

it("跨午夜的时段和各选择器按后端、模型族、具体配置或密钥匹配", () => {
  expect(["19:59", "20:00", "08:59", "09:00"].map(t => inHours("20:00-09:00", t))).toEqual([false, true, true, false]);
  for (const id of ["claude", "claude-cli", "claude@demo"]) expect(matchesSelector("backend:claude", profile(id, "other"))).toBe(true);
  const p = { ...profile("remote", "gemini-neon"), peer: { id: "device", agent: "claude" }, keyRef: "demo" };
  for (const s of ["backend:claude", "model:gemini", "ai:remote · gemini-neon", "key:demo"]) expect(matchesSelector(s, p)).toBe(true);
  expect(matchesSelector("model:claude", p)).toBe(false);
  // 只排除本人在这台机器上的登录：key 生成的和别的设备上的不算。
  const loginOut = (extra: Partial<AgentProfile>) => matchesSelector("login:claude", { ...profile("claude", "other"), ...extra });
  expect([loginOut({}), loginOut({ id: "claude-cli" }), loginOut({ keyRef: "demo" }), loginOut({ peer: { id: "device", agent: "claude" } })]).toEqual([true, true, false, false]);
});
it("起步、故障接手和交办保存共用同一条排除规则，strict 限定组", async () => {
  const app = await testApp();
  const blocked = profile("large", "gemini-neon"), allowed = profile("small", "gpt-sol"), outside = profile("other", "gpt-astra");
  app.config.agents.profiles.push(blocked, allowed, outside);
  app.config.agents.groups.find(g => g.id === "cheap")!.items = [{ profile: "large" }, { profile: "small" }];
  app.config.agents.policy = policySchema.parse({ classes: { routine: { use: ["cheap"], deny: ["model:gemini"], order: "fixed", strict: true } } });
  app.config.agents.fallback = [{ profile: "other" }];
  const scope = policyScope(app, "ingest");
  expect((await groupPick(app, "cheap", "owner", scope))?.profile).toBe("small");
  const result = await chooseAI(app, { userId: "owner", scope, scene: "tasks", who: "ingest", task: "整理", current: blocked });
  expect(result?.pick?.profile).toBe("small");
  expect((await failoverProfiles(app, { role: "ingest" }, blocked, undefined, "owner")).map(p => p.id)).toEqual(["small"]);
  expect(await policyReason(scope, outside)).toContain("只用 cheap");
  await expect(() => validateExecution(app, { profile: "large", source: "user", reason: "规则指定" }, "owner", false, scope)).rejects.toThrow("日常整理 不用 model:gemini");
  app.db.close();
});

it("角色自己绑的后端没额度，这类任务的规则用别的：不算被挡住", async () => {
  const { startingAccount } = await import("../../../../src/kernel/agent/run/profiles.ts");
  const { markOutOfQuota } = await import("../../../../src/kernel/agent/backends/capacity.ts");
  const app = await testApp();
  const own = profile("own", "gpt-sol"), first = profile("first", "gpt-astra"), second = profile("second", "flash"), spare = profile("spare", "flash");
  app.config.agents.profiles.push(own, first, second, spare);
  app.config.agents.roles["wiki-writer"] = own.id;
  app.config.agents.fallback = [{ profile: spare.id }];
  const spend = (p: AgentProfile) => markOutOfQuota(app, p, "usage limit reached", new Date(), new Date(Date.now() + 3600_000));
  const writer = () => startingAccount(app, "wiki-writer", "owner");
  expect(await writer()).toEqual({ payer: "owner", pages: 2 });
  await spend(own);
  // 没有规则时只看角色自己的，不算备用的。
  expect(await writer()).toEqual({ problem: expect.stringContaining("额度用完") });
  app.config.agents.policy = policySchema.parse({ classes: { writing: { use: ["ai:first", "ai:second"], order: "fixed", strict: true } } });
  expect(await writer()).toEqual({ payer: "owner", pages: 2 });
  await spend(first);
  expect(await writer()).toEqual({ payer: "owner", pages: 2 });
  await spend(second);
  expect(await writer()).toHaveProperty("problem");
  app.db.close();
});

it("档案直接列出的 AI 按写的先后用，不再问决策模型；列了组的仍按类别的规则", async () => {
  const app = await testApp();
  app.config.agents.profiles.push(profile("first", "flash"), profile("second", "flash-economy"));
  const spec = { ai: { use: ["ai:first · flash · high", "ai:second · flash-economy · high"], strict: true } };
  expect(policyScope(app, "guest", undefined, spec)).toMatchObject({ order: "fixed", strict: true, members: [{ profile: "first" }, { profile: "second" }] });
  expect(policyScope(app, "guest", undefined, { ai: { use: ["cheap", "ai:first"], strict: true } })?.order).toBe("choose");
  expect(policyScope(app, "guest", undefined, {})?.order).toBe("choose");
  app.db.close();
});

it("规则只限制明确选定的后端、模型和强度，原生模型名称忽略大小写", async () => {
  const app = await testApp();
  try {
    const native = { ...profile("native", "gpt-6.1-sol"), effort: "high" };
    app.config.agents.profiles.push(native);
    app.config.agents.groups.push({ id: "native-group", name: "示例", items: [{ profile: native.id }] });
    const scopeFor = (use: string[], deny: string[] = []) => {
      app.config.agents.policy = policySchema.parse({ classes: { agents: { use, deny, strict: true } } });
      return policyScope(app, "agent");
    };
    const actual = { ...native, model: "GPT-6.1-Sol" };
    const otherModel = { ...native, model: "GPT-6.2-Sol" };
    const otherEffort = { ...actual, effort: "medium" };
    for (const use of [["ai:native"], ["native-group"]]) {
      const scope = scopeFor(use);
      expect(await policyReason(scope, actual)).toBeUndefined();
      expect(await policyReason(scope, otherModel)).toBeUndefined();
      expect(await policyReason(scope, otherEffort)).toBeUndefined();
      expect(await policyReason(scope, { ...actual, id: "different" })).toContain("只用");
    }
    const modelOnly = scopeFor(["ai:native · gpt-6.1-sol"]);
    expect(await policyReason(modelOnly, actual)).toBeUndefined();
    expect(await policyReason(modelOnly, otherEffort)).toBeUndefined();
    expect(await policyReason(modelOnly, otherModel)).toContain("只用");
    // The rules never conflate distinct model IDs merely because they look alike.
    expect(await policyReason(modelOnly, { ...actual, model: "GPT-6.1-Sol-Preview" })).toContain("只用");
    expect(await policyReason(modelOnly, { ...actual, model: "GPT-6.1_Sol" })).toContain("只用");
    const exact = scopeFor(["ai:native · gpt-6.1-sol · high"]);
    expect(await policyReason(exact, actual)).toBeUndefined();
    expect(await policyReason(exact, otherEffort)).toContain("只用");
    expect(await policyReason(scopeFor(["ai:native"], ["ai:native · gpt-6.1-sol"]), actual)).toContain("不用");
    expect(await policyReason(scopeFor(["ai:native"], ["backend:native"]), actual)).toContain("不用");
    // A key-backed endpoint or a delegated remote ID may be opaque: exact values only.
    expect(await policyReason(exact, { ...actual, keyRef: "fixture" })).toContain("只用");
    expect(await policyReason(exact, { ...actual, peer: { id: "fixture", agent: "native" } })).toContain("只用");
  } finally { app.db.close(); }
});

it("成员计费方案的模型 ID 不因大小写折叠", () => {
  const plugin = "policy-fixture";
  declarePluginBackends(plugin, "示例", [{ id: "code", name: "编码", command: process.execPath, memberModelSource: "plans" }]);
  try {
    const p = profile(plugin + ":code", "TeamPlan/Model");
    expect(matchesSelector("ai:" + p.id + " · TeamPlan/Model", p)).toBe(true);
    expect(matchesSelector("ai:" + p.id + " · teamplan/model", p)).toBe(false);
    expect(matchesSelector("ai:" + p.id, p)).toBe(true);
  } finally { declarePluginBackends(plugin, "示例", []); }
});

it("严格等待重排同一运行，到原定期限失败并通知本人", async () => {
  const app = await testApp();
  const { createRun, getRun, setRunOutput, ResumeRunAt } = await import("../../../../src/kernel/agent/run/runs.ts");
  const { waitForPolicy } = await import("../../../../src/kernel/agent/prompt/ai-policy.ts");
  const { one } = await import("../../../../src/core/db.ts");
  const run = await createRun(app, { userId: "owner", kind: "ingest", title: "严格范围" });
  app.config.agents.policy = policySchema.parse({ classes: { routine: { use: ["cheap"], strict: true } } });
  const scope = policyScope(app, "ingest")!;
  await expect(waitForPolicy(app, scope, run.id)).rejects.toBeInstanceOf(ResumeRunAt);
  const deadline = (await getRun(app, run.id)).output.aiPolicyWaitUntil;
  await expect(waitForPolicy(app, scope, run.id)).rejects.toBeInstanceOf(ResumeRunAt);
  expect((await getRun(app, run.id)).output.aiPolicyWaitUntil).toEqual(deadline);
  await setRunOutput(app, run.id, { aiPolicyWaitUntil: Date.now() - 1 });
  await expect(waitForPolicy(app, scope, run.id)).rejects.toThrow("等待 AI 超时");
  expect(await one(app.db, "select 1 from notifications where user_id='owner' and title like '等不到 AI：%'")).toBeTruthy();
  app.db.close();
});

it("近七天的选择计入类别，包括升级前只有运行类型的记录", async () => {
  const app = await testApp();
  const { createRun, addRunEvent } = await import("../../../../src/kernel/agent/run/runs.ts");
  const { policyUsage } = await import("../../../../src/kernel/agent/prompt/ai-policy.ts");
  const { run: sql } = await import("../../../../src/core/db.ts");
  const ids = await seqMap(["ingest", "archive", "ask"], async kind => (await createRun(app, { userId: "owner", kind: kind as "ingest" | "archive" | "ask", title: kind })).id);
  for (const id of ids) await addRunEvent(app, id, "status", { choice: { current: "first · gemini-neon", picked: "second · gpt-sol · low" } });
  await sql(app.db, "update run_events set at='2000-01-01' where run_id=?", ids[2]);
  expect(await policyUsage(app)).toEqual([{ class: "routine", profile: "second", model: "gpt-sol", effort: "low", count: 2 }]);
  const past = await createRun(app, { userId: "owner", kind: "agent", title: "旧交办", input: { rule: { id: "report" } } });
  for (const choice of [{ class: "agents" }, { class: "supervise" }, { class: "custom-summary", className: "汇总" },
    { class: "custom-moved", className: "研究", route: "agent:schedule" }]) {
    await addRunEvent(app, past.id, "status", { choice: { ...choice, picked: "second" } });
  }
  for (const kind of ["peer-work", "rule-fire"] as const) {
    const old = await createRun(app, { kind, title: "旧交办", userId: "owner" });
    await addRunEvent(app, old.id, "status", { choice: { class: "agents", picked: "second" } });
  }
  const preview = await policyUsage(app, new Map([["report", "schedule"]]));
  expect(preview.map(p => p.route)).toEqual(expect.arrayContaining(["peer-work", "rule-fire"]));
  expect(preview.filter(p => p.route === "agent:schedule").map(p => p.class).sort()).toEqual(["agents", "custom-moved"]);
  expect(preview.filter(p => !p.route).map(p => p.class).sort()).toEqual(["custom-summary", "supervise"]);
  app.db.close();
});

it("后端按 Agent 程序认，没指定模型时只用已知的默认模型族", () => {
  for (const model of ["gemini-neon", undefined]) {
    for (const extra of [{ source: "antigravity" }, { stateLayout: "antigravity" }, { command: "demo/bin/agy.cmd" }]) {
      const custom = { id: "my-google-acp", model, ...extra };
      for (const sel of ["model:gemini", "backend:antigravity", "backend:gemini"]) expect(matchesSelector(sel, custom)).toBe(true);
    }
  }
  expect(matchesSelector("backend:claude", { id: "remote", peer: { id: "other", agent: "claude-cli" }, source: "codex" })).toBe(true);
  expect(matchesSelector("backend:claude", { id: "claude@demo", source: "key:demo" })).toBe(true);
  expect(matchesSelector("model:gpt", { id: "codex@demo", source: "key:demo" })).toBe(true);
  expect(matchesSelector("model:gemini", { id: "unknown-gemini-wrapper" })).toBe(false);
  expect(matchesSelector("model:gemini", { id: "antigravity-acp", model: "custom-model" })).toBe(false);
});
it("帮你回复优先用角色绑定的组，受类别限制，组里都不能用时退回角色默认", async () => {
  const app = await testApp();
  try {
    const a = app.config.agents;
    a.profiles.push(profile("base", "regular"), profile("first", "mini"), profile("second", "mini"));
    a.roles["first-look"] = "base";
    a.roleGroups["first-look"] = "quick";
    // A different group's display name must not shadow the configured ID.
    a.groups.push({ id: "other", name: "quick", items: [{ profile: "base" }] });
    a.groups.push({ id: "quick", name: "快看", items: [{ profile: "first" }, { profile: "second", model: "fast", effort: "high" }] });
    a.policy = policySchema.parse({ classes: { watch: { deny: ["ai:first"] } } });
    expect(await quickRoleAI(app, "first-look", "owner")).toMatchObject({ profileId: "second", model: "fast", effort: "high" });
    expect(await groupPick(app, "快看", "owner", policyScope(app, "first-look"))).toMatchObject({ profile: "second" });
    a.disabled.second = {};
    expect(await quickRoleAI(app, "first-look", "owner")).toMatchObject({ profileId: "base" });
  } finally { app.db.close(); }
});

it("前台回应选省组时使用前台运行所属的类别", async () => {
  const app = await testApp();
  try {
    const a = app.config.agents;
    a.profiles.push(profile("first", "mini"), profile("second", "mini"));
    a.groups.find(g => g.id === "cheap")!.items = [{ profile: "first" }, { profile: "second" }];
    a.policy = policySchema.parse({ assign: { front: "background" }, classes: { background: { deny: ["ai:first"] } } });
    expect(await quickRoleAI(app, "front-desk", "owner")).toMatchObject({ profileId: "second" });
  } finally { app.db.close(); }
});

it("角色用一个 AI 组：额度明确充足才用标了 quota 的项，同档的几个挑空位多的，其余排在换后端的前面", async () => {
  const app = await testApp();
  const strong = { ...profile("strongcli", "big"), source: "claude" }, a = profile("alpha", "sol"), b = profile("beta", "sol"), c = profile("gamma", "astra");
  app.config.agents.profiles.push(strong, a, b, c);
  app.config.agents.groups.push({ id: "lead", name: "评审主力", spread: true, items: [{ profile: "strongcli", model: "big", quota: "ok" }, { profile: "alpha" }, { profile: "beta" }] });
  app.config.agents.roleGroups = { "review-lead": "lead" };
  app.config.agents.roles["review-lead"] = "gamma";
  app.config.agents.capacity.limits = [{ profile: "alpha", model: "sol", max: 2 }, { profile: "beta", model: "sol", max: 4 }];
  const { resolveRunProfile } = await import("../../../../src/kernel/agent/run/runner.ts");
  // The quota of the strong one is unknown: not used; beta has more free room than alpha.
  expect((await resolveRunProfile(app, { userId: "owner", actor: { role: "review-lead" } })).id).toBe("beta");
  // A run's own named backend still wins.
  expect((await resolveRunProfile(app, { userId: "owner", actor: { role: "review-lead" }, profileId: "gamma" })).id).toBe("gamma");
  // Known and ample: the strong one first; nearly spent: not used at all.
  const { run } = await import("../../../../src/core/db.ts");
  const later = new Date(Date.now() + 86400000).toISOString();
  const setQuota = (used: number) => run(app.db, "insert into kv(key, value) values('agent_quota', ?) on conflict(key) do update set value = excluded.value",
    JSON.stringify({ claude: { at: new Date().toISOString(), via: "event", windows: [{ name: "7d", usedPercent: used, windowMinutes: 10080, resetsAt: later }] } }));
  const { catalogEntry } = await import("../../../../src/kernel/agent/backends/catalog.ts");
  if (catalogEntry("claude")?.quota) {
    await setQuota(20);
    expect(await resolveRunProfile(app, { userId: "owner", actor: { role: "review-lead" } })).toMatchObject({ id: "strongcli", model: "big" });
    await setQuota(97);
    expect((await resolveRunProfile(app, { userId: "owner", actor: { role: "review-lead" } })).id).toBe("beta");
  }
  // Moving on: the group's other usable items before the role's own backend.
  const order = (await failoverProfiles(app, { role: "review-lead" }, await resolveRunProfile(app, { userId: "owner", actor: { role: "review-lead" } }), undefined, "owner")).map(p => p.id);
  expect(order.slice(0, 2)).toEqual(["beta", "alpha"]);
});
