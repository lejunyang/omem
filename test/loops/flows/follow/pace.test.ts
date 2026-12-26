import { rmSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { addItemEvent, getItem, upsertItem } from "../../../../src/context/items/store.ts";
import { addMaterials } from "../../../../src/context/items/work/materials.ts";
import { recordChange } from "../../../../src/context/items/changes/changes.ts";
import { stepViews, type StepInput } from "../../../../src/context/items/changes/change-step-store.ts";
import { appendToSource, noteIngestRead } from "../../../../src/context/sources/store.ts";
import { createRun, getRun, listRuns, type Run } from "../../../../src/kernel/agent/run/runs.ts";
import { recordRunStart } from "../../../../src/kernel/agent/run/run-scope.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { setItemListening } from "../../../../src/loops/intake/listen-items.ts";
import { finishFollow, followAnchor, followContexts, noteItemChange } from "../../../../src/loops/flows/follow/index.ts";
import { checkDueChangeSteps, runTakeover } from "../../../../src/loops/flows/takeover.ts";
import { testApp } from "../../../helpers.ts";

const apps: App[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise(r => setImmediate(r));
  for (const app of apps.splice(0)) { await app.events.emit("close"); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});

const MIN = 60_000;
async function setup() {
  const app = await testApp(); apps.push(app);
  app.config.flows.follow.maxMessages = 1;
  const item = await upsertItem(app, undefined, { title: "项目 A · 退款" }, "user");
  const chat = { spaceId: "personal", kind: "chat" as const, uri: "lark:oc_shop", title: "项目 A" };
  const source = await appendToSource(app, { ...chat, lines: ["原来的需求"], meta: { chatId: "oc_shop" } });
  await addMaterials(app, item.id, [{ kind: "source", ref: source.id }], "owner");
  await setItemListening(app, item.id, true, { assist: "act" });
  await followContexts(app);
  let line = 1;
  const say = async (content: string, by: "user" | "owner" = "user", mentions: string[] = []) => {
    line++;
    await appendToSource(app, { ...chat, lines: [content] });
    await run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,sender_kind,sender_name,content,mentions,create_ms) values(?,?,?,?,?,?,?,?,?)",
      `om_${line}`, "oc_shop", source.id, line, by, by === "owner" ? "本人" : "小王", content, JSON.stringify(mentions.map(id => ({ id, name: "本人" }))), Date.now() + line);
    return `src:${source.id}#L${line}`;
  };
  const follows = () => listRuns(app, { kind: "item-follow" });
  const takeovers = () => listRuns(app, { kind: "item-takeover", includeQuiet: true });
  const start = async (r: Run) => { await run(app.db, "update runs set status='running' where id=?", r.id); await recordRunStart(app, r.id); return getRun(app, r.id); };
  const done = (r: Run) => run(app.db, "update runs set status='done' where id=?", r.id);
  /** 一轮跟进交来一条带下一步的变化。 */
  const batch = async (summary: string, ref: string, steps: StepInput[]) => {
    const r = await start(await createRun(app, { userId: "owner", kind: "item-follow", lane: `item-follow:${item.id}`, spaceId: "personal", title: "跟进项目 A", input: { itemId: item.id, spaces: ["personal"],
      batch: { startedAt: (await followAnchor(app, item.id))!.startedAt, parts: [{ source: source.id, from: 1, to: 50, updatedAt: new Date().toISOString(), lines: Array.from({ length: 50 }, (_, i) => ({ line: i + 1, text: "" })) }] } } }));
    const change = await noteItemChange(app, r.id, { item: item.id, type: "info", summary, steps, refs: [ref] });
    await finishFollow(app, r);
    await done(r);
    return change;
  };
  return { app, item, source, say, follows, takeovers, start, done, batch };
}
const read = (step: string): StepInput => ({ who: "me-read", step, done_when: "找到记录" });

it("刚跟进过的事，一小时里的新消息攒到一起看，只记一行原因；本人自己说的、点了他名的、快到期的马上看", async () => {
  const t = await setup();
  await t.say("小王提出运费也要退");
  await followContexts(t.app);
  expect(await t.follows()).toHaveLength(1);
  await finishFollow(t.app, await t.start((await t.follows())[0])); await t.done((await t.follows())[0]);

  await t.say("接口明天能给");
  await followContexts(t.app); await t.say("测试环境也准备好了"); await followContexts(t.app);
  expect(await t.follows()).toHaveLength(1);
  expect(await all<{ outcome: string }>(t.app.db, "select outcome from flow_signals where json_extract(keys,'$.held') is not null")).toEqual([{ outcome: expect.stringMatching(/^\d\d:\d\d 刚处理过，新的变化攒到 \d\d:\d\d 一起看$/) }]);
  // 时间到了，两条一起看。
  await followContexts(t.app, new Date(Date.now() + 61 * MIN));
  expect(await t.follows()).toHaveLength(2);
  const both = (await t.follows())[0];
  expect(String(both.input.task)).toContain("接口明天能给");
  expect(String(both.input.task)).toContain("测试环境也准备好了");
  await finishFollow(t.app, await t.start(both)); await t.done(both);

  await t.say("我来定：运费一起退", "owner");
  await followContexts(t.app);
  expect(await t.follows()).toHaveLength(3);
  await finishFollow(t.app, await t.start((await t.follows())[0])); await t.done((await t.follows())[0]);
  await run(t.app.db, "insert into identities(channel,external_id,user_id,created_at) values('lark','ou_owner','owner','2026-01-01')");
  await t.say("@本人 帮忙确认一下运费口径", "user", ["ou_owner"]);
  await followContexts(t.app);
  expect(await t.follows()).toHaveLength(4);
  await finishFollow(t.app, await t.start((await t.follows())[0])); await t.done((await t.follows())[0]);
  await t.say("联调完了");
  await run(t.app.db, "update items set due_at=? where id=?", new Date(Date.now() + 24 * 60 * MIN).toISOString(), t.item.id);
  await followContexts(t.app);
  expect(await t.follows()).toHaveLength(5);
});

