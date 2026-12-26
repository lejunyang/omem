import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../../../../src/main.ts";
import { all, one, run, setKv } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { sharedLinesDue } from "../../../../src/context/items/lines/heartbeat.ts";
import { teamLineOverview } from "../../../../src/context/items/members/line-overview.ts";
import { addPerson, setSteward } from "../../../../src/context/items/members/people.ts";
import { tellLineChanges } from "../../../../src/context/items/members/shared-lines.ts";
import { answerTeamLineReply } from "../../../../src/context/items/members/team-line-replies.ts";
import { getItem, upsertItem, type Item } from "../../../../src/context/items/store.ts";
import { answerAsk, listAsks, type Ask } from "../../../../src/kernel/asks/asks.ts";
import { registerChannel } from "../../../../src/kernel/channels/registry.ts";
import type { ChatAddress, SendMeta } from "../../../../src/kernel/channels/contract.ts";
import { setSelfAssist } from "../../../../src/kernel/identity/member-assist.ts";
import { buildToday } from "../../../../src/context/items/today.ts";
import { insights } from "../../../../src/loops/insights/insights.ts";
import { testApp } from "../../../helpers.ts";

const start = Date.parse("2026-12-10T04:00:00Z"), day = 86400_000;
const stamp = (offset = 0) => new Date(start + offset * day).toISOString();
let app: Awaited<ReturnType<typeof testApp>>, line: Item, unregister: () => void;
const send = vi.fn(async (to: ChatAddress, _text: string, _meta: SendMeta) =>
  ({ channel: "lark", chatId: to.chatId, messageId: "om_question", topicId: "omt_topic" }));
const show = vi.fn(async (_ask: Ask) => true);
const mention = vi.fn(async (chat: string, user: string) =>
  chat === "oc_project" && user === "xw" ? (text: string) => `<at user_id="ou_xw"></at> ${text}` : null);

async function shared(title: string) {
  const root = await upsertItem(app, undefined, { userId: "owner", kind: "line", title, spaceId: "proj" }, "user");
  await addPerson(app, root.id, "xw", {}, "owner");
  return root;
}
async function task(title: string, opts: { age?: number; due?: number; chat?: string | null; user?: string; line?: Item; status?: string } = {}) {
  const chat = opts.chat === undefined ? "oc_project" : opts.chat;
  await run(app.db, `insert into items(id,title,user_id,space_id,parent_id,kind,status,created_at,updated_at,due_at)
    values(?,?,?,'proj',?,'todo',?,?,?,?)`, title, title, opts.user ?? "xw", (opts.line ?? line).id, opts.status ?? "open",
    stamp(-20), stamp(-(opts.age ?? 8)), opts.due === undefined ? null : stamp(opts.due));
  if (chat) await run(app.db, `insert into source_findings(id,item_id,chat_id,source_id,kind,summary,"by",created_at,updated_at)
    values(?,?,?,'s1','progress','开始','user:xw',?,?)`, `f_${title}`, title, chat, stamp(-8), stamp(-8));
}
let tick: number;
async function scan(offset = 0) {
  vi.setSystemTime(start + offset * day);
  const id = `tick-${++tick}`;
  await run(app.db, `insert into runs(id,kind,status,created_at,started_at,user_id,space_id,trigger)
    values(?,'heartbeat','done',?,?,'owner','personal',?)`, id, stamp(offset), stamp(offset), JSON.stringify({ via: "schedule" }));
  await sharedLinesDue(app, id);
}
const asks = async () => (await listAsks(app)).filter(a => a.handler === "member-progress");
const overview = () => teamLineOverview(app, line.id, line.userId);
const quote = (text: string, messageId = "om_reply", userId = "xw") =>
  answerTeamLineReply(app, { text, messageId, userId, chatId: "oc_project", parentId: "om_question", at: Date.now() });
const changes = () => all<{ item_id: string; detail: string; summary: string }>(app.db,
  "select item_id,detail,summary from item_changes where origin='member' order by item_id");

beforeEach(async () => {
  app = await testApp();
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  tick = 0;
  app.config.timezone = "Asia/Tokyo";
  await createSpace(app, { id: "proj", name: "项目 A" });
  for (const [id, name] of [["xw", "小王"], ["xl", "小林"]]) {
    await createUser(app, { id, name });
    await addMember(app, "proj", id, "contributor");
    await run(app.db, `insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by)
      values(?,'work.view','space','proj','allow',?,'owner')`, id, stamp(-30));
  }
  line = await shared("项目 A");
  unregister = registerChannel(app, {
    id: "lark", provider: "lark", label: "机器人", maxLength: 4000, caps: {}, send, groupMention: mention, notice: false,
    direct: user => user === "xw" ? { channel: "lark", kind: "p2p", chatId: "ou_xw" } : null,
    asks: { show },
  });
});
afterEach(async () => {
  unregister();
  vi.useRealTimers();
  vi.clearAllMocks();
  await app.events.emit("close");
  app.db.close();
  await new Promise<void>(r => setImmediate(r));
});

