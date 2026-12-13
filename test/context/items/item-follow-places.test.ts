import { rmSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import YAML from "yaml";
import type { App } from "../../../src/core/app.ts";
import { all, migrations, one, run } from "../../../src/core/db.ts";
import { setKey } from "../../../src/kernel/agent/ai/ai-keys.ts";
import { resetDecisionCooldownForTests, setDecisionFetchForTests } from "../../../src/kernel/asks/decision.ts";
import { createUser } from "../../../src/core/users.ts";
import { appendToSource } from "../../../src/context/sources/store.ts";
import { itemEvents, upsertItem } from "../../../src/context/items/store.ts";
import { addMaterials, itemMaterials, removeMaterials } from "../../../src/context/items/work/materials.ts";
import { lineTimeline } from "../../../src/context/items/changes/changes.ts";
import { itemContext, saveContext } from "../../../src/loops/intake/listen.ts";
import { itemChatsPatch, setItemListening } from "../../../src/loops/intake/listen-items.ts";
import { createRun, getRun, listRuns } from "../../../src/kernel/agent/run/runs.ts";
import { followContexts, finishFollow, followLimit, followView } from "../../../src/loops/flows/follow/index.ts";
import { EMPTY_BATCHES, settleIngestBatch } from "../../../src/loops/flows/follow/places.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { chatOpenItems } from "../../../src/context/sources/profiles.ts";
import { saveFlow } from "../../../src/loops/flows/definitions.ts";
import { startFlow } from "../../../src/loops/flows/engine.ts";
import { sqliteOnly, testApp } from "../../helpers.ts";

const DAY = 86400_000;
const apps: App[] = [];
afterEach(async () => {
  setDecisionFetchForTests(null);
  resetDecisionCooldownForTests();
  await new Promise(r => setImmediate(r));
  for (const app of apps.splice(0)) {
    app.events.emit("close");
    app.db.close();
    rmSync(app.home, { force: true, recursive: true });
  }
});

function setup() {
  const app = testApp(); apps.push(app);
  app.config.flows.follow.maxMessages = 1;
  app.config.flows.follow.maxRunsPerDay = 0;
  app.config.timezone = "UTC";
  const item = upsertItem(app, undefined, { title: "月牙桥退款", detail: "支持跨月退回运费" }, "user");
  const context = setItemListening(app, item.id, true)!;
  const base = Date.now() + 1000;
  const patrol = (offset = 0) => followContexts(app, new Date(base + offset));
  const batches = () => listRuns(app, { kind: "item-follow" });
  const done = async (id: string) => {
    run(app.db, "update runs set status='running' where id=?", id);
    await finishFollow(app, getRun(app, id));
    run(app.db, "update runs set status='done' where id=?", id);
  };
  return { app, item, base, context, patrol, batches, done };
}

function chat(app: App, chatId: string, title: string, kind = "group", spaceId = "personal") {
  run(app.db, "insert into lark_cursors(chat_id,name,kind) values(?,?,?)", chatId, title, kind);
  let n = 0;
  const say = (content: string, at: number, person: string | null = null) => {
    const s = appendToSource(app, { spaceId, uri: `lark:${chatId}`, kind: "chat", title, lines: [content], meta: { chatId } });
    run(app.db, "update sources set updated_at=? where id=?", new Date(at).toISOString(), s.id);
    const message = `msg_${chatId}_${++n}`;
    if (n % 2 === 1) {
      run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,content,create_ms,sender_id,sender_name) values(?,?,?,?,?,?,?,'小王')",
        message, chatId, s.id, s.appendedFrom, content, at, person);
    } else {
      run(app.db, "insert into lark_messages(message_id,chat_id,content,create_ms,sender_id,sender_name) values(?,?,?,?,?,'小王')",
        message, chatId, content, at, person);
      run(app.db, "insert into lark_message_lines(source_id,message_id,line) values(?,?,?)", s.id, message, s.appendedFrom);
    }
    return { source: s.id, ref: `src:${s.id}#L${s.appendedFrom}` };
  };
  return { say, chatId };
}

