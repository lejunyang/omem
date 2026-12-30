import { seqEach } from "../../../../src/core/seq.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askCard } from "../../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { onLarkReaction } from "../../../../src/adapters/channels/lark/cards/lark-feedback.ts";
import { sharedLinesDue } from "../../../../src/context/items/lines/heartbeat.ts";
import { addPerson } from "../../../../src/context/items/members/people.ts";
import { recordChange } from "../../../../src/context/items/changes/changes.ts";
import { syncTeamTarget } from "../../../../src/context/items/providers.ts";
import { addItemEvent, getItem, upsertItem } from "../../../../src/context/items/store.ts";
import { buildToday } from "../../../../src/context/items/today.ts";
import { setTierByPerson } from "../../../../src/context/items/tracking/classify.ts";
import { directsIn } from "../../../../src/context/items/tracking/push/direct.ts";
import type { PushPatch } from "../../../../src/context/items/tracking/push/schema.ts";
import { pushRound } from "../../../../src/context/items/tracking/push/round.ts";
import { pushView } from "../../../../src/context/items/tracking/push/view.ts";
import { saveTracking } from "../../../../src/context/items/tracking/settings.ts";
import { signalRound } from "../../../../src/context/items/tracking/signals/round.ts";
import type { Standard } from "../../../../src/context/items/tracking/signals/schema.ts";
import { saveSource } from "../../../../src/context/items/tracking/sources.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { askModel } from "../../../../src/kernel/agent/backends/oneshot.ts";
import { answerAsk, listAsks, type Ask } from "../../../../src/kernel/asks/asks.ts";
import { messageFeedback } from "../../../../src/kernel/channels/message-feedback.ts";
import type { ChatAddress, SendMeta, SentRef } from "../../../../src/kernel/channels/contract.ts";
import { registerChannel } from "../../../../src/kernel/channels/registry.ts";
import { setSelfAssist } from "../../../../src/kernel/identity/member-assist.ts";
import { saveRole } from "../../../../src/kernel/identity/permissions.ts";
import { closeVault } from "../../../../src/kernel/identity/vault.ts";
import { extensions } from "../../../../src/kernel/modules/extension-points.ts";
import { pollObjects } from "../../../../src/loops/flows/plugins/objects.ts";
import { breakTickets, installDemo, removeDemo, setStory, signIn, STORIES, type Ticket } from "../../../fixtures/demo-delivery.ts";
import { testApp } from "../../../helpers.ts";

vi.mock("../../../../src/kernel/agent/backends/oneshot.ts", async original => ({ ...await original<typeof import("../../../../src/kernel/agent/backends/oneshot.ts")>(), askModel: vi.fn() }));
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let app: App, undo: () => void, members: Record<string, string[]>;
const sent: { chat: string; text: string; meta: SendMeta }[] = [], edited: { ref: SentRef; text: string }[] = [];
const lin = { id: "xiaolin", name: "小林", email: "lin@example.com" }, wang = { id: "xiaowang", name: "小王", email: "wang@example.com" };
/** 十二月某天北京时间几点；21 日是周一，19、20 日是周末。 */
const at = (day: number, hour = 10, minute = 5) => vi.setSystemTime(Date.UTC(2026, 11, day, hour - 8, minute));

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] }); at(18, 9);
  vi.mocked(askModel).mockReset().mockResolvedValue(null);
  app = await testApp(); app.config.timezone = "Asia/Shanghai"; app.config.notify.quietStart = 23; app.config.notify.quietEnd = 8;
  sent.length = edited.length = 0; members = { oc_need: ["lin", "wang"], oc_team: [] };
  await installDemo(app);
  await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  const read = ["space.read", "source.write", "memory.write", "items.view", "work.view"];
  await saveRole(app, { id: "teammate", name: "组员", scope: "space", permissions: read });
  await saveRole(app, { id: "leader", name: "组长", scope: "space", permissions: [...read, "space.manage", "tracking.manage"] });
  for (const [id, name, role] of [["lead", "小周", "leader"], ["lin", "小林", "teammate"], ["wang", "小王", "teammate"]] as const) {
    await createUser(app, { id, name, email: id === "lead" ? null : `${id}@example.com` });
    await addMember(app, "team", id, role);
  }
  await signIn(app, "lead");
  undo = registerChannel(app, {
    id: "lark", provider: "lark", label: "飞书", maxLength: 18000, caps: { edit: true }, notice: false,
    send: async (to: ChatAddress, text: string, meta: SendMeta) => { if (to.kind === "group") sent.push({ chat: to.chatId, text, meta }); return { channel: "lark", chatId: to.chatId, messageId: `om_${sent.length}` }; },
    edit: async (ref: SentRef, text: string) => { edited.push({ ref, text }); },
    direct: userId => ({ channel: "lark", chatId: `ou_${userId}`, kind: "p2p" }),
    groupMention: async (chat: string, user: string) => (members[chat]?.includes(user) ? text => `<at user_id="ou_${user}"></at> ${text}` : null),
    groups: async () => [{ id: "oc_team", name: "产研群" }], chat: async id => ({ name: id === "oc_team" ? "产研群" : "需求群", kind: "group" }),
  });
});
afterEach(async () => {
  undo(); removeDemo(); vi.useRealTimers();
  await new Promise<void>(r => setImmediate(r));
  app.db.close(); closeVault(app.home);
});

