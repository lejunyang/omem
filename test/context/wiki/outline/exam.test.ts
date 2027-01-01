/** 核对之前拿问题考页面（outline/exam.ts）：假角色交草稿和核对结论，假决策接口按页面里有没有“关键词”回答。 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../../../../src/main.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { getGeneration, pageChecks, reportText, saveDraft, settleWikiRun, startGeneration, writeAndVerify } from "../../../../src/context/wiki/verify.ts";
import { run } from "../../../../src/core/db.ts";
import { findSpace } from "../../../../src/core/spaces.ts";
import type { App } from "../../../../src/core/app.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { createRun, getRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { resetDecisionCooldownForTests, setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";
import { testApp } from "../../../helpers.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

/** 一次决策请求：给它看的材料和问了哪几个问题。页面里出现问题里「」括起来的词就算答得上。 */
type Asked = { material: string; questions: string[] };
let app: App, asked: Asked[], roles: { role: string; slot?: string; task: string }[], events: string[];
let bodies: string[];
/** 有值时，交回改的那一次用它替换全部问法。 */
let replacing: string[] | null;
const useModel = (target: App) => {
  target.config.ai.providers = [{ id: "d", kind: "openai", name: "测试决策", backends: [] }];
  target.config.ai.decision = { ...target.config.ai.decision, provider: "d", model: "" };
  setKey(target.home, "d", "test-key");
};
const writer = vi.fn();
function fakeRoles(gate?: "drop") {
  return vi.spyOn(runner, "runRole").mockImplementation(async (target, input) => {
    roles.push({ role: input.role, slot: input.hostSlot, task: input.task });
    const id = input.runId!;
    if (input.role === "wiki-writer") {
      writer();
      const { brief } = (await getRun(target, id)).input as { brief: { slug: string; title: string; kind: string } };
      await saveDraft(target, id, { slug: brief.slug, title: brief.title, kind: brief.kind, summary: "示例", body: bodies.length > 1 ? bodies.shift()! : bodies[0], ...(replacing && input.hostSlot === "wiki/exam" ? { asks: replacing, replaceAsks: true } : { asks: ["交稿自带的问法是什么"] }) });
    }
    if (input.role === "wiki-gate") await setRunOutput(target, id, { gates: { [((await getRun(target, id)).input as { brief: { slug: string } }).brief.slug]: { verdict: gate, reason: "不该有", quote: "示例" } } });
    if (input.role === "wiki-checker") await setRunOutput(target, id, { pageCheck: { findings: [], summary: "已核对" } });
    return { text: "写好了", stopReason: "end_turn", agent: "fake", profileId: "fake", ai: { profile: "fake" } } as never;
  });
}

beforeEach(async () => {
  app = await testApp();
  asked = []; roles = []; events = []; bodies = []; replacing = null;
  useModel(app);
  setDecisionFetchForTests(async (_url, init) => {
    const { input, questions } = JSON.parse(String(init!.body)) as { input: string; questions: { name: string; instructions: string; choices: { value: string; description: string }[] }[] };
    asked.push({ material: input, questions: questions.map((q) => q.instructions) });
    return Response.json({ answers: questions.map((q) => {
      const choice = input.includes(/「(.+?)」/.exec(q.instructions)![1]) ? "yes" : "no";
      return { name: q.name, type: "choice", choice, probabilities: [{ value: choice, probability: 0.95 }] };
    }) });
  });
  fakeRoles();
});
afterEach(async () => {
  vi.restoreAllMocks(); writer.mockClear(); setDecisionFetchForTests(null); resetDecisionCooldownForTests();
  app.db.close();
  await new Promise<void>((r) => setImmediate(r));
});

const brief = (more = {}) => ({ slug: "guide/refund", title: "退款多久到账", kind: "guide", question: "「三天」能到吗", asks: ["去哪查「渠道单号」"], outline: "照模板", entry_points: [], ...more });
const writeRun = (more = {}, input = {}) => createRun(app, { userId: "owner", kind: "wiki-write", spaceId: "personal", title: "写示例页", input: { brief: brief(more), ...input } });
const work = async (id: string, target = app, signal = new AbortController().signal) => {
  await run(target.db, "update runs set status = 'running' where id = ?", id);
  const output = await writeAndVerify({ app: target, run: await getRun(target, id), signal, event: (_t: string, d: { text?: string }) => void events.push(d.text ?? ""), output: (d: Record<string, unknown>) => setRunOutput(target, id, d) } as never);
  await run(target.db, "update runs set status = 'done', output = ? where id = ?", JSON.stringify({ ...(await getRun(target, id)).output, ...(output as object) }), id);
  return getRun(target, id);
};
const slots = () => roles.map((r) => r.slot);
const record = async () => (await pageChecks(app, "personal", "guide/refund"))[0];

