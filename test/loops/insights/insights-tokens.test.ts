import { afterEach, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { addRunEvent } from "../../../src/kernel/agent/runs/events.ts";
import { clearInsightsCache, insightBreakdown, insightRecords, insights, type Filters } from "../../../src/loops/insights/insights.ts";
import { originOf } from "../../../src/loops/insights/counting.ts";
import { TOKEN_SQL } from "../../../src/loops/insights/tokens.ts";
import type { RunRow } from "../../../src/loops/insights/slots.ts";
import type { Section } from "../../../src/loops/insights/types.ts";
import { queryPlan } from "../../db-backends.ts";
import { testApp } from "../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const a of apps.splice(0)) { a.db.close(); rmSync(a.home, { recursive: true, force: true }); } });
const filters: Filters = { from: "2026-11-01", to: "2026-11-15" };
type Seed = { kind?: string; via?: string | null; by?: string | null; user?: string; space?: string; ai?: object | null; spec?: string; quiet?: boolean; at?: string };
async function setup() {
  const a = await testApp(); a.config.timezone = "Asia/Tokyo"; apps.push(a);
  const seed = async (id: string, o: Seed = {}) => {
    const at = o.at ?? "2026-11-05T02:00:00.000Z";
    const trigger = o.via === null ? null : JSON.stringify({ via: o.via ?? "chat", ...(o.by ? { by: { key: o.by, name: "示例身份" } } : {}) });
    await run(a.db, "insert into runs(id,kind,created_at,started_at,finished_at,status,space_id,user_id,trigger_by,trigger,input,output,quiet,ai) values(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      id, o.kind ?? "ask", at, at, at, "done", o.space ?? "personal", o.user ?? null, o.by === undefined ? "user:owner" : o.by, trigger,
      JSON.stringify(o.spec ? { spec: o.spec } : {}), "{}", o.quiet ? 1 : 0, o.ai === null ? null : JSON.stringify(o.ai ?? { profile: "codex-cli", model: "model-a" }));
    return id;
  };
  const tokens = (id: string, input: number, output: number, cached?: number) => addRunEvent(a, id, "usage", { input, output, ...(cached === undefined ? {} : { cached }) });
  await createUser(a, { id: "member-a", name: "示例成员" }); await createSpace(a, { id: "shared", name: "示例共享空间" }); await addMember(a, "shared", "member-a");
  // Running totals: only the last split count of a run counts; context-window snapshots never do.
  await seed("r1"); await addRunEvent(a, "r1", "usage", { used: 100, size: 1000 }); await tokens("r1", 100, 10, 50); await tokens("r1", 300, 30, 80);
  await seed("r2", { kind: "code", ai: { profile: "claude-cli", model: "model-b" } }); await tokens("r2", 1000, 200);
  await seed("r3", { kind: "guest", via: "guest", by: "lark:ou_example" }); await tokens("r3", 50, 5);
  await seed("r4", { kind: "wiki-write", via: null, by: null, ai: { profile: "claude-cli", model: "model-b" } }); await tokens("r4", 2000, 100);
  await seed("r5", { kind: "heartbeat", via: "schedule", by: null });
  await seed("r6", { kind: "rule-fire", via: "rule", by: null, ai: { profile: "doubao", model: "model-c" } }); await addRunEvent(a, "r6", "usage", { used: 500, size: 1000 });
  await seed("r7", { ai: null });
  await seed("r8", { kind: "agent", via: "member", by: "user:member-a", user: "member-a", space: "shared", spec: "investigator" }); await tokens("r8", 7, 3);
  await seed("r9", { via: null, by: null }); await tokens("r9", 1, 1);
  // Outside the period: never counted.
  await seed("r0", { at: "2026-10-20T02:00:00.000Z" }); await tokens("r0", 99_999, 99_999);
  clearInsightsCache(a);
  return a;
}
async function tokens(a: Awaited<ReturnType<typeof setup>>, f: Filters = {}, params: Record<string, string> = {}, viewer = "owner"): Promise<Section> {
  const s = (await insights(a, viewer, { ...filters, ...f }, { sections: ["tokens"], params: { tokens: params } })).sections[0];
  expect(s.error).toBeUndefined();
  return s;
}
const value = (s: Section, key: string) => s.metrics.find(m => m.key === key)?.value;
const cells = (s: Section, table: string) => Object.fromEntries(s.metrics.filter(m => m.cell?.table === table).map(m => [`${m.cell!.row}/${m.cell!.col}`, m.value]));

it("总量取每次运行最后一次报的分项数，缓存读单列，覆盖率的分母是用到 AI 的运行", async () => {
  const a = await setup(), s = await tokens(a);
  expect(s.id).toBe("tokens");
  expect([value(s, "tokens:input"), value(s, "tokens:output"), value(s, "tokens:total"), value(s, "tokens:cached")]).toEqual([3358, 339, 3697, 80]);
  expect(value(s, "tokens:reported")).toBe(6);
  // r1–r6, r8, r9 ran on a backend; r7 did not.
  expect(value(s, "tokens:coverage")).toBe(75);
  expect((await insightRecords(a, "owner", filters, "tokens:total", 0, { tokens: {} })).records.map(r => [r.id, r.value]).sort()).toEqual([["r1", 330], ["r2", 1200], ["r3", 55], ["r4", 2100], ["r8", 10], ["r9", 2]]);
  const daily = s.charts.find(c => c.title === "每天的 token")!;
  expect(daily.series.map(x => x.name)).toEqual(["输入", "输出"]);
  expect(daily.series[0].values[daily.labels.indexOf("2026-11-05")]).toBe(3358);
  expect(s.notes.join("\n")).toContain("豆包 (OpenAPI)");
});

it("按模型、后端、场景、谁发起的、空间和人拆开，各维度加起来等于总量", async () => {
  const a = await setup();
  expect(cells(await tokens(a), "按模型")).toEqual({ "model-a/输入": 358, "model-a/输出": 39, "model-a/运行": 4, "model-b/输入": 3000, "model-b/输出": 300, "model-b/运行": 2 });
  expect(cells(await tokens(a, {}, { by: "backend" }), "按后端")).toMatchObject({ "Codex (CLI)/输入": 358, "Claude Code (CLI)/输入": 3000 });
  expect(cells(await tokens(a, {}, { by: "scene" }), "按任务（场景）")).toMatchObject({ "问答/输入": 351, "编码/输入": 1000, "排查/输入": 7, "整理（后台）/输入": 2000 });
  const origin = cells(await tokens(a), "谁发起的");
  expect(origin).toEqual({ "本人或成员发起/输入": 1307, "本人或成员发起/输出": 233, "本人或成员发起/运行": 3, "后台/输入": 2000, "后台/输出": 100, "后台/运行": 1,
    "访客和有人找你/输入": 50, "访客和有人找你/输出": 5, "访客和有人找你/运行": 1, "没记下/输入": 1, "没记下/输出": 1, "没记下/运行": 1 });
  for (const by of ["model", "backend", "scene", "kind", "profile", "origin", "space", "person"]) {
    const s = await tokens(a, {}, { by, part: "output" });
    const table = Object.entries(cells(s, s.metrics.find(m => m.key.startsWith(`tokens:${by}:`))!.cell!.table)).filter(([k]) => k.endsWith("/输出"));
    expect(table.reduce((n, [, v]) => n + (v ?? 0), 0), by).toBe(339);
  }
  expect(cells(await tokens(a, {}, { by: "person" }), "按人")).toMatchObject({ "你/输入": 1300, "示例成员/输入": 7 });
});

it("块筛选只看一部分，总筛选按后端、模型和谁发起的收窄后再拆", async () => {
  const a = await setup();
  const output = await tokens(a, {}, { part: "output" });
  expect(cells(output, "按模型")).toEqual({ "model-b/输出": 300, "model-b/运行": 2, "model-a/输出": 39, "model-a/运行": 4 });
  expect(output.metrics.filter(m => m.cell?.table.startsWith("最耗 token 的运行")).map(m => [m.link, m.value])).toEqual([["#/runs/r2", 200], ["#/runs/r4", 100], ["#/runs/r1", 30], ["#/runs/r3", 5], ["#/runs/r8", 3], ["#/runs/r9", 1]]);
  expect(value(output, "tokens:average")).toBe(57);
  const background = await tokens(a, { origin: "background" }, { by: "backend" });
  expect([value(background, "tokens:total"), value(background, "tokens:reported")]).toEqual([2100, 1]);
  // r4 (upkeep), r5 (a patrol on a timer), r6 (a rule): r4 alone reported.
  expect(value(background, "tokens:coverage")).toBe(33.3);
  const codex = await tokens(a, { backend: "codex-cli", model: "model-a" }, { by: "origin", part: "input" });
  expect(cells(codex, "按谁发起的")).toEqual({ "本人或成员发起/输入": 307, "本人或成员发起/运行": 2, "访客和有人找你/输入": 50, "访客和有人找你/运行": 1, "没记下/输入": 1, "没记下/运行": 1 });
  expect(codex.metrics.some(m => m.cell?.table === "谁发起的")).toBe(false);
  // The same counting, opened in the drawer with the section's own filters: the value is the part asked for.
  const opened = await insightBreakdown(a, "owner", { ...filters, backend: "codex-cli" }, "tokens:model:model-a:input", { params: { tokens: { part: "input" } } });
  expect([opened.value, opened.total]).toEqual([358, 4]);
  expect(opened.dims.find(d => d.key === "origin")!.rows.map(r => r.label).sort()).toEqual(["本人或成员发起", "没记下", "访客和有人找你"]);
});

it("切换分项再切回来，平均值和明细始终取同一批运行", async () => {
  const app = await setup();
  const cached = { tokens: { part: "cached" } };
  expect(value(await tokens(app, {}, cached.tokens), "tokens:average")).toBe(80);
  expect(value(await tokens(app), "tokens:average")).toBe(616);
  const detail = await insightBreakdown(app, "owner", filters, "tokens:average", { params: cached });
  expect(detail).toMatchObject({ value: 80, total: 1, records: [{ id: "r1", value: 80 }] });
  expect(await insightRecords(app, "owner", filters, "tokens:average", 0, cached)).toMatchObject({ total: 1, records: [{ id: "r1", value: 80 }] });
  await expect(insightRecords(app, "owner", filters, "tokens:top:r2", 0, cached)).rejects.toThrow("没有这项统计的明细");
  expect((await insightRecords(app, "owner", filters, "tokens:average")).total).toBe(6);
});

it("主动与后台按触发方式和场景分，跟进巡检和整理都是后台", () => {
  const row = (o: Partial<RunRow>) => ({ kind: "ask", via: null, trigger_by: null, quiet: 0, spec: null, roles: null, ...o }) as RunRow;
  expect(originOf(row({ via: "chat", trigger_by: "user:owner" }))).toBe("self");
  expect(originOf(row({ kind: "code", via: "chat", trigger_by: "user:owner" }))).toBe("self");
  expect(originOf(row({ via: "member", trigger_by: "user:member-a" }))).toBe("self");
  expect(originOf(row({ via: "chat", trigger_by: "lark:ou_example" }))).toBe("others");
  expect(originOf(row({ kind: "guest", via: "guest" }))).toBe("others");
  expect(originOf(row({ kind: "mention", via: "mention" }))).toBe("others");
  for (const via of ["schedule", "rule", "flow", "peer"]) expect(originOf(row({ via, trigger_by: "user:owner" })), via).toBe("background");
  expect(originOf(row({ kind: "supervise", via: "chat", trigger_by: "user:owner" }))).toBe("background");
  expect(originOf(row({ kind: "memory-review" }))).toBe("background");
  expect(originOf(row({ kind: "heartbeat", via: "schedule", quiet: 1 }))).toBe("background");
  expect(originOf(row({}))).toBe("unknown");
  expect(originOf(row({ trigger_by: "user:owner" }))).toBe("self");
});

it("成员只看到自己的运行和 token，别人的最耗运行打不开", async () => {
  const a = await setup();
  const s = await tokens(a, {}, {}, "member-a");
  expect([value(s, "tokens:total"), value(s, "tokens:reported"), value(s, "tokens:coverage")]).toEqual([10, 1, 100]);
  expect(JSON.stringify(s)).not.toMatch(/"r[1-79]"|runs\/r[1-79]/);
  await expect(() => insightRecords(a, "member-a", filters, "tokens:top:r4")).rejects.toThrow(/没有这项统计/);
  expect((await insights(a, "member-a", filters, { sections: ["tokens"] })).options.backends!.map(b => b.value)).toEqual(["codex-cli"]);
  const byPerson = { tokens: { by: "person" } };
  expect(await tokens(a, {}, byPerson.tokens, "member-a")).toEqual(s);
  await expect(insightRecords(a, "member-a", filters, "tokens:person:user:member-a:runs", 0, byPerson)).rejects.toThrow("没有这项统计的明细");
});

it("没有运行报 token 时说清楚哪些后端不报，不用零冒充", async () => {
  const a = await testApp(); apps.push(a);
  await run(a.db, "insert into runs(id,kind,created_at,status,ai,trigger_by,trigger) values('quiet','ask','2026-11-05T02:00:00.000Z','done',?,'user:owner','{\"via\":\"chat\"}')", JSON.stringify({ profile: "doubao", model: "model-c" }));
  await addRunEvent(a, "quiet", "usage", { used: 10, size: 100 });
  const s = (await insights(a, "owner", filters, { sections: ["tokens"] })).sections[0];
  expect(s.empty).toBeUndefined();
  expect([value(s, "tokens:reported"), value(s, "tokens:coverage")]).toEqual([0, 0]);
  expect(s.charts).toEqual([]);
  expect(cells(s, "各后端报没报 token")).toEqual({ "豆包 (OpenAPI)/报了": 0, "豆包 (OpenAPI)/没报": 1 });
  expect(s.notes.join("\n")).toContain("都没有报 token");
});

it("读 token 的查询从 runs_insights 取期间的运行，每次运行经 progress_tokens 找最后一次", async () => {
  const a = await setup();
  const plan = await queryPlan(a.db, TOKEN_SQL, ["2026-11-01", "2026-11-16"]);
  if (plan.sqlite === null) return;
  expect(plan.sqlite).toMatch(/INDEX runs_insights/);
  expect(plan.sqlite).toMatch(/progress_tokens/);
  expect(plan.sqlite).not.toMatch(/SCAN run_events/);
});

it("没报缓存读的运行不拉低平均数，也不占排行，明确报零的保留", async () => {
  const app = await setup();
  await addRunEvent(app, "r2", "usage", { input: 1000, output: 200, cached: 0 });
  const s = await tokens(app, {}, { part: "cached" });
  expect(value(s, "tokens:average")).toBe(40);
  expect(value(s, "tokens:missing")).toBe(2);
  expect(s.metrics.filter(m => m.key.startsWith("tokens:top:")).map(m => m.value)).toEqual([80, 0]);
  expect((await insightBreakdown(app, "owner", filters, "tokens:missing")).records.map(r => r.id).sort()).toEqual(["r5", "r6"]);
  expect((await insightBreakdown(app, "owner", { ...filters, backend: "doubao" }, "tokens:total")).value).toBeNull();
});

it("记录了用量但没有 AI 标签的运行也进分母", async () => {
  const app = await setup();
  await addRunEvent(app, "r7", "usage", { input: 30, output: 5 });
  expect(value(await tokens(app), "tokens:coverage")).toBe(77.8);
});