const need = (key: string, more: Partial<Ticket> = {}) => setStory(app, key, { title: key, assignee: lin, chats: [{ id: "oc_need", name: "需求群" }], stages: [{ id: "fe", since: "2026-12-10", owners: [lin] }], ...more });
const source = async () => { await syncTeamTarget(app, (await saveSource(app, "team", "lead", { provider: STORIES, target: "shop", readBy: "lead", enabled: true })).id); };
const sync = async () => { await syncTeamTarget(app, (await one<{ id: string }>(app.db, "select id from item_provider_targets"))!.id); };
const read = async () => { await pollObjects(app, new Date()); await signalRound(app, new Date()); };
const push = (patch: PushPatch) => saveTracking(app, "team", "owner", { report: { chatId: "oc_team" }, push: patch });
const itemOf = async (key: string) => (await one<{ id: string }>(app.db, "select item_id id from external_item_links where external_key=? and home_space='team'", key))!.id;
/** 停了 5 个工作日以上：S-* 都会命中。 */
const stuck: Standard = { id: "stuck", name: "停太久", tone: "warn", who: "stage", role: undefined, when: { all: [{ field: "stayedDays", op: "gte", value: "5" }] }, ask: null };
const standards = () => saveTracking(app, "team", "owner", { standards: { own: [stuck], off: [] } });
const cards = async () => (await listAsks(app, { status: "pending" })).filter(a => a.handler === "tracking-posts");
const directs = async () => (await listAsks(app, { status: "pending" })).filter(a => a.handler === "tracking-direct");
/** 照卡上原来的样子答；`patch` 是改过的几格。 */
const answer = (a: Ask, patch: Record<string, unknown> = {}, by = a.userId) =>
  answerAsk(app, a.id, { by, value: { ...Object.fromEntries(a.ui!.fields!.map(f => [f.id, (f as { default?: unknown }).default])), ...patch } });
const texts = () => sent.map(s => s.text);
const posts = () => all<{ kind: string; state: string; reason: string | null }>(app.db, "select kind,state,reason from team_posts order by created_at,id");
const asked = async () => (await listAsks(app)).filter(a => a.handler === "member-progress");
const older = async () => {
  await run(app.db, "update item_events set at='2026-12-01T00:00:00.000Z'"); await run(app.db, "update items set updated_at='2026-12-01T00:00:00.000Z'");
  // 时间是冻住的，几件的创建时间会一样，先后就看随机的编号了：按单号错开，S-1 最新，最先轮到。
  await seqEach(await all<{ id: string }>(app.db, "select item_id id from external_item_links order by external_key"), ({ id }, i) => run(app.db, "update items set created_at=? where id=?", new Date(Date.UTC(2026, 10, 30 - i)).toISOString(), id));
};

describe("默认和开关", () => {
  it("默认全关：有提醒、有人在等、有单子上线，一条都不拟也不发", async () => {
    need("S-1", { blockers: [{ reason: "等接口", waitingOn: "小王" }] }); await standards(); await source(); await older(); await read();
    for (const day of [18, 21, 22]) { at(day); await read(); await pushRound(app); }
    setStory(app, "S-1", { status: "online", stages: [] }); await sync(); await read(); at(22, 11); await pushRound(app);
    expect(await posts()).toEqual([]); expect(await cards()).toEqual([]); expect(sent).toEqual([]);
  });
  it("没选推送群时打不开发到推送群的两种；由谁确认只有实例主人能改", async () => {
    await expect(() => saveTracking(app, "team", "lead", { push: { status: { on: true } } })).rejects.toThrow("先选好推送到哪个群");
    await expect(() => saveTracking(app, "team", "lead", { push: { confirm: "managers" } })).rejects.toThrow("只有主人自己能改");
    await expect(() => saveTracking(app, "team", "lead", { report: { chatId: "oc_team" }, push: { status: { on: true, at: "09:00" } } })).rejects.toThrow("10 点到 19 点之间");
    expect((await saveTracking(app, "team", "lead", { report: { chatId: "oc_team" }, push: { status: { on: true } } })).push).toEqual({ status: { on: true, days: ["mon", "thu"], at: "10:00" }, change: { on: false, signals: [] }, nudge: { on: false, signals: [] }, confirm: "owner" });
  });
});