it("都答得上：不多写一轮；问题取规划和页面现有的问法，开头单独考第一个，链接地址不给看", async () => {
  await writePage(app, "personal", "guide/other", { meta: { title: "渠道单号", kind: "guide" }, body: "打开交易详情可以查到单号。" }, { commit: false });
  await writePage(app, "personal", "guide/refund", { meta: { title: "退款多久到账", summary: "示例", kind: "guide", asks: ["原来问过的「三天」问题"] }, body: "旧的示例正文。" }, { actor: "user" });
  await upsertSource(app, { spaceId: "personal", kind: "note", uri: "abc", title: "到账依据", text: "到账\n三天" });
  bodies = ["[到账](src:abc#L1-L2)三天，见 [[guide/other|渠道单号]]。\n\n## 细节\n\n后面的内容。"];
  await work((await writeRun()).id);
  expect(slots()).toEqual(["wiki/initial", "wiki/check/1/1"]);
  expect(roles[0].task).toContain("第一个问题在开头两三句就要答上");
  expect(asked).toHaveLength(2);
  expect(asked[0].questions).toEqual([
    "只读上面的内容，能答出这个问题吗：“「三天」能到吗”",
    "只读上面的内容，能答出这个问题吗：“去哪查「渠道单号」”",
    "只读上面的内容，能答出这个问题吗：“原来问过的「三天」问题”",
  ]);
  expect(asked[0].material).toBe("# 退款多久到账\n\n到账三天，见 渠道单号。\n\n## 细节\n\n后面的内容。");
  expect(asked[1]).toEqual({ material: "# 退款多久到账\n\n到账三天，见 渠道单号。\n\n", questions: [asked[0].questions[0]] });
  expect((await record()).exam).toEqual({ asked: 3, missed: [], left: [], head: true });
});

it("答不上的交回写作者改一次，只再考那几题；改好了记下补了几个", async () => {
  bodies = ["## 到账\n\n到账三天。", "到账三天，查渠道单号。"];
  const r = await writeRun();
  await startGeneration(app, { spaceId: "personal", userId: "owner", writes: [{ slug: "guide/refund", title: "退款多久到账", runId: r.id }] });
  const done = await work(r.id);
  expect(slots()).toEqual(["wiki/initial", "wiki/exam", "wiki/check/1/1"]);
  expect(roles[1].task).toContain("1. 去哪查「渠道单号」");
  expect(roles[1].task).toContain("不要在页尾加一节问答");
  expect(roles[1].task).toContain("开头没答上第一个问题“「三天」能到吗”");
  expect(asked.at(-1)).toMatchObject({ material: "# 退款多久到账\n\n到账三天，查渠道单号。", questions: ["只读上面的内容，能答出这个问题吗：“去哪查「渠道单号」”"] });
  expect((await record()).exam).toEqual({ asked: 2, missed: ["去哪查「渠道单号」"], left: [], head: false });
  await settleWikiRun(app, done);
  const g = (await getGeneration(app, (done.input as { generation: string }).generation))!;
  expect(reportText(g, g.report!)).toContain("发布前拿 2 个问题考了页面：第一次有 1 个答不上，改后还有 0 个答不上。");
});

it("改完还答不上：只改这一次，照常核对发布并记下", async () => {
  bodies = ["到账三天。"];
  const done = await work((await writeRun()).id);
  expect(slots()).toEqual(["wiki/initial", "wiki/exam", "wiki/check/1/1"]);
  expect(roles[1].task).not.toContain("开头没答上");
  expect(done.output).toMatchObject({ published: true, check: "passed", rounds: 1 });
  expect((await record()).exam).toEqual({ asked: 2, missed: ["去哪查「渠道单号」"], left: ["去哪查「渠道单号」"], head: true });
});

it("内容已经挪走的旧问法：写作者去掉以后不再考；计划里的问题去不掉", async () => {
  await writePage(app, "personal", "guide/refund", { meta: { title: "退款多久到账", summary: "示例", kind: "guide", asks: ["怎么开「发票」"] }, body: "旧的示例正文。" }, { actor: "user" });
  bodies = ["到账三天。"];
  replacing = ["到账要几天"];
  await work((await writeRun()).id);
  expect(roles[1].task).toContain("replace_asks=true");
  expect(asked.at(-1)!.questions).toEqual(["只读上面的内容，能答出这个问题吗：“去哪查「渠道单号」”"]);
  expect((await record()).exam).toEqual({ asked: 3, missed: ["去哪查「渠道单号」", "怎么开「发票」"], left: ["去哪查「渠道单号」"], head: true });
});

