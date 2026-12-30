import { afterEach, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { callTool } from "../../../src/agents/tools.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { pageBase, writePage } from "../../../src/context/wiki/store.ts";
import { runWikiUpkeep, SETTLE_MS } from "../../../src/context/wiki/upkeep.ts";
import { run, exec } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId } from "../../../src/core/users.ts";
import { recordRecalls } from "../../../src/context/memory/recall-stats.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { setModulesForTests, syncModules } from "../../../src/kernel/modules/host.ts";
import { moduleList } from "../../../src/app/module-list.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { modelDisplayName } from "../../../src/kernel/agent/ai/ai-keys.ts";
import { listRuns } from "../../../src/kernel/agent/run/runs.ts";
import { clearInsightsCache, insightBreakdown, insightRecords, insights, insightsOverview, type Filters } from "../../../src/loops/insights/insights.ts";
import type { InsightSection } from "../../../src/loops/insights/slots.ts";
import type { Overview, Report, Section } from "../../../src/loops/insights/types.ts";
import { testApp } from "../../helpers.ts";

// The model names a probe found: an endpoint and a Doubao id known, another Doubao id not.
vi.mock("../../../src/kernel/agent/ai/ai-keys.ts", async (original) => {
  const real = await original<typeof import("../../../src/kernel/agent/ai/ai-keys.ts")>();
  const known: Record<string, string> = { "ep-20261101-abcde": "豆包 1.6 Pro", "7300000000000000001": "豆包 1.6 Lite" };
  return { ...real, modelDisplayName: vi.fn((m: string | undefined | null) => (m && known[m]) ?? m ?? "") };
});

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(async () => {
  // The knowledge section asks a read process; Windows lets go of its file a moment after it is stopped.
  for (const a of apps.splice(0)) { a.db.close(); rmSync(a.home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
  setModulesForTests(); syncModules({});
  await new Promise<void>(r => setImmediate(r));
});
const filters: Filters = { from: "2026-11-01", to: "2026-11-15" };
async function setup() {
  const a = await testApp(); a.config.timezone = "Asia/Tokyo"; apps.push(a);
  const seed = (id: string, ai: object, o: { kind?: string; by?: string; user?: string; space?: string; via?: string } = {}) => run(a.db,
    "insert into runs(id,kind,created_at,started_at,finished_at,status,space_id,user_id,trigger_by,trigger,ai) values(?,?,?,?,?,'done',?,?,?,?,?)",
    id, o.kind ?? "ask", "2026-11-05T02:00:00.000Z", "2026-11-05T02:00:00.000Z", "2026-11-05T02:10:00.000Z", o.space ?? "personal", o.user ?? null, o.by ?? "user:owner",
    JSON.stringify({ via: o.via ?? "chat" }), JSON.stringify(ai));
  await seed("gpt-traex", { profile: "traex-cli", model: "GPT 6.1 Sol" });
  await seed("gpt-codex", { profile: "codex-cli", model: "gpt-6.1-sol" }, { via: "schedule", by: undefined });
  await seed("endpoint", { profile: "doubao", model: "ep-20261101-abcde" });
  await seed("doubao-kept", { profile: "doubao", model: "7300000000000000002", modelName: "豆包 1.5 Vision" });
  await seed("doubao-known", { profile: "doubao", model: "7300000000000000001" });
  await seed("doubao-unknown", { profile: "doubao", model: "7300000000000000009" });
  await createUser(a, { id: "member-a", name: "示例成员" }); await createSpace(a, { id: "shared", name: "示例共享空间" }); await addMember(a, "shared", "member-a");
  await seed("member-run", { profile: "codex-cli", model: "model-m" }, { by: "user:member-a", user: "member-a", space: "shared", via: "member" });
  clearInsightsCache(a);
  return a;
}
const sample = (id: string, after: string, build: InsightSection["build"]): InsightSection => ({ id, title: `示例 ${id}`, description: "示例来源", after, build });
const empty = (id: string): Section => ({ id, title: id, description: id, metrics: [], charts: [], notes: [] });

it("按块取数：只算请求的块，其余的表坏了也不影响；不带 sections 仍是整份", async () => {
  const a = await setup();
  const first = vi.fn<InsightSection["build"]>(c => ({ ...empty("first"), metrics: [c.metric("first:n", "示例", c.runs.length, c.refs(c.runs))] }));
  const second = vi.fn<InsightSection["build"]>(() => empty("second"));
  setModulesForTests([...moduleList, { id: "sample", label: "示例模块", extends: { insightSections: [sample("first", "usage", first), sample("second", "cost", second)] } }]); syncModules({});
  // The tables only 做得怎么样 and 知识用上了没有 read.
  await exec(a.db, "drop table review_findings"); await exec(a.db, "drop table memory_recalls");
  const some = await insights(a, "owner", filters, { sections: ["tokens", "usage", "nothing"] });
  expect(some.sections.map(s => s.id)).toEqual(["usage", "tokens"]);
  expect(some.sections.every(s => !s.error)).toBe(true);
  expect(first).not.toHaveBeenCalled(); expect(second).not.toHaveBeenCalled();
  expect((await insights(a, "owner", filters, { sections: ["first"] })).sections.map(s => s.metrics[0]?.value)).toEqual([7]);
  expect(first).toHaveBeenCalledTimes(1); expect(second).not.toHaveBeenCalled();
  // Asked again, or for its records: counted once in the three minutes.
  await insights(a, "owner", filters, { sections: ["first", "usage"] });
  expect((await insightRecords(a, "owner", filters, "first:n")).total).toBe(7);
  expect(first).toHaveBeenCalledTimes(1);
  const whole = await insights(a, "owner", filters);
  expect(whole.sections.find(s => s.id === "quality")?.error).toBeTruthy();
  expect(whole.sections.find(s => s.id === "usage")?.error).toBeUndefined();
  expect(second).toHaveBeenCalledTimes(1);
});

it("概览先给顺序、分组、块自己的筛选和关键数，不算别的块", async () => {
  const a = await setup();
  const later = vi.fn<InsightSection["build"]>(() => empty("later"));
  await run(a.db, "insert into runs(id,kind,created_at,status,trigger_by) values('before','ask','2026-10-25T02:00:00.000Z','done','user:owner')");
  setModulesForTests([...moduleList, { id: "sample", label: "示例模块", extends: { insightSections: [sample("later", "distill", later), { id: "loose", title: "无锚点", description: "示例", build: () => empty("loose") }] } }]); syncModules({});
  await exec(a.db, "drop table review_findings");
  const o = await insightsOverview(a, "owner", { ...filters, compare: true });
  expect(later).not.toHaveBeenCalled();
  expect(o.groups.map(g => g.id)).toEqual(["use", "spend", "notify", "answers", "code", "knowledge", "more", "system"]);
  expect(o.index.map(s => `${s.group}/${s.id}`)).toEqual(["use/usage", "use/coverage", "spend/tokens", "spend/sends", "spend/yield", "spend/cost", "notify/shield", "notify/notices", "answers/others", "answers/quality",
    "code/delivery", "code/flows", "code/study", "knowledge/knowledge", "knowledge/distill", "knowledge/later", "more/loose"]);
  expect(o.index.find(s => s.id === "tokens")!.filters!.map(f => [f.key, f.choices[0].value])).toEqual([["by", "model"], ["part", "all"]]);
  expect(o.index.find(s => s.id === "flows")!.optional).toBe(true);
  expect(o.keys.map(m => m.key)).toEqual(["usage:total", "usage:success", "usage:people"]);
  expect(o.keys[0]).toMatchObject({ value: 7, previous: 1 });
  // A member's token split has no 人.
  expect((await insightsOverview(a, "member-a", filters)).index.find(s => s.id === "tokens")!.filters![0].choices.some(c => c.value === "person")).toBe(false);
});

it("模型选项带后端、显示名经 modelDisplayName，不露纯数字和接入点 id；后端按档案名字", async () => {
  const a = await setup();
  const o = (await insightsOverview(a, "owner", filters)).options;
  expect(o.backends).toEqual([
    { value: "codex-cli", label: "Codex (CLI)", hint: "命令行" }, { value: "traex-cli", label: "TraeX (CLI)", hint: "命令行" }, { value: "doubao", label: "豆包 (OpenAPI)", hint: "豆包云端" },
  ].sort((x, y) => x.label.localeCompare(y.label, "zh-CN")));
  const models = Object.fromEntries(o.modelChoices!.map(m => [m.value, m]));
  expect(models["gpt-6.1-sol"]).toMatchObject({ backends: ["codex-cli", "traex-cli"], hint: "Codex (CLI)、TraeX (CLI)" });
  expect(models["ep-20261101-abcde"]).toMatchObject({ label: "豆包 1.6 Pro", backends: ["doubao"] });
  expect(models["7300000000000000001"].label).toBe("豆包 1.6 Lite");
  expect(models["7300000000000000002"].label).toBe("豆包 1.5 Vision");
  expect(models["7300000000000000009"].label).toBe("未认出的模型（尾号 0009）");
  for (const m of o.modelChoices!) expect(m.label).not.toMatch(/^\d{6,}$|^ep-/);
  expect(vi.mocked(modelDisplayName)).toHaveBeenCalledWith("ep-20261101-abcde");
  // The same names in the sections: 花了多少时间 and the token split never show the raw ids either.
  const report = await insights(a, "owner", filters, { sections: ["cost", "tokens"] });
  const rows = report.sections.flatMap(s => s.metrics).filter(m => m.cell).map(m => m.cell!.row);
  expect(rows).toContain("豆包 1.6 Pro");
  expect(rows.join("\n")).not.toMatch(/7300000000000000|ep-2026/);
  // Filtering by backend, then a model within it.
  expect((await insights(a, "owner", { ...filters, backend: "traex-cli" }, { sections: ["usage"] })).sections[0].metrics.find(m => m.key === "usage:total")!.value).toBe(1);
  expect((await insights(a, "owner", { ...filters, model: "gpt-6.1-sol" }, { sections: ["usage"] })).sections[0].metrics.find(m => m.key === "usage:total")!.value).toBe(2);
  expect((await insights(a, "owner", { ...filters, backend: "doubao", model: "gpt-6.1-sol" }, { sections: ["usage"] })).sections[0].empty).toBeTruthy();
  // Choices do not shrink to what is picked.
  expect((await insightsOverview(a, "owner", { ...filters, backend: "traex-cli" })).options.backends).toHaveLength(3);
});

it("接口：按块取、块筛选写在 <块>.<键>，概览登记为本人可见；成员只见自己的", async () => {
  const a = await setup();
  const server = await startServer(a, { port: 0, host: "127.0.0.1", quiet: true });
  try {
    const q = new URLSearchParams({ ...filters, sections: "tokens,knowledge", "tokens.by": "backend", "tokens.part": "output", "knowledge.kind": "memory" } as Record<string, string>);
    const r = (await server.inject(`/api/insights?${q}`)).json() as Report;
    expect(r.sections.map(s => s.id)).toEqual(["tokens", "knowledge"]);
    const o = (await server.inject(`/api/insights/overview?${new URLSearchParams(filters as Record<string, string>)}`)).json() as Overview;
    expect(o.index.length).toBeGreaterThan(10);
    expect((await server.inject("/api/insights/overview?from=2026-13-01")).statusCode).toBe(400);
    const member = await insightsOverview(a, "member-a", filters);
    expect(member.options.people).toEqual(["user:member-a"]);
    expect(member.options.modelChoices!.map(m => m.value)).toEqual(["model-m"]);
    expect(member.keys.find(m => m.key === "usage:total")!.value).toBe(1);
  } finally { await server.close(); }
});

it("知识一块的“看哪类”只留那一类的数，别的块不受影响", async () => {
  const a = await setup();
  await run(a.db, "insert into memory_recalls(memory_id,run_id,used,at,purpose) values('m_example','gpt-traex',1,'2026-11-05T02:00:00.000Z','answer')");
  const keys = async (kind?: string) => (await insights(a, "owner", filters, { sections: ["knowledge", "usage"], params: kind ? { knowledge: { kind } } : {} })).sections.find(s => s.id === "knowledge")!.metrics.map(m => m.key);
  expect(await keys()).toContain("knowledge:recall:answer");
  expect(await keys("memory")).toContain("knowledge:recall:answer");
  expect((await keys("page")).some(k => k.startsWith("knowledge:recall:"))).toBe(false);
  expect(await keys("nonsense")).toContain("knowledge:recall:answer");
});

it("记忆按来路并列引用和回扫标记，只算可见的回答与办事，没标时隐藏整组", async () => {
  const a = await setup();
  const knowledge = async (user: string, kind = "all") => (await insights(a, user, filters, { sections: ["knowledge"], params: { knowledge: { kind } } })).sections[0];
  const counts = (s: Section) => Object.fromEntries(s.metrics.filter(m => /^knowledge:(used|helped):/.test(m.key)).map(m => [m.key, m.value]));
  await run(a.db, "insert into injection_renders values('2026-11-05','memory.passive','turn',1,30,1,0)");
  await run(a.db, `insert into memory_recalls(memory_id,run_id,via,used,helped,purpose,at) values
    ('m1','gpt-traex','lesson',1,0,'answer','2026-11-05T02:01:00.000Z'),
    ('m2','gpt-traex','passive',1,1,'upkeep','2026-11-05T02:02:00.000Z'),
    ('m3','member-run','passive',0,1,'answer','2026-10-31T02:03:00.000Z')`);
  expect(counts(await knowledge("owner"))).toEqual({});
  await run(a.db, `insert into memory_recalls(memory_id,run_id,via,used,helped,at) values
    ('m4','gpt-traex','lesson',0,1,'2026-11-05T02:02:00.000Z'),
    ('m5','member-run','passive',1,1,'2026-11-05T02:03:00.000Z'),
    ('m6','gpt-traex','recall',0,1,'2026-11-05T02:04:00.000Z'),
    ('m7','gpt-traex','recall',0,1,'2026-11-05T02:04:00.000Z')`);
  clearInsightsCache(a);
  const s = await knowledge("owner");
  expect(s.notes.join("")).toContain("记忆另按来路统计");
  const chart = s.charts.find(chart => chart.series.some(x => x.name === "回扫标为帮上了"))!;
  expect(chart.series).toEqual([
    { name: "被引用", values: [1, 1, 0] }, { name: "回扫标为帮上了", values: [1, 1, 2] },
  ]);
  expect(chart.points?.map(p => p.value)).toEqual([1, 1, 1, 1, 0, 2]);
  expect(s.metrics.find(m => m.key === "knowledge:hit:answer")?.value).toBe(40);
  expect(counts(await knowledge("owner", "memory"))).toEqual(counts(s));
  expect(counts(await knowledge("owner", "page"))).toEqual({});
  expect(counts(await knowledge("member-a"))).toEqual({
    "knowledge:used:lesson": 0, "knowledge:helped:lesson": 0, "knowledge:used:passive": 1,
    "knowledge:helped:passive": 1, "knowledge:used:recall": 0, "knowledge:helped:recall": 0,
  });
  expect((await insightRecords(a, "member-a", filters, "knowledge:helped:passive")).records.map(r => r.link)).toEqual(["#/runs/member-run"]);
});

it("本人看全库时能查到不再自动带的记忆和各自的次数，近 90 天没有这类记忆时隐藏", async () => {
  const a = await setup();
  const key = "knowledge:idleMemories";
  const metric = async (viewer: string, f: Filters = {}, kind = "all") => (await insights(a, viewer, f, {
    sections: ["knowledge"], params: { knowledge: { kind } },
  })).sections[0].metrics.find(m => m.key === key);
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const first = await remember(a, { spaceId: "personal", kind: "experience", content: "周报先写结论" });
    const second = await remember(a, { spaceId: "shared", kind: "experience", content: "发布前先跑回归测试" });
    for (let i = 0; i < 20; i++) await recordRecalls(a, [first.id, second.id], { runId: `task-${i}`, via: "lesson" });
    vi.setSystemTime(Date.now() + 60 * 86_400_000);
    await recordRecalls(a, [second.id], { runId: "chat", via: "passive" });
    await recordRecalls(a, [first.id], { runId: "lookup", via: "recall" });
    expect(await metric("owner")).toMatchObject({ label: "因为带了没用上而不再自动带的记忆", value: 2, unit: "条" });
    expect((await metric("owner", {}, "memory"))?.value).toBe(2);
    expect(await metric("owner", {}, "page")).toBeUndefined();
    expect(await metric("owner", { space: "shared" })).toBeUndefined();
    expect(await metric("owner", { by: "user:owner" })).toBeUndefined();
    expect(await metric("member-a")).toBeUndefined();
    await expect(() => insightBreakdown(a, "member-a", {}, key)).rejects.toThrow("没有这项统计的明细");
    const { records, previous } = await insightBreakdown(a, "owner", {}, key);
    expect(previous).toBeUndefined();
    for (const [m, value] of [[first, 20], [second, 21]] as const) {
      expect(records.find(r => r.id === m.id)).toMatchObject({ label: expect.stringContaining(m.content), value, link: "#/memory" });
    }
    a.config.members.ownerSeesPersonal = false;
    expect(await metric("owner")).toBeUndefined();
    await expect(() => insightBreakdown(a, "owner", {}, key)).rejects.toThrow("没有这项统计的明细");
    a.config.members.ownerSeesPersonal = true;
    vi.setSystemTime(Date.now() + 31 * 86_400_000);
    expect(await metric("owner")).toBeUndefined();
  } finally { vi.useRealTimers(); }
});

it("页面漏斗按现有页面去重，明细累加期间次数，按空间筛选，成员和按运行筛选时隐藏", async () => {
  const a = await setup();
  const knowledge = async (user: string, f = filters) => (await insights(a, user, f, { sections: ["knowledge"] })).sections[0];
  const funnel = (s: Section) => s.charts.find(chart => chart.title === "页面检索漏斗")!;
  for (const space of ["personal", "shared"]) await run(a.db, `insert into pages(id,space_id,slug,title,body,hash,updated_at,created_at)
    values(?,?,'a/b','项目 A','','hash','2026-10-01','2026-10-01')`, `${space}/a/b`, space);
  await run(a.db, `insert into page_helps(space_id,slug,day,n) values
    ('personal','a/b','2026-10-31',10), ('personal','a/b','2026-11-05',1),
    ('shared','a/b','2026-11-01',2), ('shared','a/b','2026-11-15',1), ('shared','deleted','2026-11-05',1)`);
  expect(funnel(await knowledge("owner")).labels).toEqual(["现有", "被搜到", "被打开", "被引用", "被标为帮上了"]);
  expect(funnel(await knowledge("owner")).series[0].values).toEqual([2, 0, 0, 0, 2]);
  const shared = { ...filters, space: "shared" };
  expect(funnel(await knowledge("owner", shared)).points?.at(-1)).toMatchObject({ key: "knowledge:helped:page", value: 1 });
  expect((await insightRecords(a, "owner", shared, "knowledge:helped:page")).records).toMatchObject([{ id: "shared/a/b", value: 3 }]);
  expect(funnel(await knowledge("owner", { from: "2026-11-02", to: "2026-11-03" })).labels).toHaveLength(4);
  expect(funnel(await knowledge("member-a")).labels).toHaveLength(4);
  expect((await knowledge("owner", { ...filters, by: "user:owner" })).metrics.some(m => m.key === "knowledge:helped:page")).toBe(false);
});

it("待写按当前进度分组，重排不重复计数，写成、失败和用量分别看写入和运行日期", async () => {
  const app = await testApp();
  apps.push(app);
  await createSpace(app, { id: "shop", name: "示例商店" });
  await createUser(app, { id: "member-a", name: "小林" });
  app.config.members.ownerSeesPersonal = false;
  const at = "2026-11-04T00:00:00.000Z", earlier = "2026-09-02T00:00:00.000Z";
  const since = new Date(Date.now() - 7200000).toISOString();
  for (const id of ["old", "writing", "retry", "hidden"]) {
    await run(app.db, `insert into distill_nominations(id,kind,conclusion,space_id,origin_space,status,origin,created_at,updated_at,tries,written_at,ready_since)
      values(?,'experience',?,'shop',?,?,'sweep',?,?,?,?,?)`, id, id, id === "hidden" ? personalSpaceId("member-a") : "shop",
      id === "old" ? "written" : "pending", earlier, earlier, Number(id === "retry"), id === "old" ? at : null, since);
  }
  for (const [id, status] of [["batch", "done"], ["child", "failed"], ["other", "failed"], ["active", "running"]]) {
    await run(app.db, "insert into runs(id,kind,user_id,space_id,created_at,status,parent_id,scope) values(?,?,'owner','shop',?,?,?,'[\"shop\"]')",
      id, id === "child" || id === "other" ? "wiki-write" : "distill", at, status, id === "child" ? "batch" : null);
    await run(app.db, "insert into run_events(run_id,seq,at,type,data) values(?,1,?,'usage',?)", id, at, JSON.stringify({ input: 42, output: 8 }));
  }
  await run(app.db, "update distill_nominations set batch_run='active' where id='writing'");
  const f = { ...filters, space: "shop" };
  const report = (await insights(app, "owner", f, { sections: ["distill"] })).sections[0];
  const metrics = Object.fromEntries(report.metrics.map(m => [m.key, m.value]));
  expect(metrics).toMatchObject({
    "distill:queue:ready": 1, "distill:queue:running": 1, "distill:waitHours": 2, "distill:retry": 1,
    "distill:completed": 1, "distill:failureRate": 50, "distill:tokens": 150,
  });
  expect(metrics["distill:nominated"]).toBeUndefined();
  expect((await insightRecords(app, "owner", f, "distill:queue:ready")).records.map(r => r.id)).toEqual(["retry"]);
  expect((await insightRecords(app, "owner", f, "distill:completed")).records[0]).toMatchObject({ id: "old", at });
  expect((await insightRecords(app, "owner", f, "distill:failureRate")).records.map(r => r.id)).toEqual(["child"]);
});

it("留下了什么按当前状态列待改页，按实际写回时间列用到后补改的页", async () => {
  const app = await testApp();
  apps.push(app);
  app.config.timezone = "UTC";
  await createSpace(app, { id: "shared", name: "项目 A" });
  await createUser(app, { id: "member-a", name: "小林" });
  await addMember(app, "shared", "member-a");
  const start = new Date().setUTCHours(10, 0, 0, 0);
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  try {
    const day = new Date().toISOString().slice(0, 10);
    const period = { from: day, to: day, compare: true };
    const counts = async (f: Filters, viewer = "owner") => (await insights(app, viewer, f, { sections: ["distill"] })).sections[0].metrics;
    const slug = "guides/steps";
    for (const spaceId of ["personal", "shared"]) {
      const source = (text: string) => upsertSource(app, { spaceId, kind: "doc", uri: "guide.md", title: "指引", text });
      const doc = await source("初版");
      await writePage(app, spaceId, slug, { meta: { title: "办理步骤" }, body: `[指引](src:${doc.id}#L1-L1)` }, { commit: false });
      await source("新版");
    }
    vi.setSystemTime(start + SETTLE_MS + 1);
    await runWikiUpkeep(app);
    expect(await counts(period)).toMatchObject([{ key: "distill:waitingForUse", value: 2 }]);
    expect((await counts(period))[0].previous).toBeUndefined();
    const shared = { ...period, space: "shared" };
    const waiting = await insightBreakdown(app, "owner", shared, "distill:waitingForUse");
    expect(waiting.previous).toBeUndefined();
    expect(waiting.records).toMatchObject([{ label: "办理步骤", link: "#/wiki/shared/guides/steps" }]);
    expect(await counts(shared, "member-a")).toEqual([]);
    await callTool({ app, spaceId: "personal", userId: "owner", actor: "agent", runId: null, spaces: null, tools: null }, "read_page", { page: slug });
    const [lint] = await listRuns(app, { kind: "wiki-lint" });
    clearInsightsCache(app);
    expect(await counts({ ...period, space: "personal" })).toEqual([]);
    vi.setSystemTime(start + 86400_000);
    for (const page of [slug, slug, "other"]) {
      await writePage(app, "personal", page, { meta: { title: "办理步骤" }, body: "新版" }, { base: pageBase(app, "personal", page), commit: false, runId: lint.id });
    }
    const next = new Date().toISOString().slice(0, 10);
    const updated = { from: next, to: next, space: "personal" };
    expect(await counts(period)).toMatchObject([{ key: "distill:waitingForUse", value: 1 }]);
    expect(await counts(updated)).toMatchObject([{ key: "distill:rewrittenOnUse", value: 1 }]);
    expect((await insightRecords(app, "owner", updated, "distill:rewrittenOnUse")).records)
      .toMatchObject([{ id: `personal/${slug}`, link: `#/wiki/personal/${slug}`, run: lint.id }]);
    expect(await counts({ ...updated, space: "shared" })).toMatchObject([{ key: "distill:waitingForUse", value: 1 }]);
  } finally { vi.useRealTimers(); }
});

it("只展示所选日期判完的注入对照，两边都报输入量才累计差值", async () => {
  const a = await setup();
  const show = async (viewer = "owner") => (await insights(a, viewer, filters, { sections: ["knowledge"] })).sections[0];
  const chart = async () => (await show()).charts.find(c => c.title === "关掉它重答的结果");
  expect(await chart()).toBeUndefined();
  const add = (id: string, injection: string, verdict: string, inputSaved?: number) =>
    run(a.db, "insert into replays(id, axis, signal, variant, base_run_id, as_of, status, verdict, cost, at) values(?, 'I1', 'normal', ?, 'base', ?, 'done', ?, ?, ?)",
      id, JSON.stringify({ injection }), "2026-11-01", verdict, JSON.stringify({ inputSaved }), "2026-11-05T10:00:00Z");
  await add("rp1", "skills.index", "win", 50);
  await add("rp2", "skills.index", "tie", -10);
  await add("rp3", "skills.index", "loss");
  await add("rp4", "memory.lessons", "loss");
  await add("rp5", "memory.lessons", "void", 100);
  clearInsightsCache(a);
  expect(await chart()).toMatchObject({ kind: "hbar", labels: ["技能（skills.index）", "记忆（memory.lessons）"], series: [
    { name: "变好", values: [1, 0] }, { name: "一样", values: [1, 0] }, { name: "变差", values: [1, 1] },
  ] });
  expect((await show()).notes.join("")).toContain("2 次可比，关掉后合计少用 40");
  expect((await show("member-a")).charts.some(c => c.title === "关掉它重答的结果")).toBe(false);
});

it("自动带上的知识按所选日期合并各槽，按字数降序列成一张表，没有结论的写还没记，只在本人看全库时出现", async () => {
  const a = await setup();
  await run(a.db, `insert into injection_renders(day, injection, slot, blocks, chars, items, blocks_without_items) values
    ('2026-11-04', 'memory.passive', 'turn', 5, 900, 8, 0),
    ('2026-11-05', 'memory.passive', 'turn', 2, 120, 3, 0),
    ('2026-11-05', 'memory.passive', 'task', 1, 60, 1, 0),
    ('2026-11-05', 'skills.index', 'environment', 2, 200, 0, 2),
    ('2026-11-05', 'search.opening', 'turn', 1, 50, 3, 0),
    ('2026-11-05', 'sample.block', 'cold', 1, 40, 0, 1)`);
  await run(a.db, `insert into injection_uses(run_id, injection, day, refs, carried, used, done) values
    ('r1', 'memory.passive', '2026-11-05', '{}', 3, 1, 1), ('r2', 'memory.passive', '2026-11-05', '{}', 1, 0, 1), ('r3', 'memory.passive', '2026-11-05', '{}', 9, 9, 0),
    ('', 'memory.passive', '2026-11-04', '{}', 8, 5, 1), ('r1', 'skills.index', '2026-11-05', '{}', 0, 0, 1),
    ('r1', 'search.opening', '2026-11-05', '{}', 3, 1, 1)`);
  const day = { from: "2026-11-05", to: "2026-11-05" };
  const options = { sections: ["knowledge"] };
  const section = (await insights(a, "owner", day, options)).sections[0];
  expect(section.carried).toEqual([
    { id: "skills.index", label: "技能", times: 2, chars: 200, use: null },
    { id: "memory.passive", label: "记忆", times: 3, chars: 180, use: { carried: 4, used: 1 } },
    // 名字和种类不是一回事的，用自己的名字。
    { id: "search.opening", label: "开头列的材料和页面", times: 1, chars: 50, use: { carried: 3, used: 1 } },
    { id: "sample.block", label: "sample.block", times: 1, chars: 40, use: null },
  ]);
  expect(section.charts.find(chart => chart.title === "自动带上的内容，后来用上几成")).toMatchObject({ tabled: true, labels: ["记忆（1 / 4 条）", "开头列的材料和页面（1 / 3 条）"], series: [{ values: [25, expect.closeTo(33.3, 0)] }] });
  expect(section.empty).toBeUndefined();
  type Shown = Awaited<ReturnType<typeof insights>>["sections"][number];
  const carried = (shown: Shown) => shown.charts.find(chart => chart.title.startsWith("提示里自动带上的知识"));
  expect(carried(section)).toMatchObject({ kind: "hbar", unit: "字", labels: ["技能", "记忆", "开头列的材料和页面", "sample.block"], series: [{ name: "字数", values: [200, 180, 50, 40] }] });
  expect(section.charts.find(chart => chart.title === "各带了几次")).toMatchObject({ labels: ["技能", "记忆", "开头列的材料和页面", "sample.block"], series: [{ name: "次数", values: [2, 3, 1, 1] }] });
  const all = carried((await insights(a, "owner", filters, options)).sections[0])!;
  expect([all.labels[0], all.series[0].values[0]]).toEqual(["记忆", 1080]);
  expect(carried((await insights(a, "member-a", day, options)).sections[0])).toBeUndefined();
  expect(carried((await insights(a, "owner", { ...day, space: "personal" }, options)).sections[0])).toBeUndefined();
  expect(carried((await insights(a, "owner", { ...day, model: "model-m" }, options)).sections[0])).toBeUndefined();
  expect(carried((await insights(a, "owner", day, { ...options, params: { knowledge: { kind: "memory" } } })).sections[0])).toBeUndefined();
});
