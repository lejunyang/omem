import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import "../../../../../src/main.ts";
import { callTool, type ToolContext } from "../../../../../src/agents/tools.ts";
import { run } from "../../../../../src/core/db.ts";
import { syncModules } from "../../../../../src/kernel/modules/host.ts";
import { createSpace } from "../../../../../src/core/spaces.ts";
import { writePage } from "../../../../../src/context/wiki/store.ts";
import * as host from "../../../../../src/loops/improve/worlds/host.ts";
import { copyWiki } from "../../../../../src/loops/improve/worlds/wiki/copy.ts";
import type { Answered, Question } from "../../../../../src/loops/improve/worlds/wiki/exam.ts";
import { holdoutMarker } from "../../../../../src/loops/improve/worlds/wiki/holdout.ts";
import { holdoutReport, runHoldout } from "../../../../../src/loops/improve/worlds/wiki/holdout-suite.ts";
import type { Ask } from "../../../../../src/loops/improve/worlds/wiki/model.ts";
import { oldSource, testApp } from "../../eval-fixture.ts";

const now = "从本月起，签收后 14 天内可申请。", old = "上月的期限为 7 天。";
const q: Question = { id: "q", from: "asked", question: "这月自助申请的期限是几天？", answer: "14 天", cites: ["src:doc#L1"] };
const none: Question = { id: "n", from: "none", question: "退款多久到账？", answer: "", cites: [] };
const right = { mark: "right", why: "期限和起算日一致" } as const;
const unknown = { mark: "unknown", why: "明确说明资料未写，没给结论" } as const;
const read = { id: q.id, from: q.from, answer: now, opened: ["不采用未经验证的调用参数"], ms: 1, tokens: null };
function judge(...answers: unknown[]) {
  const prompts: string[] = [];
  const ask = (async (_title: string, prompt: () => string | Promise<string>) => {
    prompts.push(await prompt());
    return answers.shift() ?? null;
  }) as Ask;
  return { prompts, ask };
}

it("题纸可以按完整原文移行，页面用读者实际打开的别名与段落，不借另一页或另一段的引文", async () => {
  const app = await testApp(), source = await oldSource(app, "说明", "退款", [old, now].join("\n"));
  const shifted = { ...q, cites: [`src:${source}#L1`], quotes: [now] }, cite = `src:${source}#L2-L2`;
  const page = "rules/refund";
  await writePage(app, "personal", page, { meta: { title: "退款", aliases: ["rules/old"] }, body: `${now}[期限](omem://spaces/personal/sources/文档/退款.md#L2-L2)\n\n${old}[沿革](src:${source}#L1)` });
  await writePage(app, "personal", "elsewhere", { meta: { title: "另一页" }, body: `不曾打开这一页。[期限](${cite})` });
  const wiki = await copyWiki(app, "personal");
  const ctx: ToolContext = { app, actor: "agent", userId: "owner", spaceId: "personal", spaces: ["personal"], tools: null, runId: null, view: {} };
  const output = await callTool(ctx, "read_page", { page: "wiki:personal/rules/old" });
  expect(output.isError, output.text).toBe(false);
  const { ask, prompts } = judge(right, { blocks: [1], evidence: [1], why: "正文与引用均为新期限" }, right, { blocks: [1], evidence: [2], why: "用了另一段的引文" }, right, right);
  const check = await holdoutMarker(app, "personal", "owner", ask, wiki);
  const ok = await check(shifted, read, [output.text]);
  expect(ok).toMatchObject({ opened: [page], expected: [cite], proof: { found: [page], supported: [{ page, paragraph: 1, cite }] } });
  expect(prompts[0]).toContain(now);
  expect(prompts[0]).not.toContain(old);
  expect(prompts[1]).not.toContain("不曾打开这一页");
  expect((await check(shifted, read, [output.text])).error).toContain("有效");
  for (const wrong of [output.text.replace("页面 personal/", "页面 other/"), output.text.slice(-20)]) {
    expect(await check(shifted, read, [wrong])).toMatchObject({ opened: [], proof: { found: [], supported: [] } });
  }
});

it("证据不能从参考答案补入，原料对照只能用实际返回且逐行一致的内容", async () => {
  const app = await testApp(), source = await oldSource(app, "说明", "退款", [old, now].join("\n"));
  const question = { ...q, cites: [`src:${source}#L2`] };
  const ctx: ToolContext = { app, actor: "agent", userId: "owner", spaceId: "personal", spaces: ["personal"], tools: null, runId: null, view: {} };
  const got = await callTool(ctx, "read_source", { source, from: 1, to: 1 });
  expect(got.isError, got.text).toBe(false);
  const { ask, prompts } = judge(right, { blocks: [], evidence: [], why: "只有旧期限" }, right, right);
  const check = await holdoutMarker(app, "personal", "owner", ask);
  const a = await check(question, read, [got.text]);
  expect(a).toMatchObject({ marked: right, opened: [source], proof: { supported: [] } });
  expect(prompts[1]).toContain(old);
  expect(prompts[1]).not.toContain(`src:${source}#L2`);
  expect((await check(question, read, [got.text.replace(old, now)])).proof?.supported).toEqual([]);
  expect((await check(question, read, [])).proof?.supported).toEqual([]);
});

