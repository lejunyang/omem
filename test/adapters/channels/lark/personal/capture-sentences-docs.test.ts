import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../../src/core/app.ts";
import { all, one } from "../../../../../src/core/db.ts";
import { createSpace } from "../../../../../src/core/spaces.ts";
import "../../../../../src/adapters/channels/lark/hooks/index.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { captureCalendar, captureMinutes, captureRecentDocs } from "../../../../../src/adapters/channels/lark/lark-personal.ts";
import { sayApplies } from "../../../../../src/adapters/channels/lark/personal/misjudged.ts";
import { goOn } from "../../../../../src/context/erasure/service.ts";
import { recover } from "../../../../../src/context/sources/filter/redo.ts";
import { checksOf } from "../../../../../src/kernel/identity/capture/checks.ts";
import { notKept, saveCaptureRule, type CaptureCondition } from "../../../../../src/kernel/identity/capture/rules.ts";
import { testApp, testLarkConfig } from "../../../../helpers.ts";
import { addFilter } from "../../../../context/sources/filter/fixture.ts";
import { fakeJudge } from "../../../../kernel/identity/capture/fake-judge.ts";

/** 一句话规则管文档、日程、妙记的时候（docs/v2/context/capture-privacy.md 3.2、3.4）。 */
const ORIGIN = "https://tenant.larkoffice.com";
let app: App;
let docs: Record<string, { title: string; text: string }>;
let events: { event_id: string; summary: string; description: string; start_time: string }[];
let minutes: Record<string, { title: string; summary: string }>;
let model: ReturnType<typeof fakeJudge>;

const url = (key: string) => `${ORIGIN}/docx/${key}`;
const at = (uri: string) => one<{ id: string; text: string; meta: string; visibility: string }>(app.db, "select id, text, meta, visibility from sources where uri = ? and deleted_at is null", uri);
const meta = async (uri: string) => JSON.parse((await at(uri))!.meta) as Record<string, unknown>;
const about = (says = "写着简历或薪资的"): CaptureCondition => ({ field: "about", op: "equals", value: says });
const later = (min: number) => vi.setSystemTime(Date.now() + min * 60_000);
const read = async () => { const touched = new Map<string, Set<string>>(); await captureRecentDocs(app, touched); return [...touched.values()].flatMap((s) => [...s]); };

beforeEach(async () => {
  app = await testApp();
  app.config.timezone = "Asia/Shanghai";
  const cfg = testLarkConfig(app);
  Object.assign(cfg, { appId: "cli_omem", ownerOpenId: "ou_owner" });
  cfg.capture = { ...cfg.capture, docLinkDepth: 0, docWikiChildren: 0 };
  await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  [docs, events, minutes] = [{}, [], {}];
  model = fakeJudge(app, (t) => (/简历|薪资/.test(t) ? 0.92 : /草案/.test(t) ? 0.5 : 0.02));
  setLarkCliForTests(async (args) => {
    if (args.includes("+agenda")) return { data: { events } };
    if (args[0] === "minutes" && args.includes("+search")) return { data: { items: Object.entries(minutes).map(([minute_token, m]) => ({ minute_token, title: m.title })) } };
    if (args[0] === "minutes") { const m = minutes[args[args.indexOf("--minute-tokens") + 1]]; return { data: { minutes: [{ title: m.title, artifacts: { summary: m.summary } }] } }; }
    if (args.includes("+search")) return { data: { has_more: false, results: Object.keys(docs).map((k) => ({ result_meta: { url: url(k) } })) } };
    if (args.includes("+fetch")) { const key = args[args.indexOf("--doc") + 1].split("/").at(-1)!, d = docs[key]; return { data: { document: { document_id: `doc_${key}`, revision_id: 1, content: `<title>${d.title}</title>\n${d.text}` } } }; }
    return { data: { items: [], results: [], messages: [], has_more: false } };
  });
});
afterEach(async () => { await goOn(app); model.stop(); vi.useRealTimers(); setLarkCliForTests(null); app.db.close(); });

it("文档只给标题和开头几千字；符合的不收，也不再反复读；固定条件不满足的不问", async () => {
  await saveCaptureRule(app, "owner", { name: "简历不收", conditions: { all: [{ field: "name", op: "contains", value: ["候选人", "方案"] }, about()] }, collect: "skip" });
  docs = { Resume: { title: "候选人小林", text: `薪资期望\n${"长".repeat(9000)}结尾` }, Plan: { title: "接口方案", text: "分三步做" }, Note: { title: "随手记", text: "薪资" } };
  const digested = await read();
  expect([await at(url("Resume")), (await at(url("Plan")))?.text, (await at(url("Note")))?.text]).toEqual([undefined, expect.stringContaining("分三步做"), expect.stringContaining("薪资")]);
  expect(digested.sort()).toEqual([(await at(url("Plan")))!.id, (await at(url("Note")))!.id].sort());
  expect(model.asked).toHaveLength(2);
  expect(model.asked.map((a) => a.read).join()).not.toMatch(/结尾|随手记/);
  expect(Math.max(...model.asked.map((a) => a.read.length))).toBeLessThan(4500);
  expect(await notKept(app, "owner", "lark", { limit: 9 })).toMatchObject([{ kind: "doc", target: url("Resume"), ruleName: "简历不收", sure: 0.92 }]);
  expect(JSON.stringify(await all(app.db, "select * from material_decisions"))).not.toContain("期望");
  await read();
  expect(model.asked).toHaveLength(2);
});

