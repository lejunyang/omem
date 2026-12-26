import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownBotMoved } from "../../../../src/adapters/channels/lark/bot/own-bot-moved.ts";
import { askCard } from "../../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import { addPerson } from "../../../../src/context/items/members/people.ts";
import { syncTeamTarget } from "../../../../src/context/items/providers.ts";
import { getItem, upsertItem } from "../../../../src/context/items/store.ts";
import { joinRound } from "../../../../src/context/items/tracking/groups/join.ts";
import { itemGroups } from "../../../../src/context/items/tracking/groups/view.ts";
import { pushRound } from "../../../../src/context/items/tracking/push/round.ts";
import { saveTracking } from "../../../../src/context/items/tracking/settings.ts";
import { saveSource } from "../../../../src/context/items/tracking/sources.ts";
import { itemMaterials } from "../../../../src/context/items/work/materials.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, linkIdentity } from "../../../../src/core/users.ts";
import { now } from "../../../../src/core/util.ts";
import { chatSettings } from "../../../../src/kernel/agent/session/threads.ts";
import { answerAsk, listAsks, type Ask } from "../../../../src/kernel/asks/asks.ts";
import { registerChannel } from "../../../../src/kernel/channels/registry.ts";
import { chatBinding } from "../../../../src/kernel/identity/capture-space.ts";
import { forgetReaders } from "../../../../src/kernel/identity/chat-readers.ts";
import { scopesFor } from "../../../../src/kernel/identity/features.ts";
import { setSelfAssist } from "../../../../src/kernel/identity/member-assist.ts";
import { saveRole } from "../../../../src/kernel/identity/permissions.ts";
import { closeVault, storeConnection } from "../../../../src/kernel/identity/vault.ts";
import { attachObject, pollObjects } from "../../../../src/loops/flows/plugins/objects.ts";
import { buildUrl, installDemo, removeDemo, setBuild, setStory, signIn, STORIES } from "../../../fixtures/demo-delivery.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** 假飞书：每个群里有谁（omem 的用户）、有没有外部人员、加人时飞书怎么答。真的规则和提问照常跑。 */
type Chat = { name: string; people: string[]; bot?: boolean; external?: boolean; answer?: "pending" | "refuse" };
let app: App, chats: Record<string, Chat>, calls: { who: string; what: string }[], sent: { chatId: string; text: string }[], undo: () => void;
const lin = { id: "xiaolin", name: "小林", email: "lin@example.com" };