type Judge = (name: string, material: Record<string, unknown>) => number;
function judge(app: App, answer: Judge) {
  const calls: { names: string[]; material: Record<string, unknown> }[] = [];
  app.config.ai.providers = [{ id: "decision", name: "决策", kind: "openai", backends: [] }];
  app.config.ai.decision.provider = "decision";
  app.config.ai.decision.model = "example";
  setKey(app.home, "decision", "example-key");
  setDecisionFetchForTests(async (_url, init) => {
    const req = JSON.parse(String(init?.body));
    const material = req.input[0].content[0].data;
    const names: string[] = req.questions.map((q: { name: string }) => q.name);
    calls.push({ names, material });
    return Response.json({ answers: names.map(name => ({ name, type: "predicate", probability: answer(name, material) })) });
  });
  return calls;
}

const attach = (app: App, item: string, src: string, by: "agent" | "user" = "agent") => addMaterials(app, item, [{ kind: "source", ref: src }], "owner", by);
const state = (app: App, item: string, chat: string) =>
  one<{ state: string; empty_batches: number }>(app.db, "select state,empty_batches from item_chat_follow where item_id=? and chat_id=?", item, chat);

/** An ingest run that hands in findings (it never starts: due tomorrow). */
function ingest(app: App) {
  const r = createRun(app, { userId: "owner", kind: "ingest", spaceId: "personal", title: "整理", notBefore: new Date(Date.now() + DAY).toISOString() });
  const ctx: ToolContext = { app, runId: r.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: "owner", role: "ingest" };
  const record = async (findings: Record<string, unknown>[]) => {
    const out = await callTool(ctx, "record_findings", { findings });
    expect(out.isError, out.text).toBe(false);
    return out.text;
  };
  return { id: r.id, record, settle: () => settleIngestBatch(app, r.id) };
}

it("整理说整个群都在谈这件事时挂进材料、从末尾跟起；只是有几行在谈的不挂", async () => {
  const t = setup();
  const team = chat(t.app, "oc_team", "月牙桥退款小组"), open = chat(t.app, "oc_open", "技术交流");
  const said = team.say("月牙桥退款周五联调", t.base - 2000, "ou_wang");
  const asked = open.say("月牙桥退款的接口有人看过吗", t.base - 1000, "ou_lin");
  const full = (ref: string) => `${ref}-${ref.slice(ref.indexOf("#") + 1)}`;
  const b = ingest(t.app);
  const text = await b.record([
    { kind: "progress", summary: "约好周五联调", refs: [said.ref], item_id: t.item.id, whole_chat: true },
    { kind: "ask", summary: "有人在技术交流群问退款接口", refs: [asked.ref], item_id: t.item.id },
  ]);
  expect(text).toMatch(/1\. sf\w+ 已记下；已记到 .*；已把这个群挂进事项材料/);
  expect(text).not.toMatch(/2\..*挂/);
  expect(itemMaterials(t.app, t.item.id)).toEqual([expect.objectContaining({ ref: said.source, addedBy: "agent", meta: expect.objectContaining({ note: "整理关联" }) })]);
  expect(state(t.app, t.item.id, team.chatId)).toEqual({ state: "active", empty_batches: 0 });
  expect(itemContext(t.app, t.item.id)!.chats).toEqual([team.chatId]);
  expect(itemEvents(t.app, t.item.id)).toContainEqual(expect.objectContaining({ text: "开始跟进会话「月牙桥退款小组」：整理认为整个群都在谈这件事", sourceRefs: [full(said.ref)] }));
  expect(lineTimeline(t.app, t.item.id)).toContainEqual(expect.objectContaining({ origin: "context", refs: [full(said.ref)] }));
  // Followed from its current end: what was already there is not a new batch.
  expect(followView(t.app, t.item.id)).toMatchObject([{ sourceId: said.source, line: 1, pending: 0 }]);
  const next = team.say("月牙桥退款的验收结果已经通过", t.base + 500, "ou_wang");
  await t.patrol(1000);
  expect(t.batches()).toHaveLength(1);
  expect(String(t.batches()[0].input.task)).toContain(next.ref);
  expect(String(t.batches()[0].input.task)).not.toContain(said.ref);
  // Said again: nothing more to do. Without an item, or for an item that is not the writer's, no chat is linked.
  expect(await ingest(t.app).record([{ kind: "progress", summary: "验收通过", refs: [next.ref], item_id: t.item.id, whole_chat: true }])).toContain("没有挂群：这个群已经在事项材料里");
  expect(await ingest(t.app).record([{ kind: "info", summary: "技术交流群", refs: [asked.ref], whole_chat: true }])).toContain("whole_chat 要和 item_id 一起用");
  createUser(t.app, { id: "member-b", name: "成员乙" });
  const theirs = upsertItem(t.app, undefined, { userId: "member-b", spaceId: "personal", title: "成员乙的事" }, "user");
  expect(await ingest(t.app).record([{ kind: "info", summary: "技术交流群", refs: [asked.ref], item_id: theirs.id, whole_chat: true }])).toContain("没有挂群");
  expect(itemMaterials(t.app, theirs.id)).toEqual([]);
});

