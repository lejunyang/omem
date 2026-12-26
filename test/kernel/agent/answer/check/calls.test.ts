import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { callTool, registerTool, unregisterTools } from "../../../../../src/agents/tools.ts";
import type { App } from "../../../../../src/core/app.ts";
import { all, one, run, dbLater, dbTurn } from "../../../../../src/core/db.ts";
import { withOutputs } from "../../../../../src/kernel/agent/answer/check/running.ts";
import { pruneOutputChecks, runChecks } from "../../../../../src/kernel/agent/answer/check/store.ts";
import { saveAnswer } from "../../../../../src/kernel/agent/answer/files.ts";
import { addRunEvent, createRun, getRun, ResumeRunAt, setRunOutput, startWorker, stopWorker, __testHandlers, type RunContext } from "../../../../../src/kernel/agent/run/runs.ts";
import { answerAsk } from "../../../../../src/kernel/asks/asks.ts";
import { setDecisionFetchForTests } from "../../../../../src/kernel/asks/decision.ts";
import type { ToolContext } from "../../../../../src/kernel/tools/context.ts";
import { tools } from "../../../../../src/kernel/tools/registry.ts";
import { testApp } from "../../../../helpers.ts";
import { CONCLUSION, fakeDecisions, NO_CONCLUSION, noConclusion } from "./fake-decisions.ts";

// 假的决策模型：第一句以“【排查结论】”开头的算没写结论，带服务名的算外行读不懂。
const LONG = "【排查结论】14:05 触发退款接口错误率报警，经排查为下游支付通道超时所致，共 37 次，均已自动重试成功。";
const GOOD = "37 笔退款晚到账，已恢复，不用处理。\n\n支付通道超时了一阵子，这些退款系统已经自动补上，用户不用重新申请。";
const NEW_FACT = GOOD.replace("37 笔", "412 笔");