it("默认关和单独关掉的线均不查群、不发消息、不建提问", async () => {
  await task("检查");
  await scan();
  expect(await overview()).not.toHaveProperty("asks");
  expect(await one(app.db, "select 1 from kv where key like 'team_line_review:%'")).toBeUndefined();
  app.config.work.teamLines.ask = "group";
  await setKv(app.db, `line_ask:${line.id}`, "false");
  await scan();
  expect(mention).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(show).not.toHaveBeenCalled();
  expect(await asks()).toEqual([]);
});

it("巡检按天在事项的群里问，留提问、审计和运行事件，回答只记变化并由线通知", async () => {
  app.config.work.teamLines.ask = "group";
  await task("检查");
  const before = await getItem(app, "检查");
  await scan();
  await scan(0.1);
  expect(send).toHaveBeenCalledExactlyOnceWith({ channel: "lark", chatId: "oc_project", kind: "group" },
    '<at user_id="ou_xw"></at> 「检查」已经 6 个工作日没有新进展了，现在到哪了？直接回复这条消息就行。', { plain: true, runId: "tick-1" });
  expect(show).not.toHaveBeenCalled();
  expect(await asks()).toMatchObject([{ userId: "xw", status: "pending" }]);
  const { id } = (await asks())[0];
  const context = JSON.parse((await one<{ context: string }>(app.db, "select context from asks where id=?", id))!.context);
  expect(context).toMatchObject({ teamLineId: line.id, progressItem: "检查", fromRun: "tick-1", group: { chatId: "oc_project", messageId: "om_question" } });
  const audit = await one<{ detail: string }>(app.db, "select detail from audit_events where action = 'team-line.ask' and target = 'xw'");
  expect(JSON.parse(audit!.detail)).toMatchObject({ askId: id, runId: "tick-1", lineId: line.id });
  const event = await one<{ data: string }>(app.db, "select data from run_events where type='team-line.ask' and run_id='tick-1'");
  expect(JSON.parse(event!.data)).toEqual(JSON.parse(audit!.detail));
  expect(await quote("已确认", "om_other", "xl")).toBe(false);
  expect(await changes()).toEqual([]);
  expect(await quote("已核对一半")).toBe(true);
  expect((await asks())[0].status).toBe("answered");
  expect(await changes()).toEqual([{ item_id: "检查", summary: "小王：已核对一半", detail: "已核对一半" }]);
  expect(await getItem(app, "检查")).toEqual(before);
  expect((await overview()).items[0].stalledDays).toBe(0);
  expect(await all(app.db, "select id from notifications")).toHaveLength(0);
  expect(await tellLineChanges(app, line)).toBe(1);
  expect(await tellLineChanges(app, line)).toBe(0);
  await scan(4);
  expect(send).toHaveBeenCalledTimes(1);
});

it("跨线按逾期、停滞、临期取三件，几件合在一条，剩下一件第二天问", async () => {
  app.config.work.teamLines.ask = "group";
  await task("后天交付", { due: 2, age: 2 });
  await task("已过期", { due: -1, age: 3 });
  await task("明天交付", { due: 1, age: 3 });
  await task("卡住", { age: 9, line: await shared("项目 B") });
  await task("标记稍后", { status: "snoozed" });
  await task("已关闭", { status: "done" });
  await task("刚有进展", { due: 1, age: 0.5 });
  await task("线主人自己做", { user: "owner" });
  await task("没处问", { due: 3, age: 2, chat: null });
  await scan();
  expect(await asks()).toHaveLength(3);
  expect((await overview()).asks?.noChat).toBe(1);
  expect(mention).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][1]).toBe('<at user_id="ou_xw"></at> 「已过期」已过期 1 天，现在到哪了？\n「卡住」已经 7 个工作日没有新进展了，现在到哪了？\n「明天交付」还有 1 天到期，现在到哪了？\n直接回复这条消息就行。');
  await scan(1);
  expect(await asks()).toHaveLength(4);
  expect(send.mock.calls[1][1]).toContain("「后天交付」");
});