it("本人移掉或从关注里拿掉的群，整理再说也不挂回，也不再列为群已关联的事项", async () => {
  const t = setup();
  const removed = chat(t.app, "oc_removed", "月牙桥退款评审"), dropped = chat(t.app, "oc_dropped", "月牙桥退款联调");
  const r1 = removed.say("月牙桥退款评审结论", t.base - 2000), d1 = dropped.say("月牙桥退款联调排期", t.base - 2000);
  await ingest(t.app).record([{ kind: "decision", summary: "评审通过", refs: [r1.ref], item_id: t.item.id, whole_chat: true }]);
  expect(chatOpenItems(t.app, removed.chatId, "owner").map(i => i.id)).toEqual([t.item.id]);
  const [m] = itemMaterials(t.app, t.item.id);
  expect(lineTimeline(t.app, t.item.id).filter(c => c.origin === "context")).toHaveLength(1);
  removeMaterials(t.app, t.item.id, [m.id], "owner", "user");
  expect(state(t.app, t.item.id, removed.chatId)?.state).toBe("removed");
  // "开始跟进会话" leaves the timeline with the chat; the event log keeps both steps.
  expect(lineTimeline(t.app, t.item.id).filter(c => c.origin === "context")).toEqual([]);
  expect(itemEvents(t.app, t.item.id).map(e => e.text)).toEqual(expect.arrayContaining([expect.stringMatching(/^开始跟进会话「月牙桥退款评审」/), expect.stringMatching(/^移除材料：/)]));
  const again = await ingest(t.app).record([{ kind: "progress", summary: "评审后补了用例", refs: [removed.say("补了用例", t.base - 1000).ref], item_id: t.item.id, whole_chat: true }]);
  expect(again).toContain("没有挂群：本人从这件事里移除过这个群，不再挂回");
  expect(itemMaterials(t.app, t.item.id)).toEqual([]);
  // The findings still point at the item, but the chat is not offered to 整理 as tied to it any more.
  expect(chatOpenItems(t.app, removed.chatId, "owner")).toEqual([]);
  // Taken out of the 关注's list of groups: the same.
  saveContext(t.app, { id: t.context.id, kind: "item", added: [], dropped: [dropped.chatId] });
  expect(await ingest(t.app).record([{ kind: "progress", summary: "联调排期", refs: [d1.ref], item_id: t.item.id, whole_chat: true }])).toContain("没有挂群：本人从这件事里移除过这个群");
  expect(chatOpenItems(t.app, dropped.chatId, "owner")).toEqual([]);
  expect(itemMaterials(t.app, t.item.id)).toEqual([]);
});

