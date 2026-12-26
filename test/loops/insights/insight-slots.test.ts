import { spawnSync } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { all, one, run } from "../../../src/core/db.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import type { ModuleManifest } from "../../../src/kernel/modules/manifest.ts";
import { extend } from "../../../src/kernel/modules/extension-points.ts";
import { setModulesForTests, syncModules } from "../../../src/kernel/modules/host.ts";
import { ensureDefaultSchedules, triggerSchedule } from "../../../src/kernel/runs/scheduler.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { moduleList } from "../../../src/app/module-list.ts";
import { clearInsightsCache, exportInsights, insightBreakdown, insightRecords, insights } from "../../../src/loops/insights/insights.ts";
import { learningDigest, learningDigestDue } from "../../../src/loops/insights/learning-digest.ts";
import { appendDigestParts, insightBuilders, INSIGHT_SECTION_IDS, LEARNING_DIGEST_PART_IDS, type InsightSection, type LearningDigestPart } from "../../../src/loops/insights/slots.ts";
import type { Section } from "../../../src/loops/insights/types.ts";
import { testApp } from "../../helpers.ts";

const ago = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString();
const fake = (sections: InsightSection[] = [], parts: LearningDigestPart[] = []): ModuleManifest => ({ id: "sample", label: "示例模块", extends: { insightSections: sections, learningDigestParts: parts } });
const install = (m: ModuleManifest) => { setModulesForTests([...moduleList, m]); syncModules({}); };
const empty = (id: string): Section => ({ id, title: id, description: id, metrics: [], charts: [], notes: [] });
const noticeCount = async (app: Awaited<ReturnType<typeof testApp>>) => (await all(app.db, "select id from notifications where title like 'omem 学到了什么%'")).length;

afterEach(async () => {
  setModulesForTests(); syncModules({});
  await new Promise<void>(r => setImmediate(r));
});

it("贡献板块共用比较、明细、拆分和导出，贡献摘要按位置合并 counts", async () => {
  const app = await testApp();
  const build = vi.fn<InsightSection["build"]>(c => ({ ...empty("sample"), title: "示例统计", metrics: [c.metric("sample:total", "示例运行", c.runs.length, c.refs(c.runs))] }));
  const part = vi.fn<LearningDigestPart["build"]>(() => ({ text: "示例学习段", counts: { sampleCount: 3 } }));
  try {
    await run(app.db, "insert into runs(id,kind,status,user_id,created_at) values('sample-run','ask','done','owner',?)", ago(2));
    await writePage(app, "personal", "example", { meta: { title: "项目 A" }, body: "示例内容" }, { actor: "agent" });
    install(fake([{ id: "sample", title: "示例统计", description: "示例来源", after: "usage", build }], [{ id: "sample-part", after: "memories", build: part }]));
    const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
    try {
      const report = (await server.inject("/api/insights?compare=true")).json();
      expect(report.sections.slice(0, 3).map((s: Section) => s.id)).toEqual(["usage", "sample", "coverage"]);
      expect(report.sections[1].metrics[0]).toMatchObject({ key: "sample:total", value: 1, previous: 0 });
      expect(build).toHaveBeenCalledTimes(2);
      expect(build.mock.calls[0][0]).toMatchObject({ app, viewer: "owner", f: { compare: true }, runs: [expect.objectContaining({ id: "sample-run" })] });
      const records = await server.inject("/api/insights/records?metric=sample:total&compare=true");
      expect(records.statusCode).toBe(200); expect(records.json()).toMatchObject({ total: 1, records: [{ id: "sample-run", link: "#/runs/sample-run" }] });
      const breakdown = await server.inject("/api/insights/breakdown?metric=sample:total&compare=true");
      expect(breakdown.statusCode).toBe(200); expect(breakdown.json()).toMatchObject({ value: 1, previous: 0, total: 1, records: [{ id: "sample-run" }] });
      for (const format of ["md", "csv"]) expect((await server.inject(`/api/insights/export?format=${format}&compare=true`)).body).toContain("示例统计");
      const digest = (await learningDigest(app, ago(24)))!;
      expect(digest.body.indexOf("示例学习段")).toBeLessThan(digest.body.indexOf("**Wiki**"));
      expect(digest.counts).toMatchObject({ sampleCount: 3, pages: 1 });
      expect(part).toHaveBeenCalledWith(app, expect.any(String), expect.any(String));
      await ensureDefaultSchedules(app); expect(await triggerSchedule(app, "learning-digest")).toBe(true);
      await expect.poll(() => noticeCount(app)).toBe(1);
    } finally { await server.close(); }
  } finally { app.db.close(); }
});