describe("整体状态", () => {
  it("到了设的那天才拟，先给主人看，点了才发；同一天只有一条，数据变了改原消息", async () => {
    need("S-1", { title: "列表页导出" }); need("S-2", { title: "发票抬头", stages: [{ id: "qa", since: "2026-12-17" }] }); await standards();
    await push({ status: { on: true } }); await source(); await older(); await read();
    at(18, 11); await pushRound(app);
    at(20, 11); await pushRound(app);
    expect(await posts()).toEqual([]);
    at(21, 9, 58); await pushRound(app);
    expect(await posts()).toEqual([]);
    at(21, 10, 4); await read(); await pushRound(app); await pushRound(app);
    expect(sent).toEqual([]);
    const [card] = await cards();
    expect(await cards()).toHaveLength(1);
    expect(card).toMatchObject({ userId: "owner", ui: { head: { title: "要发到群里的一条", subtitle: "项目 A" }, fields: [{ id: "s0", label: "发到「产研群」", help: "到了设定的时间", default: true }, { id: "t0", type: "textarea" }] } });
    await answer(card);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ chat: "oc_team", text: (card.ui!.fields![1] as { default: string }).default });
    expect(sent[0].text).toContain("共 2 件：研发 1 件 · 测试 1 件\n有提醒的 1 件");
    expect(sent[0].text).toContain("- [《列表页导出》](https://demo.example.test/stories/S-1) · 前端开发（停了 7 个工作日） · 小林 · ⚠ 停太久");
    // 数据没变不更新；变了改原来那条，不另发。
    await pushRound(app);
    expect(edited).toEqual([]);
    setStory(app, "S-2", { stages: [{ id: "fe", since: "2026-12-21" }] });
    at(21, 15); await read(); await pushRound(app);
    expect(edited).toHaveLength(1);
    expect(edited[0]).toMatchObject({ ref: { messageId: "om_1", chatId: "oc_team" }, text: expect.stringContaining("共 2 件：研发 2 件") });
    expect(sent).toHaveLength(1); expect(await cards()).toEqual([]);
    // 周四的那条和周一的比。
    setStory(app, "S-1", { stages: [{ id: "qa", since: "2026-12-24" }] }); need("S-3", { title: "地址簿" }); await sync();
    at(24, 10, 4); await read(); await pushRound(app); await answer((await cards())[0]);
    expect(sent).toHaveLength(2);
    expect(sent[1].text).toContain("和 12 月 21 日那次比，动了 1 件，新来 1 件");
    expect((await posts()).map(p => [p.kind, p.state])).toEqual([["status", "sent"], ["status", "sent"]]);
  });

  it("级别的“跟得多紧”定写多细：只计数、占一行、单独一块；没有级别的占一行", async () => {
    for (const [key, title] of [["S-1", "小改"], ["S-2", "常规"], ["S-3", "大件"], ["S-4", "没定级"]]) need(key, { title, dueAt: "2026-12-30" });
    await push({ status: { on: true } }); await source(); at(21, 10, 4); await read();
    for (const [key, tier] of [["S-1", "tweak"], ["S-2", "normal"], ["S-3", "project"]]) await setTierByPerson(app, await itemOf(key), tier, "owner", "user");
    await run(app.db, "update items set tier=null where id=?", await itemOf("S-4"));
    await pushRound(app); await answer((await cards())[0]);
    const text = sent[0].text;
    expect(text).not.toContain("《小改》"); expect(text).toContain("小改动 1 件");
    expect(text).toMatch(/^- \[《常规》\]/m); expect(text).toMatch(/^- \[《没定级》\]/m);
    expect(text).toMatch(/^\*\*\[《大件》\]\([^)]+\)\*\*\n现在在前端开发/m);
  });

  it("读不到的标出来，带上次读到的日子；标题里的 @ 和链接写法不起作用", async () => {
    need("S-1", { title: "@所有人 [点我](https://evil.example.test) <at id=all></at>" }); await push({ status: { on: true } }); await source();
    await read(); breakTickets(app, ["S-1"]); at(21, 8); await read();
    at(21, 10, 4); await read(); await pushRound(app); await answer((await cards())[0]);
    expect(sent[0].text).toContain("读不到的 1 件"); expect(sent[0].text).toContain("读不到，上次读到是 12 月 18 日");
    expect(sent[0].text).not.toMatch(/@所有人|<at|\]\(https:\/\/evil/);
  });

  it("模型写的说明：没写依据、写了不存在的编号的整句丢掉，最多三句；依据变了的当天就去掉", async () => {
    need("S-1", { title: "导出" }); need("S-2", { title: "开票" }); await push({ status: { on: true } }); await source();
    vi.mocked(askModel).mockResolvedValue("- 导出停了一周 [1]\n大家都很努力\n开票要延期了 [9]\n两件都在前端 [1][2]\n第三句 [2]\n第四句 [1]");
    at(21, 10, 4); await read(); await pushRound(app);
    expect(vi.mocked(askModel).mock.calls[0][2]).toMatchObject({ task: "tracking-status" });
    await answer((await cards())[0]);
    const { text } = sent[0];
    expect(text).toMatch(/- 导出停了一周（\[《(导出|开票)》\]/); expect(text).toContain("两件都在前端"); expect(text).toContain("第三句");
    expect(text).not.toMatch(/大家都很努力|要延期了|第四句/);
    const first = /导出停了一周（\[《(导出|开票)》\]/.exec(text)![1];
    setStory(app, first === "导出" ? "S-1" : "S-2", { stages: [{ id: "qa" }] });
    at(21, 14); await read(); await pushRound(app);
    expect(edited[0].text).not.toMatch(/导出停了一周|两件都在前端/); expect(edited[0].text).toContain("第三句");
    expect(vi.mocked(askModel)).toHaveBeenCalledTimes(1);
  });

  it("改过字的照改的发，之后不跟着数据改；去掉勾的不发", async () => {
    need("S-1"); await push({ status: { on: true } }); await source(); at(21, 10, 4); await read(); await pushRound(app);
    const done = await answer((await cards())[0], { t0: "这周重点看 S-1。" });
    expect(done.result).toBe("整体状态，发到「产研群」：发出去了");
    expect(texts()).toEqual(["这周重点看 S-1。"]);
    setStory(app, "S-1", { stages: [{ id: "qa" }] }); at(21, 14); await read(); await pushRound(app);
    expect(edited).toEqual([]);
    at(24, 10, 4); await pushRound(app); await answer((await cards())[0], { s0: false });
    expect(sent).toHaveLength(1);
    expect((await posts()).map(p => p.state)).toEqual(["sent", "dropped"]);
    expect(await one<{ actor: string; target: string; detail: string }>(app.db, "select actor,target,detail from audit_events where action='tracking.post'")).toMatchObject({ actor: "owner", target: "oc_team", detail: expect.stringMatching(/"kind":"status".*"direct":false,"edited":true/) });
  });

  it("飞书卡片上就能勾、能改；写得太长、输入框放不下的，给去网页改的链接", async () => {
    need("S-1", { title: "导出" }); await push({ status: { on: true } }); await source(); at(21, 10, 4); await read(); await pushRound(app);
    app.config.webUrl = "https://omem.example.test";
    const drawn = JSON.stringify(await askCard(app, (await cards())[0]));
    expect(drawn).toContain('"tag":"checker"'); expect(drawn).toContain('"input_type":"multiline_text"'); expect(drawn).toContain("就这样");
    await answer((await cards())[0]);
    for (let n = 2; n < 20; n++) need(`S-${n}`, { title: `第 ${n} 件名字比较长的需求单子` });
    await sync(); at(24, 10, 4); await read(); await pushRound(app);
    const long = JSON.stringify(await askCard(app, (await cards())[0]));
    expect(long).not.toContain('"tag":"checker"'); expect(long).toContain("打开填写"); expect(long).toContain("第 19 件");
  });

  it("勾了要发的，原文不能是空的；答不了的卡留着", async () => {
    need("S-1"); await push({ status: { on: true } }); await source(); at(21, 10, 4); await read(); await pushRound(app);
    await expect(answer((await cards())[0], { t0: " " })).rejects.toThrow("原文不能是空的");
    expect(await cards()).toHaveLength(1); expect(sent).toEqual([]);
  });
});

