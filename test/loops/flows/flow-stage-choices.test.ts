import { rmSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import YAML from "yaml";
import { testApp } from "../../helpers.ts";
import type { App } from "../../../src/core/app.ts";
import { run } from "../../../src/core/db.ts";
import { answerAsk, getAsk } from "../../../src/kernel/asks/asks.ts";
import { getRun } from "../../../src/kernel/agent/run/runs.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { saveFlow } from "../../../src/loops/flows/definitions.ts";
import { advance, flowStageCards, reportStage, startFlow } from "../../../src/loops/flows/engine.ts";
import { changeStage, getStage, stageLog } from "../../../src/loops/flows/store.ts";
import { flowEvidenceLinks, stageCardText, stageCardUi, type StageCard } from "../../../src/loops/flows/stages/card.ts";
import { askCard } from "../../../src/adapters/channels/lark/cards/lark-asks.ts";

vi.mock("../../../src/kernel/asks/decision.ts", async (original) => ({ ...await original<typeof import("../../../src/kernel/asks/decision.ts")>(), decisionReady: vi.fn(() => false), decide: vi.fn() }));
const apps: App[] = [];
const owner = { actor: "owner", userId: "owner" };
afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise((resolve) => setImmediate(resolve));
  for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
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
  expect(ask.options.map(o => o.label)).toEqual(["按推荐改并写表（推荐）", "只改阈值", "先不改", "我已处理，继续", "先不处理"]);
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
  await bad({ state: "blocked", note: "要你定。", choices: [choices[0]] });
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