let app: App, sent: string[], abort: AbortController;
beforeEach(async () => {
  app = await testApp();
  sent = [];
  abort = new AbortController();
  fakeDecisions(app, (ask, material) => noConclusion(ask, material) || ask.includes("不读代码的人读得懂") && material.includes("RefundService"));
  saveAnswer(app, "templates", "brief", { name: "简报", first: "结论", checks: [CONCLUSION], check: "revise", body: "第一句写结论。" });
  saveAnswer(app, "templates", "report", { name: "周报", for: "document", first: "结论", checks: [CONCLUSION], check: "revise", body: "第一句写结论。" });
  const schema = z.object({ to: z.string(), text: z.string() });
  const at = { text: (a: { text: string }) => a.text, target: (a: { to: string }) => a.to };
  registerTool({ name: "demo_send", description: "发", schema, write: true, writes: { output: "demo-message", kind: "message", label: "演示消息", ...at },
    handler: (_ctx, a: { to: string; text: string }) => { if (a.to === "closed") throw new Error("群已经解散"); sent.push(a.text); return "已发送"; } });
  registerTool({ name: "demo_doc", description: "写", schema, write: true, writes: { output: "demo-doc", kind: "document", label: "演示文档", ...at },
    handler: (_ctx, a: { text: string }) => { sent.push(a.text); return "已写入"; } });
});
afterEach(() => {
  unregisterTools(["demo_send", "demo_doc"]);
  setDecisionFetchForTests(null);
  app.db.close();
  rmSync(app.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  return new Promise<void>(done => setImmediate(done));
});

/** 一次选了模板的运行；`style` 传 null 是没有选过的（写代码、整理记忆）。 */
async function start(style: Record<string, unknown> | null = { template: "brief", audiences: ["product-ops"], document: "report" }): Promise<RunContext> {
  const id = await dbTurn(async () => {
    const { id } = await createRun(app, { userId: "owner", kind: "agent", title: "看报警", spaceId: "personal", input: {} });
    await run(app.db, "update runs set status='running' where id=?", id);
    return id;
  });
  if (style) await setRunOutput(app, id, { answerStyle: style });
  return { app, run: await getRun(app, id), signal: abort.signal, event: (type, data) => dbLater(() => addRunEvent(app, id, type, data)), output: data => setRunOutput(app, id, data) };
}
const contextOf = (r: RunContext, more: Partial<ToolContext> = {}): ToolContext => ({ app, runId: r.run.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: "owner", ...more });
const send = (r: RunContext, text: string, to = "oc_1", more: Partial<ToolContext> = {}) => callTool(contextOf(r, more), "demo_send", { to, text });
const doc = (r: RunContext, text: string) => callTool(contextOf(r), "demo_doc", { to: "doc1", text });
const outcomes = async (r: RunContext) => (await runChecks(app, r.run.id)).map(c => c.outcome);
const events = async (r: RunContext) => (await all<{ data: string }>(app.db, "select data from run_events where run_id=? and type='status' order by seq", r.run.id)).map(e => (JSON.parse(e.data) as { text: string }).text);

describe("退回改一次", () => {
  it("没过的不写出去，说明是哪几条；改好再发只发出去一条", async () => {
    const r = await start();
    await withOutputs(r, async () => {
      const back = await send(r, LONG);
      expect(back).toEqual({ isError: true, text: `还没写出去，这几条没做到：\n1. ${NO_CONCLUSION}\n改好后用同样的目标（oc_1）再调一次 demo_send。` });
      expect(sent).toEqual([]);
      expect(await send(r, GOOD)).toMatchObject({ isError: false, text: "已发送" });
    });
    expect(sent).toEqual([GOOD]);
    expect(await runChecks(app, r.run.id)).toEqual([expect.objectContaining({
      output: "demo-message", target: "oc_1", template: "brief", audience: "product-ops", mode: "revise", outcome: "revised", text: LONG, revised: GOOD, revisedProblems: [], preferred: null,
      problems: [{ rule: "question", text: NO_CONCLUSION }],
    })]);
    expect(await events(r)).toEqual([expect.stringContaining("演示消息先没写出去，退回改一次")]);
  });

  it("写给几种人的：开头按第一种查，写给别人的那一段是折叠的，不算", async () => {
    const r = await start({ template: "brief", audiences: ["product-ops", "dev"] });
    await withOutputs(r, async () => {
      expect(await send(r, `${GOOD}\n\n**研发**\nPAY_TIMEOUT，见 RefundService。`)).toMatchObject({ isError: false });
      expect((await send(r, `RefundService 已恢复。${GOOD}`)).text).toContain("不读代码的人读得懂全文吗：没做到");
    });
    expect(await outcomes(r)).toEqual(["passed", "original"]);
  });

  it("再发的那一次不再拦，还没过也照样发", async () => {
    const r = await start(), still = LONG.replace("排查结论", "结论");
    await withOutputs(r, async () => { await send(r, LONG); expect((await send(r, still)).isError).toBe(false); });
    expect(sent).toEqual([still]);
    expect((await runChecks(app, r.run.id))[0].revisedProblems).toHaveLength(1);
  });

  it("退回后没有再发：运行结束时按原来的发出去；发给别处的不算改过的那一条", async () => {
    const r = await start();
    await withOutputs(r, async () => { await send(r, LONG); await send(r, GOOD, "oc_2"); });
    expect(sent).toEqual([GOOD, LONG]);
    expect(await outcomes(r)).toEqual(["original", "passed"]);
    expect((await events(r)).at(-1)).toBe("退回的演示消息没有再写，按原来的写出去了");
  });

  it("再发时漏写了目标：只有一条在等，就是改过的那一条，不会发出两条", async () => {
    const r = await start();
    await withOutputs(r, async () => { await send(r, LONG); await send(r, GOOD, ""); });
    expect([sent, await outcomes(r)]).toEqual([[GOOD], ["revised"]]);
    const two = await start();
    await withOutputs(two, async () => { await send(two, LONG); await send(two, LONG, "oc_2"); await send(two, GOOD, ""); });
    expect(await outcomes(two)).toEqual(["original", "original", "passed"]);
  });

  it("Agent 选择不说、运行被取消：不发；运行失败：照样把原来的发出去", async () => {
    const quiet = await start();
    await withOutputs(quiet, async () => { await send(quiet, LONG); await setRunOutput(app, quiet.run.id, { stayQuiet: "没有新情况" }); });
    expect([sent, await outcomes(quiet)]).toEqual([[], ["dropped"]]);
    const failed = await start();
    await expect(withOutputs(failed, async () => { await send(failed, LONG); throw new Error("后端断开"); })).rejects.toThrow("后端断开");
    expect([sent, await outcomes(failed)]).toEqual([[LONG], ["original"]]);
    const cancelled = await start();
    await expect(withOutputs(cancelled, async () => { await send(cancelled, LONG); abort.abort(); throw new Error("CANCELLED"); })).rejects.toThrow("CANCELLED");
    expect([sent, await outcomes(cancelled)]).toEqual([[LONG], ["dropped"]]);
  });

  it("原来的也没发成：记下没写出去和原因", async () => {
    const r = await start();
    await withOutputs(r, async () => { await send(r, LONG, "closed"); });
    expect(await outcomes(r)).toEqual(["lost"]);
    expect((await events(r)).at(-1)).toBe("退回的演示消息没有写出去：群已经解散");
  });

  it("服务重启过：接着跑的 Agent 自己再发就算改好；没再发的标明没写出去。重新排队的先留着", async () => {
    const r = await start();
    await expect(withOutputs(r, async () => { await send(r, LONG); throw new ResumeRunAt(Date.now() + 1000); })).rejects.toThrow(ResumeRunAt);
    expect(await outcomes(r)).toEqual(["returned"]);
    // 另一次运行的记录还在、内存里没有它原来的参数：和重启以后一样。
    const again = await start();
    await run(app.db, "update output_checks set run_id=?", again.run.id);
    await withOutputs(again, async () => {});
    expect([sent, await outcomes(again)]).toEqual([[], ["lost"]]);
    expect(await events(again)).toEqual(["退回的演示消息没有写出去：服务重启过，Agent 没有再写"]);
    await run(app.db, "update output_checks set outcome='returned'");
    await withOutputs(again, async () => { await send(again, GOOD); });
    expect([sent, await outcomes(again)]).toEqual([[GOOD], ["revised"]]);
  });

  it("一次运行最多退回三次，之后只记下来", async () => {
    const r = await start();
    await withOutputs(r, async () => {
      for (const to of ["a", "b", "c"]) expect((await send(r, LONG, to)).isError).toBe(true);
      expect(await send(r, LONG, "d")).toMatchObject({ isError: false, text: expect.stringContaining("写法上没做到这几条") });
    });
    expect(await outcomes(r)).toEqual(["original", "original", "original", "noted"]);
    expect(sent).toHaveLength(4);
  });

  it("真的跑一次运行：worker 结束它之前把原来的发出去", async () => {
    const before = __testHandlers.get("agent")!;
    __testHandlers.set("agent", async ctx => { await ctx.output({ answerStyle: { template: "brief", audiences: [] } }); await send(ctx, LONG); return { answer: "好了" }; });
    try {
      await startWorker(app);
      const { id } = await createRun(app, { userId: "owner", kind: "agent", title: "看报警", spaceId: "personal", input: {} });
      await expect.poll(async () => (await getRun(app, id)).status, { timeout: 15_000 }).toBe("done");
      expect(sent).toEqual([LONG]);
      expect((await runChecks(app, id))[0].outcome).toBe("original");
    } finally { stopWorker(); __testHandlers.set("agent", before); }
  });
});

describe("改后由宿主核对", () => {
  it("消息多出了原来没有、也没查到过的数字：发原来的", async () => {
    const r = await start();
    await withOutputs(r, async () => {
      await send(r, LONG);
      expect(await send(r, NEW_FACT)).toMatchObject({ isError: false, text: "改后的多出了原来没有、也没查到过的内容（412），改用原来那一版写：\n已发送" });
    });
    expect(sent).toEqual([LONG]);
    expect(await runChecks(app, r.run.id)).toEqual([expect.objectContaining({ outcome: "original", revised: NEW_FACT, revisedProblems: [{ rule: "facts", text: expect.stringContaining("412"), words: ["412"] }] })]);
  });

  it("数字和链接在这次查到的内容里有，就发改后的；Agent 自己写的参数不算查到", async () => {
    const r = await start(), link = "https://example.com/refund";
    await addRunEvent(app, r.run.id, "tool", { id: "t1", name: "search", status: "completed", input: { q: "999" }, output: `一共 412 笔，看板 ${link}` });
    await withOutputs(r, async () => {
      await send(r, LONG);
      await send(r, `${NEW_FACT}[看板](${link})`);
      await send(r, LONG, "oc_2");
      await send(r, GOOD.replace("37", "999"), "oc_2");
    });
    expect(sent).toEqual([`${NEW_FACT}[看板](${link})`, LONG]);
    expect(await outcomes(r)).toEqual(["revised", "original"]);
  });

  it("新写的时间和归并出来的条数不核对", async () => {
    const r = await start(), soon = `${GOOD}17:18 再看一次，分 12 类。`;
    await withOutputs(r, async () => { await send(r, LONG); await send(r, soon); });
    expect([sent, await outcomes(r)]).toEqual([[soon], ["revised"]]);
  });

  it("文档只记下来，不替换", async () => {
    const r = await start();
    await withOutputs(r, async () => { expect((await doc(r, LONG)).isError).toBe(true); await doc(r, NEW_FACT); });
    expect(sent).toEqual([NEW_FACT]);
    expect(await runChecks(app, r.run.id)).toEqual([expect.objectContaining({ output: "demo-doc", template: "report", outcome: "revised", revisedProblems: [expect.objectContaining({ rule: "facts" })] })]);
  });
});

describe("哪些不查", () => {
  it("没选模板的后台运行不查；给途径指定了模板才查，途径上能关掉", async () => {
    const r = await start(null);
    await withOutputs(r, async () => {
      expect((await send(r, LONG)).isError).toBe(false);
      app.config.answers.outputs = { "demo-message": { template: "brief" } };
      expect((await send(r, LONG)).isError).toBe(true);
      await send(r, GOOD);
      app.config.answers.outputs = { "demo-message": { template: "brief", mode: "off" } };
      expect((await send(r, LONG)).isError).toBe(false);
    });
    expect(await outcomes(r)).toEqual(["revised"]);
  });

  it("模板是“只记”的照常写出去，告诉 Agent 哪几条没做到；没有人替它补写的（请教、复看）也只记", async () => {
    const r = await start();
    expect(await send(r, LONG)).toMatchObject({ isError: false, text: expect.stringMatching(/^已发送\n\n（已经写出去了。写法上没做到这几条/) });
    app.config.answers.outputs = { "demo-message": { mode: "note" } };
    await withOutputs(r, async () => { expect((await send(r, LONG)).isError).toBe(false); });
    expect(sent).toHaveLength(2);
    expect(await outcomes(r)).toEqual(["noted", "noted"]);
  });

  it("发给本人的通知按本人那一种查，不按群里的人", async () => {
    const named = `RefundService 已恢复。${GOOD}`, r = await start({ template: "brief", audiences: ["product-ops"] });
    await withOutputs(r, async () => {
      expect((await send(r, named)).isError).toBe(true);
      expect((await callTool(contextOf(r), "notify", { title: "退款", body: named })).isError).toBe(false);
    });
    expect((await runChecks(app, r.run.id)).map(c => [c.output, c.audience, c.outcome])).toEqual([["demo-message", "product-ops", "original"], ["notify", "dev", "passed"]]);
  });

  it("影子运行、网页上本人的操作不查", async () => {
    const r = await start();
    await withOutputs(r, async () => {
      expect((await send(r, LONG, "oc_1", { shadow: { parentRunId: null } })).isError).toBe(false);
      expect(sent).toEqual([]);
      expect((await send(r, LONG, "oc_1", { actor: "user" })).isError).toBe(false);
    });
    expect([sent, await outcomes(r)]).toEqual([[LONG], []]);
  });

  it("要审批的先查再问：没过的不出卡片；批准以后的执行不再查，也不重复发", async () => {
    app.config.approvals.tools = ["demo_send"];
    app.config.approvals.waitSeconds = 0;
    const r = await start(), asks = () => all<{ id: string; args: string }>(app.db, "select id, args from asks where run_id=?", r.run.id);
    await withOutputs(r, async () => {
      expect((await send(r, LONG)).isError).toBe(true);
      expect(await asks()).toEqual([]);
      expect((await send(r, GOOD)).text).toContain("批准");
      expect(JSON.parse((await asks())[0].args)).toMatchObject({ text: GOOD });
    });
    expect([sent, await outcomes(r)]).toEqual([[], ["held"]]);
    app.config.answers.outputs = { "demo-message": { template: "report" } };
    await answerAsk(app, (await asks())[0].id, { approved: true, by: "owner" });
    expect([sent, await outcomes(r)]).toEqual([[GOOD], ["held"]]);
  });
});

it("内置的工具各自写明哪一段是给人看的", () => {
  const writes = (name: string) => tools.find(t => t.name === name)!.writes!;
  expect(["lark_send", "lark_card", "notify", "lark_doc_create", "lark_doc_update", "write_file", "save_note", "write_page"].map(name => [name, writes(name).output, writes(name).kind])).toEqual([
    ["lark_send", "lark-message", "message"], ["lark_card", "lark-message", "message"], ["notify", "notify", "message"], ["lark_doc_create", "lark-doc", "document"],
    ["lark_doc_update", "lark-doc", "document"], ["write_file", "work-file", "document"], ["save_note", "work-file", "document"], ["write_page", "wiki-page", "document"],
  ]);
  expect(writes("lark_send").text({ chat_id: "oc_1", markdown: "已恢复", title: "退款" })).toBe("# 退款\n\n已恢复");
  expect([writes("lark_send").target({ chat_id: "oc_1", reply_to: "om_1" }), writes("lark_card").target({ message_id: "om_2", chat_id: "oc_1" })]).toEqual(["om_1", "om_2"]);
  expect(writes("lark_card").text({ title: "退款", blocks: [{ markdown: "已恢复" }, { fields: [{ label: "影响", value: "37 笔" }] }, { buttons: [{ text: "知道了" }] }, { note: "小林在看" }] })).toBe("# 退款\n\n已恢复\n\n影响：37 笔\n\n小林在看");
  expect(writes("lark_card").text({ raw_card: { schema: "2.0", header: { title: { tag: "plain_text", content: "退款" } }, body: { elements: [{ tag: "markdown", content: "已恢复" }, { tag: "button", text: { tag: "plain_text", content: "知道了" } }] } } })).toBe("# 退款\n\n已恢复");
  expect([writes("notify").text({ title: "退款", body: "已恢复" }), writes("notify").text({ title: "退款", body: "已恢复", urgency: "urgent" })]).toEqual(["# 退款\n\n已恢复", ""]);
  expect([writes("write_file").text({ path: "报告/退款", content: "正文" }), writes("write_file").text({ path: "报告/退款", content: "正文", process: true }), writes("write_file").text({ path: "数据/查数/退款", content: "正文" })]).toEqual(["正文", "", ""]);
  expect(writes("lark_doc_update").target({ doc: "d", command: "append" })).toBe("d#append");
});

it("记录留 90 天", async () => {
  const r = await start();
  for (const days of [89, 91]) await run(app.db, "insert into output_checks(id,run_id,at,output,target,template,mode,text,problems,answers,outcome,ms) values(?,?,?,'answer','','brief','note','','[]','[]','passed',1)", `oc${days}`, r.run.id, new Date(Date.now() - days * 86400_000).toISOString());
  await pruneOutputChecks(app);
  expect(await one(app.db, "select count(*) n, min(id) id from output_checks")).toEqual({ n: 1, id: "oc89" });
});