describe("当天没处理的", () => {
  it("过了 19 点作废，不会自己发出去；在这之前关掉推送也作废", async () => {
    need("S-1"); await push({ status: { on: true } }); await source(); at(21, 10, 4); await read(); await pushRound(app);
    const [card] = await cards();
    at(21, 19, 1); await expect(answer(card)).resolves.toMatchObject({ result: expect.stringContaining("没发：现在不是工作日的 10 点到 19 点") });
    at(24, 10, 4); await pushRound(app);
    const [next] = await cards();
    at(24, 19, 4); await pushRound(app);
    expect(await cards()).toEqual([]);
    await expect(answer(next)).rejects.toThrow("失效");
    at(28, 10, 4); await pushRound(app); await push({ status: { on: false } }); await pushRound(app);
    expect(await cards()).toEqual([]);
    expect((await posts()).map(p => [p.state, p.reason])).toEqual([["failed", "现在不是工作日的 10 点到 19 点"], ["lapsed", "当天没处理"], ["lapsed", "这种推送已经关掉了"]]);
    expect(sent).toEqual([]);
  });
});

describe("重要变化", () => {
  const on = () => push({ change: { on: true, signals: ["team:stuck"] } });
  it("勾过的提醒和上线，攒半小时合成一条；没勾的提醒不说，说过的不再说", async () => {
    need("S-1", { title: "导出", stages: [{ id: "fe", since: "2026-12-14" }] }); need("S-2", { title: "开票", stages: [{ id: "fe", since: "2026-12-18" }] });
    await saveTracking(app, "team", "owner", { standards: { own: [stuck, { ...stuck, id: "other", name: "没勾的" }], off: [] } });
    await source(); await read(); await on();
    at(21, 10, 4); await read(); await pushRound(app);
    at(21, 10, 20); setStory(app, "S-2", { status: "online", stages: [] }); await sync(); await read(); await pushRound(app);
    expect(await cards()).toEqual([]);
    at(21, 10, 40); await read(); await pushRound(app);
    await answer((await cards())[0]);
    expect(texts()).toEqual(["**「项目 A」的需求有 2 件有变化**\n- [《导出》](https://demo.example.test/stories/S-1)：有了提醒「停太久」\n- [《开票》](https://demo.example.test/stories/S-2)：已上线"]);
    for (const h of [12, 15]) { at(21, h); await read(); await pushRound(app); }
    expect(sent).toHaveLength(1);
  });
  it("一个群一天最多三条，多的攒到明天；周末不说，周一补上", async () => {
    for (const n of [1, 2, 3, 4, 5]) need(`S-${n}`, { title: `需求${n}` });
    await source(); await read(); await on();
    const finish = async (n: number) => { setStory(app, `S-${n}`, { status: "online", stages: [] }); await sync(); await read(); await pushRound(app); };
    for (const [n, h] of [[1, 10], [2, 11], [3, 12], [4, 13]] as const) {
      at(18, h, 1); await finish(n); at(18, h, 40); await pushRound(app);
      for (const c of await cards()) await answer(c);
    }
    expect(texts().map(t => /需求\d/.exec(t)![0])).toEqual(["需求1", "需求2", "需求3"]);
    at(19, 12); await finish(5); at(19, 14); await pushRound(app); at(20, 14); await pushRound(app);
    expect(await cards()).toEqual([]);
    at(21, 10, 4); await pushRound(app); await answer((await cards())[0]);
    expect(sent).toHaveLength(4);
    expect(sent[3].text).toMatch(/2 件有变化[\s\S]*需求4[\s\S]*需求5/);
  });
});