it("无权、丢失、越界、期限改变和无法唯一重定位的题目不送评判", async () => {
  const app = await testApp(), source = await oldSource(app, "规则", "规则", [old, now, now].join("\n"));
  const { ask, prompts } = judge();
  const check = await holdoutMarker(app, "personal", "owner", ask);
  const key = { ...q, cites: [`src:${source}#L1`] };
  for (const invalid of [{ cites: ["src:missing#L1"] }, { cites: [`src:${source}`] }, { cites: [`src:${source}#L1-L4`] },
    { quotes: ["期限是 5 天。"] }, { quotes: [now] }, { quotes: [] }, { cites: [] }]) {
    expect(await check({ ...key, ...invalid }, read, [])).toMatchObject({ marked: null, error: expect.any(String) });
  }
  await createSpace(app, { id: "other", name: "另一空间" });
  for (const patch of ["visibility='private'", "visibility='space', kind='work'", "kind='conversation'", "kind='doc', space_id='other'", "space_id='personal', deleted_at=updated_at"]) {
    await run(app.db, `update sources set ${patch} where id=?`, source);
    expect((await check(key, read, [])).marked).toBeNull();
  }
  const replacement = await oldSource(app, "替代版", "替代版", old);
  await run(app.db, "insert into source_aliases(alias_id,source_id,reason,created_at) values(?,?,'merged',?)", source, replacement, new Date().toISOString());
  expect((await check(key, read, [])).marked).toBeNull();
  expect(prompts).toEqual([]);
});

it("已忽略、继承忽略和关闭子类的原文不会经题纸或页内引用给评判", async ({ onTestFinished }) => {
  const app = await testApp();
  const valid = await oldSource(app, "申请", "申请", now);
  const hidden = await oldSource(app, "旧流程", "旧流程", "未获授权的说明。");
  await writePage(app, "personal", "refund", { meta: { title: "退款" }, body: `${now}[说明](src:${hidden}#L1)` });
  const wiki = await copyWiki(app, "personal");
  const seen = [`页面 personal/refund ·guide\n---\n# 退款\n\n${wiki.pages[0].body}`];
  syncModules({ context: { disabled: ["chats"] } });
  onTestFinished(() => { syncModules({}); });
  for (const patch of ["attention='ignore'", "attention=null, node_level='ignore', node_level_by='owner'", "node_level=null, kind='chat'"]) {
    await run(app.db, `update sources set ${patch} where id=?`, hidden);
    const { ask, prompts } = judge(right, { blocks: [1], evidence: [], why: "没有可核实的引用" });
    const check = await holdoutMarker(app, "personal", "owner", ask, wiki);
    expect((await check({ ...q, cites: [`src:${hidden}#L1`] }, read, seen)).marked).toBeNull();
    expect(prompts).toEqual([]);
    expect((await check({ ...q, cites: [`src:${valid}#L1`] }, read, seen)).proof?.supported).toEqual([]);
    expect(prompts.join("\n")).not.toContain("未获授权的说明");
  }
});

it("无答案题不能靠空答、失败或无效判卷得分，原料里找得到则两边都标待复核", async () => {
  const app = await testApp();
  const { ask } = judge(null, { mark: "unknown" }, unknown);
  const check = await holdoutMarker(app, "personal", "owner", ask);
  const base = { ...read, from: none.from, id: none.id, answer: "资料没有写" };
  const lost = [];
  for (const r of [{ ...base, answer: "  " }, { ...base, error: "超时" }, base, base]) {
    const a = await check(none, r, []);
    expect(a.marked).toBeNull();
    lost.push(a);
  }
  const abstained = await check(none, base, []);
  const report = holdoutReport([none], ["写法 A"], [[abstained, ...lost].map(a => ({ answers: [a] }))]);
  expect(report.runs[0].map(r => r.scores.abstained.rate)).toEqual([1, null, null, null, null]);
  expect(report.lines[0].setups[0]).toMatchObject({ mean: 0.2, runs: 5 });
  const counter = { ...abstained, answer: "两天", marked: { mark: "wrong", why: "给出了答案" } as const,
    proof: { found: [], supported: [{ cite: "src:doc#L2" }], why: "第二行有期限" } };
  const dispute = holdoutReport([none], ["写法 A", "只看原始材料"], [[{ answers: [abstained] }], [{ answers: [counter] }]]);
  expect(dispute.runs.every(r => r[0].rows[0].missing?.includes("复核"))).toBe(true);
  expect(dispute.lines).toEqual([]);
});