it("群不可达和未绑定飞书计入没处问，私聊仅给开启推送、有绑定且群不可达的成员", async () => {
  app.config.work.teamLines.ask = "group";
  await task("没有群", { chat: null });
  await task("机器人已退群", { chat: "oc_left" });
  await task("未绑定", { user: "xl" });
  await setSelfAssist(app, "xw", { push: true });
  await setSelfAssist(app, "xl", { push: true });
  await scan();
  expect((await overview()).asks).toEqual({ asked: 0, answered: 0, unanswered: 0, noChat: 3 });
  app.config.work.teamLines.ask = "group-and-private";
  await setSelfAssist(app, "xw", { push: false });
  await scan(1);
  expect(send).not.toHaveBeenCalled();
  expect(show).not.toHaveBeenCalled();
  expect(await asks()).toHaveLength(0);
  expect((await overview()).asks?.noChat).toBe(3);
  await setSelfAssist(app, "xw", { push: true });
  await task("群内", { age: 10 });
  await scan(4);
  expect(send).toHaveBeenCalledTimes(1);
  expect(show.mock.calls.map(([a]) => a.userId)).toEqual(["xw", "xw"]);
  const card = show.mock.calls[0][0];
  await answerAsk(app, card.id, { by: "xw", text: "周五交付" });
  expect((await changes())[0].detail).toBe("周五交付");
});

it("一次问两件，点名的只记一件，话题只取第一句，之后还能引用回复另一件", async () => {
  app.config.work.teamLines.ask = "group";
  await task("对账");
  await task("开票");
  await scan();
  const topic = { chatId: "oc_project", userId: "xw", rootId: "om_question", at: start + 1000 };
  expect(await answerTeamLineReply(app, { ...topic, messageId: "one", text: "对账做完一半" })).toBe(true);
  expect(await answerTeamLineReply(app, { ...topic, messageId: "two", text: "发错了" })).toBe(false);
  expect((await changes()).map(c => c.item_id)).toEqual(["对账"]);
  expect((await overview()).asks?.answered).toBe(1);
  expect(await quote("开票也做完了")).toBe(true);
  expect((await changes()).map(c => c.item_id)).toEqual(["对账", "开票"]);
});

it("标题有重叠时按完整标题归到一件，独立点名两件就记两件", async () => {
  app.config.work.teamLines.ask = "group";
  await task("对账");
  await task("对账接口");
  await task("开票");
  await scan();
  await quote("对账接口已完成");
  expect((await changes()).map(c => c.item_id)).toEqual(["对账接口"]);
  await quote("对账和开票下周完成", "om_second");
  expect(await changes()).toHaveLength(3);
});

it("同话题过 24 小时不接话，引用回复未点名则逐件记为一起回答", async () => {
  app.config.work.teamLines.ask = "group";
  await task("对账");
  await task("开票");
  await scan();
  vi.setSystemTime(start + day + 1);
  expect(await answerTeamLineReply(app, { chatId: "oc_project", userId: "xw", topicId: "omt_topic",
    messageId: "late", at: Date.now(), text: "明天见" })).toBe(false);
  await quote("都在复核");
  await quote("都在复核");
  expect(await changes()).toHaveLength(2);
  for (const c of await changes()) expect(c).toMatchObject({ detail: "都在复核", summary: "小王（一起回答的）：都在复核" });
  expect((await overview()).asks?.answered).toBe(2);
});

it("停用成员和只读观察者不参与提问", async () => {
  app.config.work.teamLines.ask = "group";
  await task("检查");
  await task("复核", { user: "xl" });
  await run(app.db, "update users set disabled_at=? where id='xw'", stamp(-1));
  await run(app.db, "update users set role='observer' where id='xl'");
  await scan();
  expect(mention).not.toHaveBeenCalled();
  expect((await overview()).asks).toEqual({ asked: 0, answered: 0, unanswered: 0, noChat: 0 });
});

it("成员自己的免打扰过后再问，答现在说不了沿用三天冷却", async () => {
  app.config.work.teamLines.ask = "group";
  await setSelfAssist(app, "xw", { quietStart: 12, quietEnd: 14 });
  await task("核对");
  await scan();
  expect(send).not.toHaveBeenCalled();
  await scan(0.1);
  expect(send).toHaveBeenCalledTimes(1);
  await quote("现在说不了");
  await scan(1.1);
  expect(send).toHaveBeenCalledTimes(1);
  await scan(4.1);
  expect(send).toHaveBeenCalledTimes(2);
});

it("两个工作日未答关闭原问题，近况计最近七天，数据页按提问日期和线的空间统计", async () => {
  Object.assign(app.config.work.teamLines, { ask: "group", repeatDays: 10 });
  await task("设计");
  await task("文档");
  await task("复核", { chat: null, age: 9 });
  await scan();
  await quote("文档下周交");
  await scan(1);
  expect((await asks()).filter(a => a.status === "pending")).toHaveLength(1);
  await scan(4);
  expect((await asks()).find(a => a.status === "cancelled")?.lapsedAs).toBe("没回答");
  expect((await overview()).asks).toEqual({ asked: 2, answered: 1, unanswered: 1, noChat: 1 });
  const period = { from: "2026-12-10", to: "2026-12-10", space: "proj" };
  const metrics = (await insights(app, "owner", period, { sections: ["yield"] })).sections[0].metrics;
  expect(metrics.filter(m => m.cell?.row === "团队线问进度").map(m => [m.cell?.col, m.value]))
    .toEqual([["提问", 2], ["已答", 1], ["没回答", 1], ["没处问", 1]]);
  expect((await insights(app, "xl", period, { sections: ["yield"] })).sections).toEqual([]);
  vi.setSystemTime(start + 12 * day);
  expect((await overview()).asks).toEqual({ asked: 0, answered: 0, unanswered: 0, noChat: 0 });
  expect(send).toHaveBeenCalledTimes(1);
});