function fakeFeishu() {
  setLarkCliForTests(async (args, _cwd, as) => {
    const who = as ?? "owner", id = args[args.indexOf("--chat-id") + 1] ?? "", chat = chats[/chats\/([^/]+)\/members/.exec(args[2] ?? "")?.[1] ?? id];
    if (args[1] === "chats") { calls.push({ who, what: "look" }); return { data: { chat_mode: "group", name: chat.name, external: !!chat.external } }; }
    if (args[0] === "api") return { data: { is_in_chat: chat.people.includes(who) } };
    if (args[1] !== "chat.members") throw new Error(`没料到的调用：${args.join(" ")}`);
    calls.push({ who, what: `add ${id}` });
    expect(JSON.parse(args[args.indexOf("--data") + 1])).toEqual({ id_list: ["cli_omem"] });
    if (chat.answer === "refuse") throw new Error("只有群主能加人");
    if (chat.answer === "pending") return { data: { pending_approval_id_list: ["cli_omem"] } };
    chat.bot = true;
    return { data: {} };
  });
  undo = registerChannel(app, {
    id: "lark", provider: "lark", label: "飞书", maxLength: 4000, caps: {},
    send: async (to, text) => { if (to.kind === "group") sent.push({ chatId: to.chatId, text }); return { channel: "lark", chatId: to.chatId, messageId: "om_1" }; },
    direct: userId => ({ channel: "lark", chatId: `ou_${userId}`, kind: "p2p" }),
    inChat: async id => !!chats[id]?.bot,
  });
}
const allow = (userId: string) => storeConnection(app, { userId, provider: "lark", accountId: `acc_${userId}`, accountName: userId, scopes: scopesFor("lark", ["messages", "chat-invite"]), accessToken: "test-token" });
const inGroup = async (userId: string, chatId: string) => { await run(app.db, "insert into lark_chat_members(chat_id,user_id,listed_at) values(?,?,?)", chatId, userId, now()); forgetReaders(app); };
const asks = async (handler: string) => (await listAsks(app, { status: "pending" })).filter(a => a.handler === handler);
/** 进群后要说的那句，和别的推送一样等推送那一轮给主人看（push/）。 */
const hellos = async () => (await all<{ text: string }>(app.db, "select text from team_posts where kind='hello' order by created_at")).map(p => p.text);
const answer = (a: Ask, choice: number) => answerAsk(app, a.id, { choice, by: a.userId });
const itemOf = async (key: string) => getItem(app, (await one<{ id: string }>(app.db, "select item_id id from external_item_links where external_key=?", key))!.id);
const added = () => calls.filter(c => c.what.startsWith("add"));
const audits = async () => (await all<{ actor: string; target: string; detail: string }>(app.db, "select actor,target,detail from audit_events where action='lark.invite-own-bot' order by id")).map(r => ({ who: r.actor, chat: r.target, ...JSON.parse(r.detail) as { via: string; item: string; result: string } }));
const view = async (key: string, viewer = "owner") => (await itemGroups(app, await itemOf(key), viewer))!.groups;
/** 工作日上午，每天看全部的那一次。 */
const morning = (day = 21) => joinRound(app, new Date(`2026-12-${day}T03:00:00Z`));
/** 改完单子，定时读一遍，再看这一轮要不要进群。 */
async function poll(min = 0) { await pollObjects(app, new Date(Date.now() + min * 60_000)); await joinRound(app, new Date("2026-12-20T03:00:00Z")); }

beforeEach(async () => {
  app = await testApp();
  app.config.timezone = "Asia/Shanghai";
  Object.assign(testLarkConfig(app), { enabled: true, appId: "cli_omem", ownerOpenId: "ou_owner" });
  await installDemo(app);
  await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  await saveRole(app, { id: "teammate", name: "组员", scope: "space", permissions: ["space.read", "source.write", "memory.write", "items.view", "work.view"] });
  for (const [id, name] of [["lead", "小周"], ["lin", "小林"], ["wang", "小王"]] as const) {
    await createUser(app, { id, name, email: id === "lin" ? "lin@example.com" : null });
    await addMember(app, "team", id, "teammate");
    await linkIdentity(app, id, "lark", `ou_${id}`);
  }
  await signIn(app, "lead");
  chats = { oc_need: { name: "导出需求群", people: [] } }; calls = []; sent = [];
  fakeFeishu();
  setStory(app, "S-1", { title: "列表页导出", assignee: lin, stages: [{ id: "fe" }], chats: [{ id: "oc_need", name: "导出需求群" }] });
  await saveTracking(app, "team", "owner", { join: { enabled: true, perDay: 10, asOwner: true } });
  await syncTeamTarget(app, (await saveSource(app, "team", "lead", { provider: STORIES, target: "shop", readBy: "lead", enabled: true })).id);
});
afterEach(async () => {
  undo(); setLarkCliForTests(null); removeDemo();
  await new Promise<void>(r => setImmediate(r));
  app.db.close(); closeVault(app.home);
});