it("给谁看也能写一句话：限定文档，符合的仅私下、只存的不整理", async () => {
  await expect(() => saveCaptureRule(app, "owner", { name: "聊天也想", conditions: about(), scope: "private" })).rejects.toThrow("按整个会话算");
  await saveCaptureRule(app, "owner", { name: "简历仅私下", conditions: { all: [{ field: "kind", op: "equals", value: "doc" }, about()] }, scope: "private", collect: "store" });
  docs = { Resume: { title: "候选人", text: "薪资期望" }, Plan: { title: "接口方案", text: "分三步做" } };
  expect(await read()).toEqual([(await at(url("Plan")))!.id]);
  expect([(await at(url("Resume")))!.visibility, (await meta(url("Resume"))).captureScope, (await at(url("Plan")))!.visibility]).toEqual(["private", "private", "space"]);
  expect(model.asked).toHaveLength(2);
});

it("插件在它前面：插件不收的不再发给模型，打过码的只给打码以后的", async () => {
  const filter = addFilter(app, { check: (i) => (i.text.includes("别存") ? { keep: "skip" } : { redact: [...i.text.matchAll(/\d{5}/g)].map((m) => ({ start: m.index, end: m.index + 5, label: "金额" })) }) }, { on: "all", before: true });
  await saveCaptureRule(app, "owner", { name: "简历不收", conditions: about(), collect: "skip" });
  docs = { Skip: { title: "私事", text: "别存，简历" }, Pay: { title: "报销", text: "一共 30000 元" } };
  await read();
  expect(model.asked.map((a) => a.asked[0].text)).toEqual([expect.stringContaining("［已隐去：金额］")]);
  expect((await at(url("Pay")))?.text).toContain("［已隐去：金额］");
  filter.stop();
});

it("没响应：一小时里不收也不算读过；之后先收下、标着还没判过；恢复后补判，不收的删干净，别的去掉标记", async () => {
  await saveCaptureRule(app, "owner", { name: "简历不收", conditions: about(), collect: "skip" });
  docs = { Resume: { title: "候选人", text: "薪资期望写在这里" }, Plan: { title: "接口方案", text: "分三步做" } };
  model.down = true;
  await read();
  expect(await at(url("Plan"))).toBeUndefined();
  // 首次采集时检索进程按真实时间判断请求是否过期，从补判这一步再拨快时钟。
  vi.useFakeTimers({ toFake: ["Date"] });
  for (let i = 0; i < 7; i++) { later(10); await recover(app); }
  await read();
  expect([(await meta(url("Resume"))).scopeBy, (await meta(url("Plan"))).labels, (await meta(url("Plan"))).captureScope]).toEqual(["unjudged", ["还没判过"], "mine"]);
  const cv = (await at(url("Resume")))!.id;
  model.down = false;
  await recover(app);
  await goOn(app);
  expect(await at(url("Resume"))).toBeUndefined();
  for (const table of ["sources", "chunks", "material_decisions", "erasure_items"]) expect(JSON.stringify(await all(app.db, `select * from ${table}`)), table).not.toContain("薪资期望");
  expect(await one(app.db, "select deleted_at from sources where id = ?", cv)).toMatchObject({ deleted_at: expect.any(String) });
  expect([(await meta(url("Plan"))).scopeBy, (await meta(url("Plan"))).captureScope, (await meta(url("Plan"))).labels]).toEqual([undefined, undefined, undefined]);
  expect((await notKept(app, "owner", "lark", { limit: 9 })).map((r) => [r.target, r.sure])).toEqual([[url("Resume"), 0.92]]);
});

it("判断不了就先不收的文档，恢复后按地址重读补上；判错了的也这样读回来", async () => {
  const { id: rule } = await saveCaptureRule(app, "owner", { name: "简历不收", conditions: { ...about(), unsure: "hold" } as CaptureCondition, collect: "skip" });
  docs = { Draft: { title: "预算草案", text: "还在改" }, Resume: { title: "简历模板", text: "给大家用的模板" } };
  await read();
  expect((await notKept(app, "owner", "lark", { limit: 9 })).map((r) => [r.target, r.waits, r.sure]).sort()).toEqual([[url("Resume"), undefined, 0.92], [url("Draft"), "doubt", 0.5]].sort());
  for (const key of ["Draft", "Resume"]) await sayApplies(app, "owner", { kind: "doc", target: url(key), messageId: "", rule }, false);
  expect([(await at(url("Draft")))?.text, (await at(url("Resume")))?.text]).toEqual([expect.stringContaining("还在改"), expect.stringContaining("给大家用的模板")]);
  expect((await checksOf(app, "owner", { limit: 9 })).map((r) => r.checks[0].result)).toEqual(["take", "take"]);
});

it("日程和妙记：同样判；妙记没收的，说判错了会重新取回来", async () => {
  const { id: rule } = await saveCaptureRule(app, "owner", { name: "面试不收", conditions: about("在说面试的"), collect: "skip" });
  model.stop();
  model = fakeJudge(app, (t) => (t.includes("面试") ? 0.9 : 0.1));
  events = [{ event_id: "e1", summary: "面试小林", description: "", start_time: new Date(Date.now() + 24 * 3600_000).toISOString() }, { event_id: "e2", summary: "项目 A 周会", description: "", start_time: new Date(Date.now() + 25 * 3600_000).toISOString() }];
  minutes = { m1: { title: "面试复盘", summary: "都聊了" }, m2: { title: "项目 A 周会", summary: "排期" } };
  await captureCalendar(app, new Map());
  await captureMinutes(app, new Map());
  expect((await all<{ uri: string }>(app.db, "select uri from sources where kind in ('event', 'meeting') order by uri")).map((s) => s.uri)).toEqual(["lark:calendar:e2", "lark:minutes:m2"]);
  await sayApplies(app, "owner", { kind: "meeting", target: "lark:minutes:m1", messageId: "", rule }, false);
  expect((await at("lark:minutes:m1"))?.text).toContain("都聊了");
});