it("只在工作日的 10 点到 19 点问，节假日表里的假日不问，调休上班的周末照问", async () => {
  app.config.work.teamLines.ask = "group";
  const { holidays } = app.config.workHours.calendars[0];
  const hour = 1 / 24;
  await task("检查");
  holidays.add = ["2026-12-10"];
  await scan();
  holidays.add = [];
  // 当地 9:59、19:00，和周六、周日的下午。
  for (const at of [-3.02 * hour, 6 * hour, 2, 3]) await scan(at);
  expect(send).not.toHaveBeenCalled();
  expect(await asks()).toEqual([]);
  holidays.remove = ["2026-12-12"];
  await scan(2 - 3 * hour);
  expect(send).toHaveBeenCalledTimes(1);
});

it("停滞只数工作日：上周三之后的五个工作日还不算，第六个才问", async () => {
  app.config.work.teamLines.ask = "group";
  await task("核对", { age: 7 });
  await scan();
  expect(send).not.toHaveBeenCalled();
  await scan(1);
  expect(send.mock.calls[0][1]).toContain("「核对」已经 6 个工作日没有新进展了");
});

it("两个工作日没人回答，私下告诉线的主人和代理一条，同一条线的合在一起，有新进展之前不再问", async () => {
  app.config.work.teamLines.ask = "group";
  await addPerson(app, line.id, "xl", {}, "owner");
  await setSteward(app, line.id, "xl", true, "owner");
  await task("设计");
  await task("文档", { status: "waiting" });
  await task("已经办完");
  await scan();
  await run(app.db, "update items set status='done', closed_at=? where id='已经办完'", stamp(1));
  await scan(1);
  const told = (user: string) => all<{ title: string; body: string }>(app.db, "select title,body from notifications where user_id=? and title like '%没人回答'", user);
  expect(await told("owner")).toEqual([]);
  await scan(4);
  expect(await told("owner")).toHaveLength(1);
  expect((await told("owner"))[0].title).toBe("「项目 A」有 2 件事问了进度没人回答");
  expect((await told("owner"))[0].body).toMatch(/小王：(「设计」「文档」|「文档」「设计」)/);
  // 小林读不到别人的事项，只知道有几件。
  expect(await told("xl")).toHaveLength(1);
  expect((await told("xl"))[0].body).toContain("小王：2 件你读不到内容的事");
  expect((await told("xl"))[0].body).not.toMatch(/设计|文档/);
  expect(await told("xw")).toEqual([]);
  for (const day of [5, 6, 7, 8]) await scan(day);
  expect(send).toHaveBeenCalledTimes(1);
  expect(await told("owner")).toHaveLength(1);
  // 有了进展又停下来，重新问。
  await run(app.db, "insert into item_events(item_id,at,actor,kind,text,source_refs) values('设计',?,'user','note','改了一版','[]')", stamp(5));
  await scan(12);
  expect(send).toHaveBeenCalledTimes(1);
  await scan(13);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1][1]).toContain("「设计」");
  expect(send.mock.calls[1][1]).not.toContain("「文档」");
});

it("成员不让在群里 @ 他时，问题只在网页和他的下一张每日卡上出现，照样能回答", async () => {
  Object.assign(app.config.work.teamLines, { ask: "group-and-private" });
  await setSelfAssist(app, "xw", { push: true, groupAsk: false });
  await task("检查");
  await task("没有群", { chat: null });
  await scan();
  expect(mention).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(show).not.toHaveBeenCalled();
  expect(await asks()).toHaveLength(2);
  expect((await overview()).asks).toMatchObject({ asked: 2, noChat: 0 });
  const card = async () => (await buildToday(app, new Date(), "xw"))?.question ?? "";
  vi.setSystemTime(start + 0.8 * day);
  expect(await card()).toContain("问你进度的");
  expect(await card()).toContain("「检查」已经 6 个工作日没有新进展了");
  await answerAsk(app, (await asks()).find(a => a.question.includes("「检查」"))!.id, { by: "xw", text: "周五交" });
  expect((await changes()).map(c => c.detail)).toEqual(["周五交"]);
  expect(await card()).not.toContain("「检查」");
  await setSelfAssist(app, "xw", { groupAsk: null });
  await task("新的", { age: 20 });
  await scan(1);
  expect(send).toHaveBeenCalledTimes(1);
});
