import { rmSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import YAML from "yaml";
import { testApp } from "../../helpers.ts";
import type { App } from "../../../src/core/app.ts";
import { run } from "../../../src/core/db.ts";
import { addressedAsk, answerAsk, createAsk, getAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { createRun, getRun } from "../../../src/kernel/agent/run/runs.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { saveFlow } from "../../../src/loops/flows/definitions.ts";
import { advance, attachFlows, flowStageCards, reportStage, startFlow } from "../../../src/loops/flows/engine.ts";
import { currentBlockers } from "../../../src/loops/flows/blocker-review.ts";
import { changeStage, getStage, itemFlow, stageLog } from "../../../src/loops/flows/store.ts";
import { flowEvidenceLinks, stageCardText, stageCardUi, type StageCard } from "../../../src/loops/flows/stages/card.ts";
import { askCard } from "../../../src/adapters/channels/lark/cards/lark-asks.ts";

vi.mock("../../../src/kernel/asks/decision.ts", async (original) => ({ ...await original<typeof import("../../../src/kernel/asks/decision.ts")>(), decisionReady: vi.fn(() => false), decide: vi.fn() }));
const apps: App[] = [];
const owner = { actor: "owner", userId: "owner" };
afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise((resolve) => setImmediate(resolve));
  for (const app of apps.splice(0)) { await app.events.emit("close"); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});

const plan = "先给出预览，得到确认后创建报警";
async function setup() {
  const app = await testApp(); apps.push(app);
  app.config.webUrl = "https://omem.example.test/";
  const item = await upsertItem(app, undefined, { title: "项目 A 报警整理", spaceId: "personal" }, "user");
  await saveFlow(app, YAML.stringify({ id: "alarms", name: "报警整理", stages: [{ id: "build", name: "建报警", by: { run: {} }, note: plan }] }), "user");
  await startFlow(app, item.id, "alarms", owner);
  const s = () => getStage(app, item.id, "build");
  const carrier = (await s()).by!;
  return { app, item, s, carrier, agent: { actor: "assistant", runId: carrier, userId: "owner" } };
}
// The real case: the carrier's note has its own headings, its own 依据, and the options were only text.
const note = ["三条报警已经建好，阈值和值班表对不上，要你定按哪个改。",
  "**现在**\n报警已建，阈值按旧文档填的。",
  "**问题**\n值班表写的是 5 分钟，旧文档写的是 10 分钟。",
  "**依据**\n[核对表](https://tenant.larkoffice.com/sheets/example)"].join("\n\n");
const choices = [
  { label: "只改阈值", detail: "按值班表改成 5 分钟，不动别的" },
  { label: "按推荐改并写表", detail: "改阈值，同时把核对结果写进表格", recommended: true },
  { label: "先不改", detail: "保持 10 分钟，等值班同学确认" },
];
const labels = (card: StageCard) => card.sections.map(s => s.label).filter(Boolean);

it("卡住时带做法：按钮就是这几个做法（推荐的在前），正文不重复小标题，不再显示原来的阶段说明", async () => {
  const { app, item, s, agent } = await setup();
  await reportStage(app, item.id, "build", { state: "blocked", note, waitingOn: "你选一个做法：只改阈值 / 按推荐改并写表 / 先不改", choices }, agent);
  expect(await s()).toMatchObject({ state: "blocked", waitingOn: "你选一个做法：只改阈值 / 按推荐改并写表 / 先不改" });
  expect((await s()).control.choices?.map(c => c.label)).toEqual(["按推荐改并写表", "只改阈值", "先不改"]);
  const ask = await getAsk(app, (await s()).askId!);
  expect(ask.options.map(o => o.label)).toEqual(["按推荐改并写表（推荐）", "只改阈值", "先不改", "先不处理"]);
  const card = ask.stageCard!;
  // The note as the carrier wrote it, without the host's "现在" around it; the host's links under another name.
  expect(card.sections[0]).toEqual({ label: "", text: note });
  expect(labels(card)).toEqual(["卡点", "原文与运行"]);
  const ask1 = card.sections.find(x => x.label === "卡点")!.text;
  expect(ask1.split("\n")[0]).toBe("选一个做法：");
  expect(ask1).toContain("- **按推荐改并写表（推荐）**：改阈值，同时把核对结果写进表格");
  expect(ask1).not.toContain("你选一个做法");
  const text = stageCardText(card);
  expect(text).not.toContain(plan);
  expect(text).not.toContain("建议的做法");
  for (const word of ["现在", "依据"]) expect(text.split(`**${word}**`).length - 1).toBe(1);
  const ui = JSON.stringify(stageCardUi(card));
  for (const word of ["现在", "依据"]) expect(ui.split(word).length - 1).toBe(1);
  const lark = JSON.stringify(await askCard(app, ask));
  for (const option of ask.options) expect(lark).toContain(option.label);
  expect(lark).not.toContain("让助手接着做");
  // The web reads the same buttons.
  const web = (await flowStageCards(app, item.id, "owner")).get("build")!;
  expect(web.options.map(o => o.label)).toEqual(ask.options.map(o => o.label));
  expect(web.sections).toEqual(card.sections);
});

it("点一个做法：这一段带着本人的选择重新开始，阶段记录里是本人的回答，旧的做法不再留在阶段上", async () => {
  const { app, item, s, carrier, agent } = await setup();
  await reportStage(app, item.id, "build", { state: "blocked", note, waitingOn: "本人", choices }, agent);
  await run(app.db, "update runs set status='done' where id=?", carrier);
  const ask = await getAsk(app, (await s()).askId!);
  await answerAsk(app, ask.id, { by: "owner", choice: ask.options.findIndex(o => o.label === "只改阈值") });
  expect((await getAsk(app, ask.id)).status).toBe("answered");
  expect(await s()).toMatchObject({ state: "doing", attempt: 2 });
  expect((await s()).control.choices).toBeUndefined();
  const task = (await getRun(app, (await s()).by!)).input.task as string;
  expect(task).toContain("本人选了「只改阈值」：按值班表改成 5 分钟，不动别的");
  expect(task).not.toContain("不替本人拍板");
  const said = (await stageLog(app, item.id)).find(l => l.actor === "owner" && l.note.includes("本人选了「只改阈值」"));
  expect(said).toBeTruthy();
});

it("带做法的卡上写字也能处理；按钮名里有符号也能对上", async () => {
  const { app, item, s, carrier, agent } = await setup();
  await reportStage(app, item.id, "build", { state: "blocked", note: "要你定阈值。", choices: [{ label: "5 分钟 (值班表)" }, { label: "10 分钟+告警" }] }, agent);
  await run(app.db, "update runs set status='done' where id=?", carrier);
  expect((await s()).waitingOn).toBe("本人选一个做法");
  const ask = await getAsk(app, (await s()).askId!);
  expect(ask.stageCard!.sections.find(x => x.label === "卡点")!.text).toBe("选一个做法（下面的按钮）");
  await answerAsk(app, ask.id, { by: "owner", choice: 1, text: "顺便通知小王" });
  const task = (await getRun(app, (await s()).by!)).input.task as string;
  expect(task).toContain("本人选了「10 分钟+告警」");
  expect(task).toContain("本人补充：顺便通知小王");
  expect(task).not.toContain("等：本人选一个做法");
});

it("没带做法的卡照旧：有“让助手接着做”；助手没写现状时才显示原来的阶段说明", async () => {
  const { app, item, s, agent } = await setup();
  await reportStage(app, item.id, "build", { state: "blocked", note: "报警平台登录过期了。", waitingOn: "本人重新登录" }, agent);
  let ask = await getAsk(app, (await s()).askId!);
  expect(ask.options.map(o => o.label)).toEqual(["让助手接着做", "我已处理，继续", "先不处理"]);
  expect(labels(ask.stageCard!)).toEqual(["现在", "卡点", "依据"]);
  expect(stageCardText(ask.stageCard!)).not.toContain(plan);
  await changeStage(app, item.id, "build", "blocked", { askId: null }, { actor: "host" }, "");
  await advance(app, item.id);
  ask = await getAsk(app, (await s()).askId!);
  expect(ask.stageCard!.sections).toContainEqual({ label: "建议的做法", text: plan });
});

it("做法只随等本人的卡住交，最多一个推荐，按钮名不重复也不和卡片自带的撞", async () => {
  const { app, item, agent } = await setup();
  const bad = async (report: Parameters<typeof reportStage>[3]) => expect(reportStage(app, item.id, "build", report, agent)).rejects.toThrow();
  await bad({ state: "done", note: "做完了", evidence: [agent.runId], choices });
  await bad({ state: "blocked", note: "要你定。", choices: [choices[0]], wait_for: agent.runId });
  await bad({ state: "blocked", note: "要你定。", choices: choices.map(c => ({ ...c, recommended: true })) });
  await bad({ state: "blocked", note: "要你定。", choices: [{ label: "先不处理" }, { label: "改" }] });
  await bad({ state: "blocked", note: "要你定。", choices: [{ label: "改" }, { label: "改" }] });
});

it("旧卡片里重复的标签在显示时也只出现一次", () => {
  const card: StageCard = { title: "「建报警」卡住了", itemTitle: "项目 A 报警整理", flowUrl: "https://omem.example.test/#/items/i1/flow", discussUrl: "https://omem.example.test/#/ask", textAction: "按这句话处理",
    sections: [{ label: "现在", text: note }, { label: "卡点", text: "你选一个做法" }, { label: "依据", text: "[看运行](https://omem.example.test/#/runs/r1)" }] };
  const text = stageCardText(card);
  for (const word of ["现在", "依据"]) expect(text.split(`**${word}**`).length - 1).toBe(1);
  expect(text).toContain("**原文与运行**");
  const ui = JSON.stringify(stageCardUi(card));
  expect(ui.split("现在").length - 1).toBe(1);
});

it("依据里的方案链到网页上有的方案页（#/design/<id>）", async () => {
  const app = await testApp(); apps.push(app);
  app.config.webUrl = "https://omem.example.test/";
  const links = flowEvidenceLinks(app, "item_a", ["design:dsg_a", "run:run_a"]);
  expect(links).toContain("[看方案](https://omem.example.test/#/design/dsg_a)");
  expect(links).not.toContain("#/designs/");
  expect(links).toContain("[看运行](https://omem.example.test/#/runs/run_a)");
});

it("一个具体动作也能直接交给助手，不用虚构第二种做法。需要打开的产物是卡片上的链接", async () => {
  const { app, item, s, agent, carrier } = await setup();
  const links = [{ label: "打开核对表", url: "https://tenant.larkoffice.com/sheets/example" }];
  await reportStage(app, item.id, "build", { state: "blocked", note, links, choices: [{ label: "只补缺失行", detail: "保持已有行不动" }] }, agent);
  const ask = await getAsk(app, (await s()).askId!);
  expect(ask.options.map(o => o.label)).toEqual(["只补缺失行", "先不处理"]);
  expect(ask.ui?.links?.[0]).toEqual({ text: links[0].label, url: links[0].url });
  expect((await flowStageCards(app, item.id, item.userId)).get("build")?.links).toEqual(links);
  await run(app.db, "update runs set status='done' where id=?", carrier);
  await answerAsk(app, ask.id, { by: item.userId, choice: 0 });
  expect((await getRun(app, (await s()).by!)).input.task).toContain("保持已有行不动");
});

it("只有产物链接时可以回查该地址，不能把点链接算作处理完成", async () => {
  const { app, item, s, agent, carrier } = await setup();
  const url = "https://tenant.larkoffice.com/sheets/items";
  await reportStage(app, item.id, "build", { state: "blocked", note, waitingOn: "你补表格", links: [{ label: "补录缺项", url }] }, agent);
  const ask = await getAsk(app, (await s()).askId!);
  expect(ask.options.map(o => o.label)).toEqual(["重新核对结果", "先不处理"]);
  expect(JSON.stringify(await askCard(app, ask))).toContain(url);
  await run(app.db, "update runs set status='done' where id=?", carrier);
  await answerAsk(app, ask.id, { by: item.userId, choice: 0 });
  expect(await s()).toMatchObject({ state: "doing", attempt: 2 });
  const task = (await getRun(app, (await s()).by!)).input.task;
  expect(task).toContain(url);
  expect(task).toContain("不要假设本人已经处理");
});

it("正式审批回到原申请，拒绝后不重做也不跳过", async () => {
  const { app, item, s, agent, carrier } = await setup();
  const ask = await createAsk(app, { runId: carrier, userId: item.userId, kind: "approval", question: "确认调整提醒时段？", tool: "upsert_item", args: {} });
  await reportStage(app, item.id, "build", { state: "blocked", note, wait_for: ask.id }, agent);
  const card = (await flowStageCards(app, item.id, item.userId)).get("build")!;
  expect(card).toMatchObject({ linked: true, options: [], askId: null });
  expect(card.links?.[0].url).toContain(`#/ui/${ask.id}`);
  expect(card.sections.some(part => part.text.includes("确认调整提醒时段"))).toBe(true);
  await run(app.db, "update runs set status='done' where id=?", carrier);
  await answerAsk(app, ask.id, { by: item.userId, approved: false });
  await advance(app, item.id);
  expect(await s()).toMatchObject({ state: "blocked", attempt: 1 });
  expect((await s()).control.waitFor).toBeUndefined();
  expect((await getAsk(app, (await s()).askId!)).options.map(o => o.label)).toEqual(["核对中止原因", "先不处理"]);
});

it("关联直接子运行和原提问，答复后继续等执行结果。结果到达只唤醒当前阶段一次", async () => {
  const { app, item, s, carrier, agent } = await setup();
  const child = await createRun(app, { kind: "agent", title: "核对清单", spaceId: item.spaceId, userId: item.userId, parentId: carrier, input: { itemId: item.id } });
  const ask = await createAsk(app, { runId: child.id, userId: item.userId, question: "选择需要核对的页签", options: [{ label: "订单" }, { label: "库存" }] });
  await reportStage(app, item.id, "build", { state: "blocked", note, waitingOn: "你确认页签", evidence: [`run:${child.id}`] }, agent);
  expect(await s()).toMatchObject({ askId: null, control: { waitFor: { run: child.id, carrier } } });
  const card = (await flowStageCards(app, item.id, item.userId)).get("build")!;
  expect(card.linked).toBe(true);
  expect(card.askId).toBe(ask.id);
  expect(card.options.map(o => o.label)).toEqual(["订单", "库存"]);
  expect(await currentBlockers(app, (await itemFlow(app, item.id))!, item.userId)).toEqual([]);
  expect((await listAsks(app, { status: "pending" })).map(x => x.id)).toEqual([ask.id]);
  await run(app.db, "update runs set status='done' where id=?", carrier);
  await answerAsk(app, ask.id, { by: item.userId, choice: 0 });
  await advance(app, item.id);
  expect(await s()).toMatchObject({ state: "doing", by: carrier, attempt: 1, askId: null, control: { waitFor: { run: child.id } } });
  expect((await flowStageCards(app, item.id, item.userId)).get("build")?.links).toEqual([]);
  attachFlows(app);
  await run(app.db, "update runs set status='done' where id=?", child.id);
  await app.emit({ type: "run", runId: child.id, status: "done" });
  await vi.waitFor(async () => expect((await s()).attempt).toBe(2));
  await advance(app, item.id);
  expect(await s()).toMatchObject({ state: "doing", attempt: 2 });
  expect((await s()).control.waitFor).toBeUndefined();
  const task = (await getRun(app, (await s()).by!)).input.task;
  expect(task).toContain(child.id);
  expect(task).toContain("不重复启动");
});

it("不能拿无关的运行或提问代替卡点，过期来源、其他人的提问不把操作给事项主人", async () => {
  const { app, item, s, carrier, agent } = await setup();
  const child = (parentId?: string, itemId = item.id) => createRun(app, { kind: "agent", title: "检查", spaceId: item.spaceId, userId: item.userId, parentId, input: { itemId } });
  const unrelated = await child(), other = await child(carrier, "different"), own = await child(carrier);
  const foreign = await createAsk(app, { runId: unrelated.id, userId: item.userId, question: "无关问题", options: [{ label: "回答" }] });
  const block = (wait_for: string) => reportStage(app, item.id, "build", { state: "blocked", note, wait_for }, agent);
  for (const key of [unrelated.id, other.id, foreign.id, "missing"]) await expect(block(key)).rejects.toThrow("只能等本阶段");
  const { createUser } = await import("../../../src/core/users.ts");
  await createUser(app, { id: "member-b", name: "小林" });
  const privateQuestion = await createAsk(app, { runId: own.id, userId: "member-b", question: "收件人私有内容", options: [{ label: "交实际答复" }] });
  await block(own.id);
  const card = (await flowStageCards(app, item.id, item.userId)).get("build")!;
  expect(card).toMatchObject({ linked: true, askId: null, options: [] });
  expect(JSON.stringify(card)).not.toContain(privateQuestion.id);
  expect(JSON.stringify(card)).not.toContain("收件人私有内容");
  await expect(addressedAsk(app, privateQuestion.id, item.userId)).rejects.toThrow("没有这个提问");
  expect((await getAsk(app, privateQuestion.id)).status).toBe("pending");
  expect((await s()).state).toBe("blocked");
  expect((await flowStageCards(app, item.id, "member-b")).size).toBe(0);
});

it("原阶段自己的问题答完后交回原答复，既不提示任务已经结束，也不把答案写到事项里", async () => {
  const { app, item, s, carrier, agent } = await setup();
  const original = await createAsk(app, { runId: carrier, userId: item.userId, question: "看哪个页签？", options: [{ label: "库存历史" }] });
  await reportStage(app, item.id, "build", { state: "blocked", note: "等你指定页签", wait_for: original.id }, agent);
  await run(app.db, "update runs set status='done' where id=?", carrier);
  attachFlows(app);
  await answerAsk(app, original.id, { by: item.userId, choice: 0 });
  await vi.waitFor(async () => expect((await s()).attempt).toBe(2));
  const answer = await getAsk(app, original.id);
  expect(answer.consumed).toBe(true);
  expect(answer.result ?? "").not.toContain("提问的任务已经结束");
  expect((await getRun(app, (await s()).by!)).input.task).toContain("库存历史");
  expect(JSON.stringify(await stageLog(app, item.id))).not.toContain("库存历史");
});

it("阶段发起工作后没交报告就结束，也能跟上唯一的原申请，不另问或另开一轮", async () => {
  const { app, item, s, carrier } = await setup();
  const job = await createRun(app, { kind: "agent", title: "核对清单", parentId: carrier, userId: item.userId, spaceId: item.spaceId });
  const request = await createAsk(app, { runId: job.id, userId: item.userId, question: "要看哪个仓库？", options: [{ label: "示例仓库" }] });
  await run(app.db, "update runs set status='done' where id=?", carrier);
  await advance(app, item.id);
  expect(await s()).toMatchObject({ state: "blocked", attempt: 1, control: { waitFor: { run: job.id } } });
  expect((await flowStageCards(app, item.id, item.userId)).get("build")?.askId).toBe(request.id);
  expect(await listAsks(app, { status: "pending" })).toHaveLength(1);
});

it("等待子运行时不按文字猜动作，子运行失败保留失败证据，不能算做完", async () => {
  const { app, item, s, carrier, agent } = await setup();
  const child = await createRun(app, { kind: "agent", title: "核对清单", spaceId: item.spaceId, userId: item.userId, parentId: carrier });
  await reportStage(app, item.id, "build", { state: "blocked", note: "运行未结束", wait_for: child.id }, agent);
  await run(app.db, "update runs set status='failed' where id in (?,?)", carrier, child.id);
  await advance(app, item.id);
  expect((await s()).state).toBe("blocked");
  expect((await s()).evidence).toContain(child.id);
  const a = await getAsk(app, (await s()).askId!);
  expect(a.options.map(o => o.label)).toEqual(["核对中止原因", "先不处理"]);
});