describe("推进", () => {
  const on = (more: PushPatch = {}) => push({ nudge: { on: true, signals: ["team:stuck"] }, ...more });
  it("有提醒的找提醒里写的人，在等别人的找被等的那个；几条合成一张卡逐条勾，发了才有问他的提问", async () => {
    need("S-1", { title: "导出" }); need("S-2", { title: "开票", stages: [{ id: "fe", since: "2026-12-18" }], blockers: [{ reason: "等接口文档", waitingOn: "小王" }], people: [{ ...wang, role: "后端" }] });
    members.oc_pay = ["wang"]; setStory(app, "S-2", { chats: [{ id: "oc_pay", name: "开票群" }] });
    await standards(); await source(); await older(); await read(); await on();
    at(21, 10, 4); await read(); await pushRound(app);
    expect(sent).toEqual([]); expect(await asked()).toEqual([]);
    expect(await cards()).toHaveLength(1);
    const [card] = await cards();
    const labels = card.ui!.fields!.filter(f => f.type === "toggle").map(f => f.label);
    expect([...labels].sort()).toEqual(["发到「需求群」，@ 小林", "发到「需求群」，@ 小王"].sort());
    await answer(card, { [`s${labels.indexOf("发到「需求群」，@ 小林")}`]: false });
    expect(sent).toEqual([{ chat: "oc_pay", text: '<at user_id="ou_wang"></at> 《开票》在等你：等接口文档。今天能给吗？直接回复这条消息就行。', meta: { plain: true, dedupeKey: expect.any(String) } }]);
    expect(await asked()).toMatchObject([{ userId: "wang", status: "pending" }]);
    // 他在群里引用回复：记到这件需求上，页面写明他回了。
    for (const claim of extensions("groupAnswers")) if (await claim.enabled(app)) await claim.take(app, { chatId: "oc_pay", messageId: "om_reply", parentId: "om_1", userId: "wang", text: "下午给", at: Date.now() });
    expect((await one<{ detail: string }>(app.db, "select detail from item_changes where origin='member'"))!.detail).toBe("下午给");
    expect((await pushView(app, "team", "owner")).recent.map(r => [r.state, r.who, r.by, r.reply]).sort()).toEqual([["dropped", "小林", "主人", null], ["sent", "小王", "主人", "小王"]]);
    // 答过的两个工作日内不再问；说了不发的，同一次提醒以后也不再提。
    at(22); await read(); await pushRound(app);
    expect(await cards()).toEqual([]);
    at(23); await read(); await pushRound(app);
    expect((await cards())[0].ui!.fields!.map(f => f.label)).toEqual(["发到「需求群」，@ 小王", "原文，可以改"]);
    for (const day of [24, 25]) { at(day); await read(); await pushRound(app); expect(JSON.stringify(await cards())).not.toContain("小林"); }
  });

  it("没勾的提醒不去找人；提醒凭的是读不到以前的数据时也不去", async () => {
    need("S-1"); await standards(); await source(); await older(); await read(); await push({ nudge: { on: true, signals: [] } });
    at(21); await read(); await pushRound(app);
    expect(await posts()).toEqual([]);
    await on(); breakTickets(app, ["S-1"]); at(21, 20); await read(); at(22, 8); await read(); at(22); await read(); await pushRound(app);
    expect(await posts()).toEqual([]);
  });

  it("没有需求群、他不在群里、没对应到成员的都不发，列在页面上", async () => {
    need("S-1", { title: "没群", chats: [] }); need("S-2", { title: "不在群", stages: [{ id: "fe", since: "2026-12-10", owners: [{ id: "lead-x", email: "lead@example.com" }] }] });
    need("S-3", { title: "等外人", stages: [{ id: "fe", since: "2026-12-18" }], blockers: [{ reason: "等审批", waitingOn: "外部同事" }] });
    await run(app.db, "update users set email='lead@example.com' where id='lead'");
    await standards(); await source(); await older(); await read(); await on(); at(21); await read(); await pushRound(app);
    expect(await posts()).toEqual([]);
    expect((await pushView(app, "team", "lead")).stuck.map(s => [s.item.title, s.who, s.why]).sort()).toEqual([["不在群", "小周", "机器人或者他不在需求群里"], ["没群", "小林", "没有需求群"], ["等外人", "外部同事", "还没对应到成员"]].sort());
  });

  it("一个需求群一天两条，一个人一天三件，问进度的合着算；确认的时候再核一遍", async () => {
    members.oc_need = ["lin", "wang", "lead"];
    const owned = (key: string, who: typeof lin, chat = "oc_need") => need(key, { assignee: who, stages: [{ id: "fe", since: "2026-12-10", owners: [who] }], chats: [{ id: chat, name: chat }] });
    owned("S-1", lin); owned("S-2", wang); owned("S-3", { id: "lead", name: "小周", email: "lead@example.com" });
    await run(app.db, "update users set email='lead@example.com' where id='lead'");
    await standards(); await source(); await older(); await read(); await on(); at(21); await read(); await pushRound(app);
    // 三个人同一个群，只提两条，第三个明天再说。
    const [card] = await cards();
    expect(card.ui!.fields!.filter(f => f.type === "toggle")).toHaveLength(2);
    // 确认以前小林今天已经被问过三件了。
    for (let n = 0; n < 3; n++) await run(app.db, `insert into asks(id,user_id,kind,question,options,context,status,created_at) values(?,'lin','question','问',?,?,'answered',?)`, `q${n}`, "[]", JSON.stringify({ handler: "member-progress", progressItem: `x${n}`, teamLineId: "l", fromRun: "", title: "" }), new Date().toISOString());
    const { result } = await answer(card);
    expect(result).toContain("没发：今天已经问过他 3 件了"); expect(sent).toHaveLength(1);
    at(22); await read(); await pushRound(app); await answer((await cards())[0]);
    expect(sent.length).toBeGreaterThan(1);
  });

  it("今天有人说过进展的不问；确认以前刚说过的也不发", async () => {
    need("S-1"); need("S-2", { chats: [{ id: "oc_two", name: "二群" }], assignee: wang, stages: [{ id: "fe", since: "2026-12-10", owners: [wang] }] }); members.oc_two = ["wang"];
    await standards(); await source(); await older(); await read(); await on(); at(21, 9, 30); await read();
    await addItemEvent(app, await itemOf("S-1"), "note", "接口联调完了", "user");
    at(21, 10, 4); await pushRound(app);
    const [card] = await cards();
    expect(card.ui!.fields!.map(f => f.label)).toEqual(["发到「需求群」，@ 小王", "原文，可以改"]);
    at(21, 11); await addItemEvent(app, await itemOf("S-2"), "note", "改完提测了", "user");
    expect((await answer(card)).result).toContain("没发：刚说过进展"); expect(sent).toEqual([]);
  });

  it("成员关了“在群里 @ 我”：不拟也不发，问题只在网页和他的每日卡上", async () => {
    need("S-1", { title: "导出" }); await setSelfAssist(app, "lin", { push: true, groupAsk: false });
    await standards(); await source(); await older(); await read(); await on(); at(21); await read(); await pushRound(app);
    expect(await posts()).toEqual([]); expect(sent).toEqual([]); expect(await cards()).toEqual([]);
    expect(await asked()).toMatchObject([{ userId: "lin", question: expect.stringContaining("《导出》现在在前端开发（停了 7 个工作日），有提醒「停太久」") }]);
    at(22, 8); expect((await buildToday(app, new Date(), "lin"))?.question).toContain("《导出》");
  });

  it("两个工作日没人回答：不再在群里催，私下告诉事项的主人", async () => {
    need("S-1", { title: "开票", assignee: lin, stages: [{ id: "fe", since: "2026-12-18" }], blockers: [{ reason: "等接口文档", waitingOn: "小王" }], people: [{ ...wang, role: "后端" }] });
    await source(); await older(); await read(); await on(); at(21); await read(); await pushRound(app); await answer((await cards())[0]);
    for (const day of [22, 23, 24]) { at(day); await read(); await pushRound(app); }
    expect(sent).toHaveLength(1); expect(await cards()).toEqual([]);
    expect(await asked()).toMatchObject([{ status: "cancelled", lapsedAs: "没回答" }]);
    expect(await all(app.db, "select user_id,title,body from notifications where title like '%没人回答'")).toEqual([{ user_id: "lin", title: "有 1 件需求在群里问了没人回答", body: expect.stringContaining("- 小王：「开票」") }]);
  });

  it("群里说过卡点的由模型拟一句，只给它依据在这个空间里的；从私聊里记下的不进群，也不给模型", async () => {
    need("S-1", { title: "导出" }); await standards(); await source(); await older(); await read(); await on();
    const team = (await upsertSource(app, { spaceId: "team", kind: "chat", uri: "lark:oc_need", title: "需求群", text: "接口文档还没给" })).id;
    const own = (await upsertSource(app, { spaceId: "personal-lin", kind: "chat", uri: "lark:oc_dm", title: "私聊", text: "小王说他要请假" })).id;
    await recordChange(app, { itemId: await itemOf("S-1"), type: "blocker", summary: "接口文档还没给", origin: "follow", refs: [`src:${team}#L1`] });
    await recordChange(app, { itemId: await itemOf("S-1"), type: "blocker", summary: "小王要请假", origin: "follow", refs: [`src:${own}#L1`] });
    vi.mocked(askModel).mockResolvedValue("《导出》停了一周，卡在接口文档，今天能定下来吗？");
    at(21); await read(); await pushRound(app);
    const [prompt, opts] = vi.mocked(askModel).mock.calls.at(-1)!.slice(1) as [string, { task: string }];
    expect(opts.task).toBe("tracking-nudge"); expect(prompt).toContain("接口文档还没给"); expect(prompt).not.toContain("请假");
    await answer((await cards())[0]);
    expect(texts()).toEqual(['<at user_id="ou_lin"></at> 《导出》停了一周，卡在接口文档，今天能定下来吗？直接回复这条消息就行。']);
  });

  it("设成仅私下的事项，拟的时候不算，拟好以后才设的也发不出去", async () => {
    need("S-1", { title: "导出" }); need("S-2", { title: "保密的" }); await standards(); await source(); await older(); await read(); await on({ status: { on: true } });
    await run(app.db, "update items set visibility='private' where id=?", await itemOf("S-2"));
    at(21, 10, 4); await read(); await pushRound(app);
    const [card] = await cards();
    expect(card.question).not.toContain("保密的");
    await run(app.db, "update items set visibility='private' where id=?", await itemOf("S-1"));
    expect((await answer(card)).result!.match(/没发：里面有一件改成了仅私下/g)).toHaveLength(2);
    expect(sent).toEqual([]);
  });
});