describe("用谁的身份", () => {
  it("本人在群里：读完单子当轮就拉进去，群归到这个空间、挂上事项，那句话先给本人看", async () => {
    chats.oc_need.people = ["owner", "lin"];
    await poll();
    expect(added()).toEqual([{ who: "owner", what: "add oc_need" }]);
    expect(await audits()).toEqual([expect.objectContaining({ who: "owner", chat: "oc_need", via: "tracking", space: "team", item: (await itemOf("S-1")).id, name: "导出需求群", result: "joined" })]);
    expect(await chatBinding(app, "lark", "oc_need")).toBe("team");
    const [m] = (await itemMaterials(app, (await itemOf("S-1")).id)).filter(x => x.kind === "source");
    expect(await one(app.db, "select space_id,uri,title,kind,text from sources where id=?", m.ref)).toEqual({ space_id: "team", uri: "lark:oc_need", title: "导出需求群", kind: "chat", text: "" });
    expect(await view("S-1")).toEqual([{ id: "oc_need", name: "导出需求群", state: "in", text: "机器人在群里" }]);
    // 没点发之前群里什么都没有。
    expect(await hellos()).toHaveLength(1);
    expect(sent).toEqual([]);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-21T03:00:00Z") });
    await pushRound(app);
    const [hello] = await asks("tracking-posts");
    expect(hello).toMatchObject({ userId: "owner", ui: { fields: [{ id: "s0", label: "发到「导出需求群」" }, { id: "t0" }] } });
    expect(sent).toEqual([]);
    expect((await answerAsk(app, hello.id, { by: "owner", value: { s0: true, t0: (await hellos())[0] } })).result).toBe("进群后的第一句，发到「导出需求群」：发出去了");
    vi.useRealTimers();
    expect(sent).toEqual([{ chatId: "oc_need", text: "我是为《列表页导出》来的，主人让我来的；不需要的话把我移出去就行，我不会再自己进来。" }]);
    await poll(30); await morning();
    expect(added()).toHaveLength(1);
    expect(await hellos()).toHaveLength(1);
  });

  it("本人不在：用打开了开关、在群里的成员的；没打开开关的、没授权拉人的都不用，也不拿他们的登录去看", async () => {
    chats.oc_need.people = ["lin", "wang", "lead"];
    for (const id of ["lead", "wang"]) await inGroup(id, "oc_need");
    await allow("lead");
    await setSelfAssist(app, "wang", { joinGroups: true });
    await poll();
    expect(added()).toEqual([]);
    expect(new Set(calls.map(c => c.who))).toEqual(new Set(["owner"]));
    await allow("wang");
    await answer((await asks("tracking-pull"))[0], 1);
    await morning();
    expect(added()).toEqual([{ who: "wang", what: "add oc_need" }]);
    expect((await audits()).map(a => [a.who, a.result])).toEqual([["wang", "joined"]]);
  });

  it("omem 从没见过的群：这件需求自己的人开了开关，用他自己的登录看一眼就能拉；不相干的人不去看", async () => {
    chats.oc_need.people = ["lin", "wang"];
    for (const id of ["lin", "wang"]) { await allow(id); await setSelfAssist(app, id, { joinGroups: true }); }
    await poll();
    expect(added()).toEqual([{ who: "lin", what: "add oc_need" }]);
    expect(calls.some(c => c.who === "wang")).toBe(false);
  });

  it("都不行时私聊负责人一张卡：没授权先去授权，点了用他的身份拉；进群后说是他让来的", async () => {
    chats.oc_need.people = ["lin"];
    await poll();
    const [card] = await asks("tracking-pull");
    expect(card).toMatchObject({ userId: "lin", options: [{ label: "拉进来" }, { label: "不用" }] });
    expect(card.question).toContain("把 omem 的机器人拉进「导出需求群」");
    expect(card.ui?.links?.[0]).toMatchObject({ text: "授权“拉人进群”", url: expect.stringContaining("features=chat-invite") });
    expect(await view("S-1", "lin")).toMatchObject([{ state: "waiting", text: "已经私聊请小林拉它进去，还没回" }]);
    await expect(answerAsk(app, card.id, { choice: 0, by: "wang" })).rejects.toThrow("只有被问的人");
    await expect(answer(card, 0)).rejects.toThrow("先授权");
    await allow("lin");
    await poll(30); await morning();
    expect(await asks("tracking-pull")).toHaveLength(1);
    expect((await answer(card, 0)).result).toBe("机器人进群了");
    expect(added()).toEqual([{ who: "lin", what: "add oc_need" }]);
    expect((await hellos())[0]).toContain("我是为《列表页导出》来的，小林让我来的");
  });

  it("点了“不用”，这个群不再问他；没有别的人能拉就写明", async () => {
    await poll();
    expect((await answer((await asks("tracking-pull"))[0], 1)).result).toBe("记下了，这个群不再问你");
    await morning(); await morning(22);
    expect(await asks("tracking-pull")).toEqual([]);
    expect(added()).toEqual([]);
    expect(await view("S-1")).toMatchObject([{ state: "out", text: "没有人能拉：主人不在群里，群里也没有同意用自己身份拉它的人" }]);
  });

  it("点的人自己不在群里：不拉，写在卡上", async () => {
    await allow("lin");
    await poll();
    expect((await answer((await asks("tracking-pull"))[0], 0)).result).toBe("没拉成：你不在这个群里，或者登录后看不到它");
    expect(added()).toEqual([]);
  });
});