it("已有的页只差开头：不交回去改，只记下；新页只差开头要改", async () => {
  bodies = ["## 细节\n\n三天，查渠道单号。"];
  await writePage(app, "personal", "guide/refund", { meta: { title: "退款多久到账", summary: "示例", kind: "guide" }, body: "旧的示例正文。" }, { actor: "user" });
  await work((await writeRun()).id);
  expect(slots()).toEqual(["wiki/initial", "wiki/check/1/1"]);
  expect((await record()).exam).toEqual({ asked: 2, missed: [], left: [], head: false });
  roles = [];
  await work((await writeRun({ slug: "guide/new" })).id);
  expect(slots()).toEqual(["wiki/initial", "wiki/exam", "wiki/check/1/1"]);
  expect(roles[1].task).toContain("开头没答上第一个问题");
  expect(roles[1].task).not.toContain("只读页面答不出这些问题");
});

it("决策模型没配或出错：跳过，照常核对", async () => {
  bodies = ["示例正文。"];
  app.config.ai.decision = { ...app.config.ai.decision, provider: "" };
  await work((await writeRun()).id);
  expect(roles[0].task).not.toContain("开头两三句");
  expect(asked).toEqual([]);
  useModel(app);
  setDecisionFetchForTests(async () => new Response("坏了", { status: 500 }));
  await work((await writeRun()).id);
  expect(slots()).toEqual(["wiki/initial", "wiki/check/1/1", "wiki/initial", "wiki/check/1/1"]);
  expect(await record()).toMatchObject({ status: "passed" });
  expect((await record()).exam).toBeUndefined();
  expect(events.some((t) => t.startsWith("这次没能考页面，照常核对"))).toBe(true);
});

it("目录说明页、案例、重写被删依据的运行和关了核对的空间不考", async () => {
  bodies = ["示例正文。"];
  for (const id of [await writeRun({ slug: "guide/index", kind: "index" }), await writeRun({ slug: "cases/one", kind: "case" }), await writeRun({ slug: "guide/erased" }, { erased: ["m1"] })]) await work(id.id);
  await run(app.db, "update spaces set settings = ? where id = ?", JSON.stringify({ ...(await findSpace(app, "personal"))!.settings as object, wikiVerify: false }), "personal");
  await writePage(app, "personal", "guide/off", { meta: { title: "示例页", summary: "示例", kind: "guide" }, body: "示例正文。" }, { actor: "user" });
  await work((await writeRun({ slug: "guide/off" })).id);
  expect(asked).toEqual([]);
  expect(writer).toHaveBeenCalledTimes(4);
  expect(roles.some((r) => r.task.includes("开头两三句"))).toBe(false);
});

it("判了不单独成页的不考", async () => {
  vi.restoreAllMocks();
  fakeRoles("drop");
  bodies = ["示例正文。"];
  const done = await work((await writeRun({}, { gate: true })).id);
  expect(done.output).toMatchObject({ published: false });
  expect(asked).toEqual([]);
});

it("改完之后被打断，重启接着跑不重复考、不重复改，发布改过的那一版", async () => {
  bodies = ["到账三天。", "到账三天，查渠道单号。"];
  const r = await writeRun(), controller = new AbortController();
  vi.restoreAllMocks();
  const spy = fakeRoles();
  const normal = spy.getMockImplementation()!;
  spy.mockImplementation(async (target, input) => {
    if (input.role !== "wiki-checker") return normal(target, input);
    controller.abort();
    throw new Error("CANCELLED");
  });
  await expect(work(r.id, app, controller.signal)).rejects.toThrow("CANCELLED");
  const next = await testApp(app.home);
  useModel(next);
  asked = []; roles = [];
  spy.mockImplementation(normal);
  try {
    await work(r.id, next);
    expect(slots()).toEqual(["wiki/check/1/1"]);
    expect(asked).toEqual([]);
    expect(roles[0].task).toContain("到账三天，查渠道单号。");
    expect((await pageChecks(next, "personal", "guide/refund"))[0].exam).toMatchObject({ missed: ["去哪查「渠道单号」"], left: [] });
  } finally { next.db.close(); }
});