it("来源关闭不调用 build，板块保留 off，明细拆分为 404，摘要无变化不通知，再开恢复缓存", async () => {
  const app = await testApp();
  const build = vi.fn<InsightSection["build"]>(c => ({ ...empty("sample"), metrics: [c.metric("sample:total", "示例数", 0, [])] }));
  const part = vi.fn<LearningDigestPart["build"]>(() => ({ text: "唯一的变化", counts: { sampleCount: 1 } }));
  try {
    install(fake([{ id: "sample", title: "示例统计", description: "示例来源", after: "study", build }], [{ id: "sample-part", build: part }]));
    expect((await insights(app, "owner")).sections.some(s => s.id === "sample" && !s.off)).toBe(true);
    expect((await learningDigest(app, ago(24)))!.body).toBe("唯一的变化");
    build.mockClear(); part.mockClear();
    syncModules({ modules: { disabled: ["sample"] } });
    const off = (await insights(app, "owner")).sections.find(s => s.id === "sample");
    const text = "「示例模块」已关闭，这一块不统计；打开后照常统计，原来的记录都在。";
    expect(off).toEqual({ id: "sample", title: "示例统计", description: "示例来源", metrics: [], charts: [], notes: [], off: "sample", empty: text });
    expect(build).not.toHaveBeenCalled();
    const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
    try {
      for (const endpoint of ["records", "breakdown"]) expect((await server.inject(`/api/insights/${endpoint}?metric=sample:total`)).statusCode).toBe(404);
      expect((await server.inject("/api/insights/export")).body).toContain(text);
      expect(await learningDigest(app, ago(24))).toBeNull();
      expect(await learningDigestDue(app)).toBeNull(); expect(await noticeCount(app)).toBe(0);
      expect(await one(app.db, "select value from kv where key='learning_digest_at'")).toBeTruthy();
      expect(part).not.toHaveBeenCalled();
    } finally { await server.close(); }
    syncModules({});
    expect((await insights(app, "owner")).sections.find(s => s.id === "sample")?.off).toBeUndefined();
    expect(build).toHaveBeenCalledTimes(1);
    expect((await insightRecords(app, "owner", {}, "sample:total")).total).toBe(0);
    expect((await insightBreakdown(app, "owner", {}, "sample:total")).value).toBe(0);
    expect(await learningDigestDue(app)).toBeTruthy(); expect(await noticeCount(app)).toBe(1);
  } finally { app.db.close(); }
});

it("按贡献 id 插在其他贡献后面，同锚点顺序稳定，没有 after 的排最后", async () => {
  const app = await testApp();
  try {
    install(fake([
      { id: "third", title: "三", description: "三", after: "second", build: () => empty("third") },
      { id: "second", title: "二", description: "二", after: "usage", build: () => empty("second") },
      { id: "sibling", title: "同位", description: "同位", after: "usage", build: () => empty("sibling") },
      { id: "tail", title: "末尾", description: "末尾", build: () => empty("tail") },
    ], [{ id: "digest-tail", build: () => ({ text: "最后一段" }) }, { id: "digest-first", after: "sweep", build: () => ({ text: "回扫后" }) }, { id: "digest-next", after: "digest-first", build: () => ({ text: "贡献后" }) }]));
    const ids = (await insights(app, "owner")).sections.map(s => s.id);
    expect(ids.slice(0, 5)).toEqual(["usage", "second", "third", "sibling", "coverage"]); expect(ids.at(-1)).toBe("tail");
    expect(appendDigestParts(app, ago(24), new Date().toISOString(), [{ id: "sweep", text: "回扫" }, { id: "retrieval", text: "检索" }], {})).toEqual(["回扫", "回扫后", "贡献后", "检索", "最后一段"]);
  } finally { app.db.close(); }
});