describe("请负责人拉的卡片", () => {
  const story = async (key: string, chat: string, title: string) => {
    chats[chat] = { name: `${title}群`, people: ["lin"] };
    setStory(app, key, { title, assignee: lin, chats: [{ id: chat, name: `${title}群` }] });
    await syncTeamTarget(app, (await one<{ id: string }>(app.db, "select id from item_provider_targets"))!.id);
  };
  const state = async (key: string) => (await view(key))[0].text;

  it("一轮里有几个群就合成一张，逐个勾：勾上的拉，没勾的不再问；当天不发第二张，下个工作日再问", async () => {
    chats.oc_need.people = ["lin"]; await allow("lin");
    await story("S-2", "oc_two", "发票抬头"); await story("S-3", "oc_three", "地址簿去重");
    await poll();
    expect(await asks("tracking-pull")).toHaveLength(1);
    const [card] = await asks("tracking-pull");
    expect(card).toMatchObject({ userId: "lin", options: [], ui: { submitLabel: "拉进勾上的" } });
    // 飞书上就能逐个勾，不用去网页。
    const drawn = JSON.stringify(await askCard(app, card));
    expect(drawn).toContain("拉进勾上的");
    expect(drawn.match(/"tag":"checker"/g)).toHaveLength(3);
    const labels = card.ui!.fields!.map(f => f.label), at = (name: string) => `g${labels.findIndex(l => l.includes(name))}`;
    expect([...labels].sort()).toEqual(["「发票抬头群」：《发票抬头》", "「地址簿去重群」：《地址簿去重》", "「导出需求群」：《列表页导出》"].sort());

    await story("S-4", "oc_four", "售后进度");
    await poll(30);
    expect(await asks("tracking-pull")).toHaveLength(1);
    expect(await state("S-4")).toBe("今天已经请小林拉过别的群，下个工作日再问这一个");

    // 有一个群他自己先把机器人加进去了：卡片留着，别的照样能答。
    chats.oc_three.bot = true;
    await ownBotMoved(app, "main", { chat_id: "oc_three", operator_id: { open_id: "ou_lin" } }, true);
    expect(await asks("tracking-pull")).toHaveLength(1);
    const done = await answerAsk(app, card.id, { value: { [at("导出需求群")]: true, [at("发票抬头群")]: false, [at("地址簿去重群")]: true }, by: "lin" });
    expect(done.result!.split("\n").sort()).toEqual(["「发票抬头群」：记下了，这个群不再问你", "「地址簿去重群」：机器人已经在群里了", "「导出需求群」：机器人进群了"].sort());
    expect(added()).toEqual([{ who: "lin", what: "add oc_need" }]);

    await morning();
    expect(await asks("tracking-pull")).toHaveLength(1);
    expect((await asks("tracking-pull"))[0]).toMatchObject({ options: [{ label: "拉进来" }, { label: "不用" }], question: expect.stringContaining("售后进度群") });
    expect(await state("S-2")).toContain("没有人能拉");
  });

  it("勾了几个但今天的次数不够：先进得了的，剩下的写明，之后再请他", async () => {
    chats.oc_need.people = ["lin"]; await allow("lin");
    await story("S-2", "oc_two", "发票抬头");
    await poll();
    await saveTracking(app, "team", "lead", { join: { perDay: 1 } });
    const done = await answerAsk(app, (await asks("tracking-pull"))[0].id, { value: { g0: true, g1: true }, by: "lin" });
    expect(done.result!.split("\n").map(l => l.split("：")[1])).toEqual(["机器人进群了", "今天自动进群的次数用完了，之后再试"]);
    expect(added()).toHaveLength(1);
    await saveTracking(app, "team", "lead", { join: { perDay: 5 } });
    await morning();
    expect(await asks("tracking-pull")).toHaveLength(1);
  });
});