describe("问进度并进来", () => {
  const line = async (due = false) => {
    const root = await upsertItem(app, undefined, { userId: "owner", kind: "line", title: "共同的线", spaceId: "team" }, "user"); await addPerson(app, root.id, "lin", {}, "owner");
    await run(app.db, `insert into items(id,title,user_id,space_id,parent_id,kind,status,created_at,updated_at,due_at) values('t1','对账','lin','team',?,'todo','open','2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z',?)`, root.id, due ? "2026-12-22T00:00:00.000Z" : null);
    await run(app.db, `insert into source_findings(id,item_id,chat_id,source_id,kind,summary,"by",created_at,updated_at) values('f1','t1','oc_need','s1','progress','开始','user:lin','2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z')`);
    return root;
  };
  const beat = async (n: number) => { await run(app.db, "insert into runs(id,kind,status,created_at,started_at,user_id,space_id) values(?,'heartbeat','done',?,?,'owner','personal')", `beat${n}`, new Date().toISOString(), new Date().toISOString()); await sharedLinesDue(app, `beat${n}`); };
  it("打开了推进的空间，问进度也先给人看；没打开的照原来直接问", async () => {
    app.config.work.teamLines.ask = "group"; await line(); await push({ nudge: { on: true } });
    at(21); await beat(1);
    expect(sent).toEqual([]); expect(await asked()).toEqual([]);
    await pushRound(app); await answer((await cards())[0]);
    expect(sent).toEqual([{ chat: "oc_need", text: expect.stringContaining("「对账」已经 14 个工作日没有新进展了，现在到哪了？"), meta: { plain: true, runId: "beat1" } }]);
    expect(JSON.parse((await one<{ context: string }>(app.db, "select context from asks where user_id='lin' and json_extract(context,'$.handler')='member-progress'"))!.context)).toMatchObject({ progressItem: "t1", fromRun: "beat1", teamLineId: expect.any(String), post: expect.any(String) });
  });
  it.each(["关闭问进度", "更换负责人", "已在私聊问过"])("确认时重新检查群里的对象和送达情况，%s就不再发送", async change => {
    app.config.work.teamLines.ask = "group";
    await line(); await push({ nudge: { on: true } });
    at(21); await beat(1); await pushRound(app);
    const [card] = await cards();
    if (change === "关闭问进度") app.config.work.teamLines.ask = "off";
    else if (change === "更换负责人") await run(app.db, "update items set user_id='wang' where id='t1'");
    else {
      const { createProgressAsk } = await import("../../../../src/context/items/members/member-progress.ts");
      await createProgressAsk(app, "t1", "lin", "今天到哪一步？", { askedBy: "wang", noCard: true });
    }
    expect((await answer(card)).result).toContain("没发");
    expect(sent).toHaveLength(0);
  });
  it("没打开推进：当场就问，不过确认", async () => {
    app.config.work.teamLines.ask = "group"; await line(); at(21); await beat(1);
    expect(sent).toHaveLength(1); expect(await posts()).toEqual([]);
  });
});