it("开与关的重复板块和摘要 id 都在模块同步时报错", () => {
  for (const off of [false, true]) for (const point of ["insightSections", "learningDigestParts"] as const) {
    const ids = point === "insightSections" ? ["usage", "duplicate"] : ["sweep", "duplicate"];
    for (const id of ids) {
      const handler = point === "insightSections" ? { id, title: "示例", description: "示例", build: () => empty(id) } : { id, build: () => ({ text: "示例" }) };
      const m = { id: "sample", label: "示例模块", extends: { [point]: id === "duplicate" ? [handler, handler] : [handler] } } as ModuleManifest;
      setModulesForTests([...moduleList, m]);
      expect(() => syncModules({ modules: { disabled: off ? ["sample"] : [] } })).toThrow(/重复/);
      setModulesForTests(); syncModules({});
    }
  }
});

it("counts 与内置或别的贡献重名报错，板块异常和不合法 key 只返回公开错误", async () => {
  const app = await testApp();
  try {
    install(fake([], [{ id: "conflict", build: () => ({ text: "示例", counts: { pages: 2 } }) }]));
    await expect(() => learningDigest(app, ago(24))).rejects.toThrow(/counts 键重复：pages/);
    install(fake([], [{ id: "first", build: () => ({ text: "一", counts: { shared: 1 } }) }, { id: "second", build: () => ({ text: "二", counts: { shared: 2 } }) }]));
    await expect(() => learningDigest(app, ago(24))).rejects.toThrow(/counts 键重复：shared/);
    install(fake([
      { id: "broken", title: "出错", description: "示例", build: () => { throw new Error("select secret from private_table"); } },
      { id: "bad-key", title: "错误 key", description: "示例", build: c => ({ ...empty("bad-key"), metrics: [c.metric("usage:other", "越界", 1, [])] }) },
    ]));
    const report = await insights(app, "owner", { compare: true });
    for (const id of ["broken", "bad-key"]) expect(report.sections.find(s => s.id === id)).toMatchObject({ error: "这部分暂时无法读取，请稍后重试。", metrics: [] });
    expect(JSON.stringify(report)).not.toContain("private_table");
    await expect(() => insightRecords(app, "owner", { compare: true }, "usage:other")).rejects.toThrow(/没有这项统计/);
  } finally { app.db.close(); }
});

it("无贡献者时板块逐字保持、七段文字与 counts 不变，插槽可原生加载", async () => {
  const app = await testApp();
  try {
    setModulesForTests(moduleList); syncModules({});
    const builtin = INSIGHT_SECTION_IDS.map(id => () => empty(id));
    expect(insightBuilders(builtin, () => { throw new Error("未用到"); }, () => [])).toEqual(builtin);
    const parts = LEARNING_DIGEST_PART_IDS.map(id => ({ id, text: id })); const counts = { memories: 2 };
    expect(appendDigestParts(app, ago(24), new Date().toISOString(), parts, counts)).toEqual(LEARNING_DIGEST_PART_IDS);
    expect(counts).toEqual({ memories: 2 });
    const report = await insights(app, "owner"); clearInsightsCache(app);
    expect(await insights(app, "owner")).toEqual({ ...report, generatedAt: expect.any(String) });
    expect(await exportInsights(app, "owner", {}, "md")).toContain("用了多少");
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", "await import('./src/loops/insights/slots.ts')"], { encoding: "utf8", windowsHide: true, timeout: 120000 });
    expect(child.status, child.error?.message ?? child.stderr).toBe(0);
  } finally { app.db.close(); }
}, 120000);

it("extend 登记的贡献和清单走同一路，关闭保留视图", async () => {
  const app = await testApp();
  try {
    extend("registeredsource", "insightSections", { id: "registered", title: "登记统计", description: "示例", build: () => empty("registered") });
    extend("registeredsource", "learningDigestParts", { id: "registered-part", build: () => ({ text: "登记摘要" }) });
    setModulesForTests([...moduleList, { id: "registeredsource", label: "登记模块" }]); syncModules({});
    expect((await insights(app, "owner")).sections.at(-1)?.id).toBe("registered");
    expect((await learningDigest(app, ago(24)))!.body).toBe("登记摘要");
    syncModules({ modules: { disabled: ["registeredsource"] } });
    expect((await insights(app, "owner")).sections.at(-1)).toMatchObject({ id: "registered", off: "registeredsource" });
    expect(await learningDigest(app, ago(24))).toBeNull();
  } finally { app.db.close(); }
});