it("整理交来的内容都已经记在这件事上了就不起，只往前走一格", async () => {
  const t = await setup();
  const ref = await t.say("退款改成周五上线");
  await recordChange(t.app, { itemId: t.item.id, type: "decision", summary: "退款周五上线", refs: [ref], origin: "owner" });
  const finding = async (id: string, cite: string) => {
    await run(t.app.db, `insert into source_findings(id,source_id,kind,item_id,summary,refs,people,run_id,"by",created_at,updated_at) values(?,?,'decision',?,?,?,'[]',null,'ingest',?,?)`,
      id, t.source.id, t.item.id, "退款周五上线", JSON.stringify([cite]), new Date(Date.now() - 5).toISOString(), new Date().toISOString());
  };
  // 这几行整理已经读过，跟进只看它的结果。
  await noteIngestRead(t.app, "owner", [{ sourceId: t.source.id, from: 1, to: 50, version: "" }]);
  await run(t.app.db, "update item_follow_cursors set source_updated_at='2026-01-01T00:00:00.000Z' where source_id='~findings'");
  await finding("sf1", ref);
  await followContexts(t.app);
  expect(await t.follows()).toHaveLength(0);
  expect((await one<{ outcome: string }>(t.app.db, "select outcome from flow_signals where type='context.batch' order by id desc limit 1"))!.outcome).toBe("这批内容都已经记在这件事上了，没有新东西");
  // 引到没记过的消息，照常起。
  await finding("sf2", await t.say("上线前要先补压测"));
  await followContexts(t.app);
  expect(await t.follows()).toHaveLength(1);
});

it("短时间里几批下一步合成一次接手，任务里带着这段时间的变化；等回音到了回查时间的不等", async () => {
  const t = await setup();
  const first = await t.batch("要核对部署记录", await t.say("修复部署了吗"), [read("核对部署记录")]);
  expect(await t.takeovers()).toHaveLength(1);
  await t.done((await t.takeovers())[0]);
  await run(t.app.db, "update item_change_steps set state='done' where change_id=?", first.id);

  const second = await t.batch("要核对日志", await t.say("日志里有报错"), [read("核对日志")]);
  const third = await t.batch("要核对配置", await t.say("配置也改过"), [read("核对配置")]);
  expect(await t.takeovers()).toHaveLength(1);
  expect((await stepViews(t.app, second.id))[0].result).toMatch(/刚处理过，新的变化攒到 \d\d:\d\d 一起看/);
  await addItemEvent(t.app, t.item.id, "note", "小王补了错误截图", "agent", ["src:shot#L1"]);
  await checkDueChangeSteps(t.app, new Date(Date.now() + 30 * MIN));
  expect(await t.takeovers()).toHaveLength(1);
  await checkDueChangeSteps(t.app, new Date(Date.now() + 61 * MIN));
  expect(await t.takeovers()).toHaveLength(2);
  const both = (await t.takeovers()).find(r => (r.input.itemTakeover as { steps: string[] }).steps.includes(second.steps[0].id))!;
  expect((both.input.itemTakeover as { steps: string[] }).steps.sort()).toEqual([second.steps[0].id, third.steps[0].id].sort());
  const role = vi.spyOn(runner, "runRole").mockResolvedValue({ text: "" } as never);
  await runTakeover({ app: t.app, run: await t.start(both), signal: new AbortController().signal, event: () => {}, output: () => {} });
  const task = String(role.mock.calls[0][1].task);
  expect(task).toContain("上次处理以后这件事的变化");
  expect(task).toContain("小王补了错误截图 src:shot#L1");
  await t.done(both);

  // 刚接手过，但等回音到了回查时间：马上回查。
  const wait = await t.batch("等小王给报告", await t.say("报告我晚点给"), [{ who: "other", step: "补测试报告", done_when: "报告可见", waiting_for: "小王", check_at: new Date(Date.now() + 5 * MIN).toISOString() }]);
  await checkDueChangeSteps(t.app, new Date(Date.now() + 6 * MIN));
  expect(await t.takeovers()).toHaveLength(3);
  expect((await t.takeovers()).some(r => (r.input.itemTakeover as { steps: string[] }).steps.includes(wait.steps[0].id))).toBe(true);
  expect((await getItem(t.app, t.item.id)).status).toBe("open");
});