it("助手挂的群连续 5 批整理都没有这件事就不再跟进；有这件事的批次重新计数，本人挂的群不受影响", async () => {
  const t = setup();
  const team = chat(t.app, "oc_agent", "临时讨论"), mine = chat(t.app, "oc_mine", "本人群");
  const first = ingest(t.app);
  await first.record([{ kind: "progress", summary: "开始联调", refs: [team.say("月牙桥退款开始联调", t.base - 3000).ref], item_id: t.item.id, whole_chat: true }]);
  expect(first.settle()).toEqual([]);
  await attach(t.app, t.item.id, mine.say("本人的群", t.base - 3000).source, "user");
  let n = 0;
  const unrelated = async () => {
    n++;
    const b = ingest(t.app);
    await b.record([
      { kind: "info", summary: `借会议室 ${n}`, refs: [team.say(`借会议室 ${n}`, t.base + n).ref] },
      { kind: "info", summary: `本人群闲聊 ${n}`, refs: [mine.say(`闲聊 ${n}`, t.base + n).ref] },
    ]);
    return b;
  };
  for (let i = 0; i < 2; i++) (await unrelated()).settle();
  expect(state(t.app, t.item.id, team.chatId)).toEqual({ state: "active", empty_batches: 2 });
  // The same batch counts once; a batch with no finding of this chat does not count.
  const twice = await unrelated();
  twice.settle(); twice.settle();
  expect(state(t.app, t.item.id, team.chatId)).toEqual({ state: "active", empty_batches: 3 });
  const elsewhere = ingest(t.app);
  await elsewhere.record([{ kind: "info", summary: "只在本人群", refs: [mine.say("只在本人群", t.base + 50).ref] }]);
  elsewhere.settle();
  expect(state(t.app, t.item.id, team.chatId)).toEqual({ state: "active", empty_batches: 3 });
  // A batch that says something about the item starts over.
  const about = ingest(t.app);
  await about.record([{ kind: "result", summary: "联调通过", refs: [team.say("月牙桥退款联调通过", t.base + 60).ref], item_id: t.item.id }]);
  about.settle();
  expect(state(t.app, t.item.id, team.chatId)).toEqual({ state: "active", empty_batches: 0 });
  for (let i = 1; i < EMPTY_BATCHES; i++) expect((await unrelated()).settle()).toEqual([]);
  expect((await unrelated()).settle()).toEqual([t.item.id]);
  expect(state(t.app, t.item.id, team.chatId)).toEqual({ state: "idle", empty_batches: EMPTY_BATCHES });
  expect(itemEvents(t.app, t.item.id)).toContainEqual(expect.objectContaining({ text: "不再跟进会话「临时讨论」：最近 5 批整理都没有这件事的内容" }));
  expect(itemMaterials(t.app, t.item.id).map(m => m.addedBy)).toEqual(["agent", "user"]);
  expect(itemContext(t.app, t.item.id)!.chats).toEqual([mine.chatId]);
  expect(state(t.app, t.item.id, mine.chatId)?.empty_batches ?? 0).toBe(0);
  // Put down, it is still tied to the item for 整理; said to be about it as a whole again, it is followed again.
  expect(chatOpenItems(t.app, team.chatId, "owner").map(i => i.id)).toEqual([t.item.id]);
  const back = await ingest(t.app).record([{ kind: "progress", summary: "又开始联调", refs: [team.say("月牙桥退款又开始联调", t.base + 200).ref], item_id: t.item.id, whole_chat: true }]);
  expect(back).toContain("重新跟进这个群");
  expect(state(t.app, t.item.id, team.chatId)).toEqual({ state: "active", empty_batches: 0 });
  expect(itemEvents(t.app, t.item.id)).toContainEqual(expect.objectContaining({ text: "重新跟进会话「临时讨论」：整理认为整个群都在谈这件事" }));
  expect(itemContext(t.app, t.item.id)!.chats.sort()).toEqual([team.chatId, mine.chatId].sort());
});

it("手动加进群列表的群会进批次，拿掉后列表再编辑仍记得这个选择", async () => {
  const t = setup();
  const group = chat(t.app, "oc_pin", "月牙桥退款讨论");
  const src = group.say("之前的讨论", t.base - 1000).source;
  const changeGroups = (chats: string[]) => saveContext(t.app, { id: t.context.id, kind: "item", ...itemChatsPatch(t.app, t.item.id, chats) });
  changeGroups([group.chatId]);
  await t.patrol();
  expect(followView(t.app, t.item.id)).toMatchObject([{ sourceId: src, line: 1, pending: 0 }]);
  const msg = group.say("月牙桥退款验收通过", t.base + 100);
  await t.patrol(200);
  expect(String(t.batches()[0].input.task)).toContain(msg.ref);
  await t.done(t.batches()[0].id);
  changeGroups([]);
  changeGroups([]);
  const calls = judge(t.app, () => 0.95);
  group.say("月牙桥退款准备上线", t.base + 300);
  await t.patrol(400);
  expect(itemContext(t.app, t.item.id)!.dropped).toEqual([group.chatId]);
  expect(calls).toHaveLength(0);
  expect(followView(t.app, t.item.id)).toHaveLength(0);
});