describe("本人的身份", () => {
  it("本人没允许过就跳过他，不看也不拉，直接往后试；允许了才用", async () => {
    chats.oc_need.people = ["owner", "lin"];
    await saveTracking(app, "team", "owner", { join: { asOwner: false } });
    await poll();
    expect(calls).toEqual([]);
    expect(await asks("tracking-pull")).toMatchObject([{ userId: "lin" }]);
    await answer((await asks("tracking-pull"))[0], 1);
    expect(await view("S-1")).toMatchObject([{ text: "没有人能拉：主人还没有允许用他的身份，群里也没有同意用自己身份拉它的人" }]);
    await saveTracking(app, "team", "owner", { join: { asOwner: true } });
    await morning();
    expect(added()).toEqual([{ who: "owner", what: "add oc_need" }]);
  });
});

describe("边界", () => {
  it("只进单子绑定的群；没打开开关的空间、手动挂上的别的单子的群都不进", async () => {
    chats.oc_need.people = ["owner"]; chats.oc_other = { name: "别的群", people: ["owner"] };
    await saveTracking(app, "team", "lead", { join: { enabled: false, perDay: 10 } });
    await poll(); await morning();
    expect(calls).toEqual([]);
    expect(await view("S-1")).toMatchObject([{ state: "out", text: "机器人不在群里。这个空间没有打开自动进群" }]);
    await saveTracking(app, "team", "lead", { join: { enabled: true, perDay: 10 } });
    await morning(22);
    expect(added().map(c => c.what)).toEqual(["add oc_need"]);
    // 换成单子上没有群，事项上手动挂着的开发单绑了一个：那不是这件需求的群。
    setStory(app, "S-1", { chats: [] });
    setBuild(app, "D-1", { title: "别人的开发单", chats: [{ id: "oc_other", name: "别的群" }] }); await signIn(app, "lin");
    await poll(30);
    await attachObject(app, (await itemOf("S-1")).id, buildUrl("D-1"), "lin");
    await morning(23);
    expect(added()).toHaveLength(1);
  });

  it("卡片发出去以后有人自己把机器人加进来：卡作废，照样归到空间、挂上，说是那个人让来的", async () => {
    await poll();
    chats.oc_need.bot = true;
    await ownBotMoved(app, "main", { chat_id: "oc_need", operator_id: { open_id: "ou_wang" } }, true);
    expect(await asks("tracking-pull")).toEqual([]);
    expect(await audits()).toEqual([]);
    expect(await chatBinding(app, "lark", "oc_need")).toBe("team");
    expect((await hellos())[0]).toContain("小王让我来的");
    // 和需求无关的群，进了什么都不做。
    await ownBotMoved(app, "main", { chat_id: "oc_else", operator_id: { open_id: "ou_wang" } }, true);
    expect(await hellos()).toHaveLength(1);
    expect(await chatBinding(app, "lark", "oc_else")).toBeUndefined();
  });

  it("结束了的单子不进，还没答的卡也作废", async () => {
    await poll();
    expect(await asks("tracking-pull")).toHaveLength(1);
    await upsertItem(app, (await itemOf("S-1")).id, { status: "done" }, "user");
    chats.oc_need.people = ["owner"];
    await morning();
    expect(await asks("tracking-pull")).toEqual([]);
    expect(added()).toEqual([]);
  });

  it("有外部人员先问本人：同意了才拉，用的是原来那个人的身份；不同意就不再进", async () => {
    Object.assign(chats.oc_need, { people: ["lin"], external: true });
    await allow("lin"); await setSelfAssist(app, "lin", { joinGroups: true });
    await poll(); await morning();
    expect(added()).toEqual([]);
    expect(await asks("tracking-external")).toHaveLength(1);
    expect((await asks("tracking-external"))[0]).toMatchObject({ userId: "owner" });
    expect(await view("S-1", "lin")).toMatchObject([{ state: "waiting", text: "群里有外部人员，等主人确认" }]);
    expect((await answer((await asks("tracking-external"))[0], 0)).result).toBe("机器人进群了");
    expect(added()).toEqual([{ who: "lin", what: "add oc_need" }]);

    chats.oc_two = { name: "外部联调群", people: ["owner"], external: true };
    setStory(app, "S-1", { chats: [{ id: "oc_two", name: "外部联调群" }] });
    await poll(30);
    await answer((await asks("tracking-external"))[0], 1);
    await morning(22);
    expect(await asks("tracking-external")).toEqual([]);
    expect(added()).toHaveLength(1);
    expect(await view("S-1")).toMatchObject([{ text: "群里有外部人员，主人没有让机器人进去" }]);
  });

  it("被移出过的群不再自动进；人把它拉回来就清掉", async () => {
    chats.oc_need.people = ["owner"];
    await poll();
    chats.oc_need.bot = false;
    await ownBotMoved(app, "main", { chat_id: "oc_need" }, false);
    expect((await chatSettings(app, "lark", "oc_need")).botRemovedAt).toBeTruthy();
    expect((await chatSettings(app, "lark", "oc_need")).spaceId).toBe("team");
    await morning(); await morning(22);
    expect(added()).toHaveLength(1);
    expect(await view("S-1")).toMatchObject([{ state: "out", text: expect.stringContaining("被移出过") }]);
    chats.oc_need.bot = true;
    await ownBotMoved(app, "main", { chat_id: "oc_need", operator_id: { open_id: "ou_lin" } }, true);
    expect((await chatSettings(app, "lark", "oc_need")).botRemovedAt).toBeUndefined();
    expect(await view("S-1")).toMatchObject([{ state: "in" }]);
  });

  it("断线时被移出、事件没收到：下一次看发现不在了，也记成被移出", async () => {
    chats.oc_need.people = ["owner"];
    await poll();
    chats.oc_need.bot = false;
    await morning(); await morning(22);
    expect(added()).toHaveLength(1);
    expect((await chatSettings(app, "lark", "oc_need")).botRemovedAt).toBeTruthy();
  });

  it("要群管理员批准：记下来不反复试，机器人进群的事件到了改成已进", async () => {
    Object.assign(chats.oc_need, { people: ["owner"], answer: "pending" });
    await poll(); await morning(); await morning(22);
    expect(added()).toHaveLength(1);
    expect(await view("S-1")).toMatchObject([{ state: "waiting", text: "等群管理员批准，用的是主人的身份" }]);
    expect((await itemMaterials(app, (await itemOf("S-1")).id)).some(m => m.kind === "source")).toBe(false);
    chats.oc_need.bot = true;
    await ownBotMoved(app, "main", { chat_id: "oc_need", operator_id: { open_id: "ou_wang" } }, true);
    expect((await audits()).map(a => [a.who, a.result])).toEqual([["owner", "pending"], ["owner", "joined"]]);
    expect((await itemMaterials(app, (await itemOf("S-1")).id)).some(m => m.kind === "source")).toBe(true);
    expect(await hellos()).toHaveLength(1);
  });

  it("飞书没让进：当天不拿同一个人的身份再试，审计里有原因", async () => {
    Object.assign(chats.oc_need, { people: ["owner"], answer: "refuse" });
    await poll();
    setStory(app, "S-1", { stages: [{ id: "be" }] });
    await poll(30);
    expect(added()).toHaveLength(1);
    expect(await audits()).toEqual([expect.objectContaining({ result: "failed", error: "只有群主能加人" })]);
  });

  it("点卡片只管这一次：没拉成，之后不再拿他的身份自己试，也不再问；有外部人员时等本人同意了再用", async () => {
    Object.assign(chats.oc_need, { people: ["lin"], answer: "refuse" });
    await allow("lin");
    await poll();
    expect((await answer((await asks("tracking-pull"))[0], 0)).result).toBe("没拉进去：只有群主能加人");
    await run(app.db, "update audit_events set at='2026-01-01' where action='lark.invite-own-bot'");
    await morning(); await morning(22);
    expect(added()).toHaveLength(1);
    expect(await asks("tracking-pull")).toEqual([]);

    chats.oc_two = { name: "外部联调群", people: ["lin"], external: true };
    setStory(app, "S-1", { chats: [{ id: "oc_two", name: "外部联调群" }] });
    await poll(30); await morning(23);
    expect((await answer((await asks("tracking-pull"))[0], 0)).result).toBe("群里有外部人员，先去问主人了，同意后就用你的身份拉");
    expect(added()).toHaveLength(1);
    expect((await answer((await asks("tracking-external"))[0], 0)).result).toBe("机器人进群了");
    expect(added()[1]).toEqual({ who: "lin", what: "add oc_two" });
  });

  it("每个空间每天的上限：满了就停，写明；满了以后点卡片也不进，卡还留着", async () => {
    await poll();
    const [card] = await asks("tracking-pull");
    await allow("lin");
    await saveTracking(app, "team", "lead", { join: { enabled: true, perDay: 1 } });
    chats.oc_two = { name: "改版需求群", people: ["owner"] }; chats.oc_three = { name: "三号需求群", people: ["owner"] };
    setStory(app, "S-3", { title: "三号需求", chats: [{ id: "oc_three", name: "三号需求群" }] });
    setStory(app, "S-2", { title: "客户端改版", assignee: lin, chats: [{ id: "oc_two", name: "改版需求群" }] });
    await syncTeamTarget(app, (await one<{ id: string }>(app.db, "select id from item_provider_targets"))!.id);
    await poll(30);
    expect(added()).toHaveLength(1);
    const full = (await view("S-2"))[0].state === "in" ? "S-3" : "S-2";
    expect(await view(full)).toMatchObject([{ text: "今天自动进群的次数用完了，明天再试" }]);
    chats.oc_need.people = ["lin"];
    await expect(answer(card, 0)).rejects.toThrow("今天已经进了 1 个群，到上限了");
    expect(await asks("tracking-pull")).toHaveLength(1);
  });

  it("已经归到别的空间的群不改归属，也不挂过来", async () => {
    await createSpace(app, { id: "other", name: "项目 B", kind: "project" });
    await run(app.db, `insert into chat_settings(channel,chat_id,settings) values('lark','oc_need','{"spaceId":"other"}')`);
    chats.oc_need.people = ["owner"];
    await poll();
    expect(added()).toHaveLength(1);
    expect(await chatBinding(app, "lark", "oc_need")).toBe("other");
    expect((await itemMaterials(app, (await itemOf("S-1")).id)).some(m => m.kind === "source")).toBe(false);
  });

  it("没接飞书时整个不跑", async () => {
    undo();
    chats.oc_need.people = ["owner"];
    await poll(); await morning();
    expect(calls).toEqual([]);
    expect(await itemGroups(app, await itemOf("S-1"), "owner")).toBeNull();
    fakeFeishu();
  });
});