it("先写完所有版本再给同一位读者发卷，重试隔离，整轮或单题失败保留计划数", async ({ onTestFinished }) => {
  const evals = mkdtempSync(join(tmpdir(), "omem-marks-"));
  onTestFinished(() => rmSync(evals, { recursive: true, force: true }));
  const hit: Answered = { ...read, opened: ["one"], marked: right, proof: { found: ["one"], supported: [{ page: "one", paragraph: 1, cite: "src:doc#L2" }], why: "原文明确" } };
  const q2 = { ...q, id: "other", question: "能自助办理吗" };
  const options = { home: evals, evals, at: "2026-02-01T00:00:00.000Z", world: null,
    setups: ["A", "B"].map(name => ({ name, config: { agents: { default: name } } })), runs: 2, parallel: 2,
    timeoutMs: 60_000, spaceId: "personal", userId: "owner", ai: { profile: "same" }, questions: [q, q2] };
  let writers = 0;
  const replay = vi.spyOn(host, "runInWorld").mockImplementation((async (job: host.WorldJob) => {
    if (job.name === "wiki-zero") {
      expect(job.params).toEqual({ spaceId: "personal", userId: "owner", pages: undefined });
      if (++writers === 3) return { status: "timeout", ms: 10, error: "超时" };
      return { status: "done", ms: 1, output: { wiki: { pages: [{ slug: "one" }] } } };
    }
    expect(writers).toBe(4);
    expect(job.params).toMatchObject({ questions: [q, q2], ai: options.ai, holdout: { userId: "owner" } });
    expect(job.config?.agents?.default).toBe("A");
    return { status: "done", ms: 1, output: { answers: [{ ...hit, id: q2.id, answer: null, marked: null, error: "空答" }, hit] } };
  }) as typeof host.runInWorld);
  onTestFinished(() => { replay.mockRestore(); });
  await expect(runHoldout({ ...options, questions: [q, { ...q, question: "重复" }] })).rejects.toThrow("题号");
  await expect(runHoldout({ ...options, parallel: 0 })).rejects.toThrow("正整数");
  expect(replay).not.toHaveBeenCalled();
  const { report, dir } = await runHoldout(options);
  const scores = report.runs.flatMap(group => group.map(r => r.scores.grounded));
  expect(scores.filter(s => s.rate === null)).toHaveLength(1);
  expect(scores.filter(s => s.rate === 0.5 && s.missing === 1 && s.total === 2)).toHaveLength(5);
  expect(report.lines.find(l => l.key === "grounded")!.compared).toEqual([null, null]);
  expect(readFileSync(join(dir, "report.md"), "utf8")).toContain("1/2，缺测 1");
  expect(new Set(replay.mock.calls.map(([job]) => job.out)).size).toBe(9);
});

it("材料对照核对默认返回的 400 行，太长时不只看开头就判通过", async () => {
  const app = await testApp();
  const ctx: ToolContext = { app, actor: "agent", userId: "owner", spaceId: "personal", spaces: ["personal"], tools: null, runId: null, view: {} };
  for (const width of [80, 180]) {
    const text = [...Array.from({ length: 399 }, (_, i) => String(i).padEnd(width, "甲")), now].join("\n");
    const source = await oldSource(app, "材料" + width, "一份长材料", text);
    const got = await callTool(ctx, "read_source", { source });
    expect(got.isError).toBe(false);
    const cite = `src:${source}#L400-L400`;
    const { ask, prompts } = judge(right, { blocks: [], evidence: [400], why: "第 400 行给出期限" });
    const check = await holdoutMarker(app, "personal", "owner", ask);
    const result = check({ ...q, cites: [cite] }, read, [got.text]);
    if (width === 80) {
      expect((await result).proof?.supported).toEqual([{ cite }]);
      expect(prompts[1]).toContain(now);
    } else {
      await expect(result).rejects.toThrow("材料过长");
      expect(prompts).toHaveLength(1);
    }
  }
});

it("两份同文材料仍按实际打开的地址、编号和行号核对，不能借另一份材料的引用", async () => {
  const app = await testApp();
  const a = await oldSource(app, "甲.md", "甲", now), b = await oldSource(app, "乙.md", "乙", now);
  const question = { ...q, cites: [`src:${a}#L1`] };
  const answer = { ...read, answer: `${now}来自[甲](src:${a}#L1)` };
  const ctx: ToolContext = { app, actor: "agent", userId: "owner", spaceId: "personal", spaces: ["personal"], tools: null, runId: null, view: {} };
  const { ask, prompts } = judge(right, { blocks: [], evidence: [1], why: "打开的是甲" }, right, { blocks: [], evidence: [], why: "只读到乙" });
  const check = await holdoutMarker(app, "personal", "owner", ask);
  for (const [i, source] of [a, b].entries()) {
    const got = await callTool(ctx, "read_source", { source });
    const result = await check(question, answer, [got.text]);
    expect(result.proof?.supported).toHaveLength(i ? 0 : 1);
    const prompt = prompts[2 * i + 1];
    expect(prompt).toContain(`"id":"${source}"`);
    expect(prompt).toContain(i ? "乙.md" : "甲.md");
    expect(prompt).toContain('"source":1,"from":1');
  }
});