it.each(["due", "stage"] as const)("临近 %s 只加一批额度，预筛无关不消耗它", async kind => {
  const t = setup();
  const group = chat(t.app, "oc_deadline", "协作群");
  await attach(t.app, t.item.id, group.say("早前讨论", t.base - 1000).source, "user");
  const deadline = new Date(t.base + DAY).toISOString();
  if (kind === "due") upsertItem(t.app, t.item.id, { dueAt: deadline }, "user");
  else {
    saveFlow(t.app, YAML.stringify({ id: "demo", name: "示例交付", stages: [{ id: "verify", name: "验收", by: "wait" }] }), "owner");
    await startFlow(t.app, t.item.id, "demo", { actor: "owner", userId: "owner" });
    run(t.app.db, "update item_stages set control=json_set(control,'$.ownerPlanAt',?) where item_id=?", deadline, t.item.id);
  }
  t.app.config.flows.follow.maxRunsPerDay = 1;
  await t.patrol();
  group.say("有新进度", t.base + 1000);
  await t.patrol(1000);
  await t.done(t.batches()[0].id);
  const date = new Date(t.base + 2000);
  expect(followLimit(t.app, t.item.id, date)).toMatchObject({ count: 1, extra: true, capped: false });
  judge(t.app, () => 0.05);
  group.say("只谈会议室", t.base + 2000);
  await t.patrol(2000);
  expect(followLimit(t.app, t.item.id, date)).toMatchObject({ count: 1, extra: true });
  judge(t.app, () => 0.95);
  group.say("确认了验收结论", t.base + 3000);
  await t.patrol(3000);
  await t.done(t.batches().find(b => b.status === "queued")!.id);
  group.say("补了另一条说明", t.base + 4000);
  await t.patrol(4000);
  expect(t.batches()).toHaveLength(2);
  expect(followLimit(t.app, t.item.id, new Date(t.base + 4000))).toEqual({ count: 2, capped: true, noted: true });
  expect(all<{ outcome: string }>(t.app.db, "select outcome from flow_signals where json_extract(keys,'$.extra')=1")).toEqual([
    { outcome: "看过，没有变化。临近计划时间或截止时间，今天的批数放宽一倍" },
  ]);
});

it.skipIf(sqliteOnly("从旧版 SQLite 文件迁移"))("升级时清掉旧的找群留下的行：只是看过的群不再算在跟，已经不在事项上的群的“开始跟进会话”从时间线拿掉", async () => {
  const t = setup();
  const kept = chat(t.app, "oc_kept", "月牙桥退款小组"), out = chat(t.app, "oc_out", "值班工单一"), looked = chat(t.app, "oc_looked", "值班工单二");
  const k1 = kept.say("月牙桥退款周五联调", t.base - 3000), o1 = out.say("工单：页面打不开", t.base - 2000);
  looked.say("工单：导出失败", t.base - 1000);
  await ingest(t.app).record([
    { kind: "progress", summary: "约好周五联调", refs: [k1.ref], item_id: t.item.id, whole_chat: true },
    { kind: "info", summary: "值班工单", refs: [o1.ref], item_id: t.item.id, whole_chat: true },
  ]);
  // As the old code left things: the owner took one chat out and its line stayed; a chat it only looked at has an active row.
  run(t.app.db, "delete from item_materials where item_id = ? and ref = ?", t.item.id, o1.source);
  run(t.app.db, "update item_chat_follow set state = 'removed' where item_id = ? and chat_id = ?", t.item.id, out.chatId);
  run(t.app.db, "insert into item_chat_follow(item_id,chat_id,checked_at,clues,updated_at) values(?,?,?,?,?)", t.item.id, looked.chatId, Date.parse("2026-11-30T00:00:00.000Z"), "[]", "2026-11-30T00:00:00.000Z");
  const lines = () => lineTimeline(t.app, t.item.id).filter(c => c.origin === "context").map(c => c.summary);
  expect(lines()).toHaveLength(2);
  expect(state(t.app, t.item.id, looked.chatId)?.state).toBe("active");

  t.app.db.exec(migrations.find((m) => m.includes("delete from item_chat_follow where state = 'active'"))!);
  expect(state(t.app, t.item.id, looked.chatId)).toBeUndefined();
  expect(state(t.app, t.item.id, kept.chatId)?.state).toBe("active");
  // Still remembered as taken out, so 整理 does not put it back.
  expect(state(t.app, t.item.id, out.chatId)?.state).toBe("removed");
  expect(lines()).toEqual([expect.stringContaining("月牙桥退款小组")]);
  expect(itemMaterials(t.app, t.item.id).map(m => m.ref)).toEqual([k1.source]);
});