describe("群在哪", () => {
  it("单子没绑群时看事项上挂着的，再看提需求的那个；私聊不算；共同的线看线上挂着的", async () => {
    setStory(app, "S-1", { chats: [] });
    const chat = async (id: string, mode = "group") => (await upsertSource(app, { spaceId: "team", uri: `lark:${id}`, title: `群 ${id}`, kind: "chat", text: "一句话", meta: { chatId: id, chatMode: mode } })).id;
    for (const id of ["oc_ask", "oc_side", "oc_line", "oc_p2p"]) chats[id] = { name: `群 ${id}`, people: ["owner"] };
    await poll();
    expect(await view("S-1")).toEqual([]);
    const id = (await itemOf("S-1")).id;
    await upsertItem(app, id, { sourceRefs: [`src:${await chat("oc_ask")}#L1`, `src:${await chat("oc_p2p", "p2p")}#L1`] }, "user");
    expect((await view("S-1")).map(g => g.id)).toEqual(["oc_ask"]);
    await run(app.db, "insert into item_materials(item_id,kind,ref,label,meta,added_by,created_at) values(?,'source',?,'群','{}','user',?)", id, await chat("oc_side"), now());
    expect((await view("S-1")).map(g => g.id)).toEqual(["oc_side"]);
    const line = await upsertItem(app, undefined, { title: "导出改造", kind: "line", spaceId: "team", userId: "lin" }, "user");
    await addPerson(app, line.id, "wang", {}, "lin");
    await run(app.db, "insert into item_materials(item_id,kind,ref,label,meta,added_by,created_at) values(?,'source',?,'群','{}','user',?)", line.id, await chat("oc_line"), now());
    await morning();
    expect(added().map(c => c.what).sort()).toEqual(["add oc_line", "add oc_side"]);
  });

  it("两件需求共用一个群：只进一次，两件都挂上；后来的第三件也挂上", async () => {
    chats.oc_need.people = ["owner"];
    const target = (await one<{ id: string }>(app.db, "select id from item_provider_targets"))!.id;
    const story = async (key: string) => { setStory(app, key, { title: key, chats: [{ id: "oc_need", name: "导出需求群" }] }); await syncTeamTarget(app, target); };
    await story("S-2"); await poll(); await story("S-3"); await poll(30);
    expect(added()).toHaveLength(1);
    for (const key of ["S-1", "S-2", "S-3"]) expect((await itemMaterials(app, (await itemOf(key)).id)).filter(m => m.kind === "source")).toHaveLength(1);
    expect(await hellos()).toHaveLength(1);
  });

  it("群名只给看得到的人：单子上写着的随事项给，挂上的群按他在不在里面", async () => {
    setStory(app, "S-1", { chats: [] });
    await poll();
    const src = (await upsertSource(app, { spaceId: "personal", uri: "lark:oc_side", title: "主人的小群", kind: "chat", text: "一句话", meta: { chatId: "oc_side", chatMode: "group" } })).id;
    await run(app.db, "insert into item_materials(item_id,kind,ref,label,meta,added_by,created_at) values(?,'source',?,'群','{}','user',?)", (await itemOf("S-1")).id, src, now());
    chats.oc_side = { name: "主人的小群", people: [] };
    expect((await view("S-1", "lin"))[0].name).toBeNull();
    expect((await view("S-1", "owner"))[0].name).toBe("主人的小群");
    await morning();
    expect((await asks("tracking-pull"))[0].question).not.toContain("主人的小群");
  });
});