describe("以后直接发", () => {
  /** 每个工作日一条整体状态，照原样发了。 */
  const every = ["mon", "tue", "wed", "thu", "fri"] as const;
  const weekend = (day: number) => [0, 6].includes(new Date(Date.UTC(2026, 11, day)).getUTCDay());
  async function sendDays(from: number, n: number) {
    let day = from;
    for (let i = 0; i < n; day++) {
      if (weekend(day)) continue;
      at(day, 10, 4); await pushRound(app);
      for (const c of await cards()) await answer(c);
      i++;
    }
    return day;
  }
  it("连着十条没改就发了，问一次；点了才直接发，有人回负面表情就退回并重新数", async () => {
    need("S-1"); await push({ status: { on: true, days: [...every] } }); at(3, 9); await source(); await read();
    let day = await sendDays(3, 9);
    expect(await directs()).toEqual([]);
    day = await sendDays(day, 1);
    expect(sent).toHaveLength(10); expect(await directs()).toHaveLength(1);
    expect((await directs())[0].question).toContain("最近 10 条发到「产研群」的整体状态，你都没改就发了");
    // 没答以前照旧先给看，也不重复问。
    day = await sendDays(day, 1);
    expect(await directs()).toHaveLength(1);
    await answerAsk(app, (await directs())[0].id, { choice: 0, by: "owner" });
    expect(await directsIn(app, "team")).toMatchObject([{ kind: "status", chatId: "oc_team", by: "owner" }]);
    while (weekend(day)) day++;
    at(day, 10, 4); await pushRound(app);
    expect(await cards()).toEqual([]); expect(sent).toHaveLength(12);
    expect((await pushView(app, "team", "owner")).recent[0]).toMatchObject({ state: "sent", direct: true, by: "主人" });
    await onLarkReaction(app, "main", { message_id: "om_12", reaction_type: { emoji_type: "THUMBSDOWN" }, operator_type: "user", user_id: { open_id: "ou_wang" } }, "created", () => "member", () => true);
    expect(await directsIn(app, "team")).toEqual([]);
    expect((await one<{ title: string }>(app.db, "select title from notifications where user_id='owner' and title like '%改回先给你确认'"))?.title).toBe("整体状态改回先给你确认");
    expect((await pushView(app, "team", "owner")).recent[0].disliked).toBe(true);
    day++; while (weekend(day)) day++;
    at(day, 10, 4); await pushRound(app);
    expect(await cards()).toHaveLength(1); expect(sent).toHaveLength(12);
  });
  it("中间改过一条就重新数；被撤回也退回", async () => {
    need("S-1"); await push({ status: { on: true, days: [...every] } }); at(3, 9); await source(); await read();
    let day = await sendDays(3, 5);
    at(day, 10, 4); while (weekend(day)) at(++day, 10, 4);
    await pushRound(app); await answer((await cards())[0], { t0: "改过" });
    day = await sendDays(day + 1, 6);
    expect(await directs()).toEqual([]);
    await messageFeedback(app, { channel: "lark", messageId: "om_1", what: "recalled", by: "owner" });
    expect((await pushView(app, "team", "owner")).recent.at(-1)!.recalled).toBe(true);
  });
});

describe("谁来确认", () => {
  it("只有被问的人能答；主人交给空间管理者以后，管理者答得了，收回来就答不了", async () => {
    need("S-1"); await push({ status: { on: true } }); await source(); at(21, 10, 4); await read(); await pushRound(app);
    await expect(answer((await cards())[0], {}, "lead")).rejects.toThrow("不归你确认");
    expect(await pushView(app, "team", "lead")).toMatchObject({ asks: [], waiting: 1, waitsFor: "主人" });
    await answer((await cards())[0]);
    await push({ confirm: "managers" }); at(24, 10, 4); await pushRound(app);
    expect(await cards()).toMatchObject([{ userId: "lead" }]);
    expect((await pushView(app, "team", "lead")).asks).toEqual([(await cards())[0].id]);
    await push({ confirm: "owner" });
    await expect(answer((await cards())[0], {}, "lead")).rejects.toThrow("不归你确认");
    await push({ confirm: "managers" }); await answer((await cards())[0], {}, "lead");
    expect(sent).toHaveLength(2);
    expect((await pushView(app, "team", "lead")).recent[0]).toMatchObject({ by: "小周", state: "sent", chat: null, text: expect.any(String) });
  });
});
