import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../../src/core/app.ts";
import { all, one, run } from "../../../../../src/core/db.ts";
import { createSpace } from "../../../../../src/core/spaces.ts";
import { createUser, linkIdentity } from "../../../../../src/core/users.ts";
import { setupLarkBot } from "../../../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { pollMembers } from "../../../../../src/adapters/channels/lark/lark-member-capture.ts";
import { pollLark, setChatSpace } from "../../../../../src/adapters/channels/lark/lark-personal.ts";
import { sayApplies } from "../../../../../src/adapters/channels/lark/personal/misjudged.ts";
import { goOn } from "../../../../../src/context/erasure/service.ts";
import { recover } from "../../../../../src/context/sources/filter/redo.ts";
import { ERASED } from "../../../../../src/kernel/base/message-origins.ts";
import { checksOf } from "../../../../../src/kernel/identity/capture/checks.ts";
import { chooseJudge } from "../../../../../src/kernel/identity/capture/judge-model.ts";
import { captureRules, notKept, saveCaptureRule, sentenceOf, type CaptureCondition } from "../../../../../src/kernel/identity/capture/rules.ts";
import { setChatCapture } from "../../../../../src/kernel/identity/connections/connections.ts";
import { scopesFor } from "../../../../../src/kernel/identity/features.ts";
import { storeConnection } from "../../../../../src/kernel/identity/vault.ts";
import { decideProposal } from "../../../../../src/kernel/proposals/service.ts";
import * as mentions from "../../../../../src/adapters/channels/lark/messages/lark-mentions.ts";
import { testApp, testLarkConfig } from "../../../../helpers.ts";
import { fakeJudge } from "../../../../kernel/identity/capture/fake-judge.ts";

/** docs/v2/context/capture-privacy.md 3.1–3.4：一句话规则由模型判断收不收。 */
type Chat = { chat_id: string; name: string; chat_mode: string; muted?: boolean };
const GROUP: Chat = { chat_id: "oc_group", name: "项目 A 群", chat_mode: "group" }, OTHER: Chat = { chat_id: "oc_other", name: "闲聊群", chat_mode: "group" };
const SAYS = "聊到招聘和薪资的";
const T0 = Date.parse("2026-12-10T02:00:00Z"), MINUTE = 60_000;

let app: App;
let chats: Chat[];
let messages: Record<string, unknown>[];
let n: number;
let model: ReturnType<typeof fakeJudge>;

const say = (text: string, extra: Record<string, unknown> = {}, chat = "oc_group", sender = "小王") => {
  const id = `om_${++n}`;
  messages.push({ message_id: id, chat_id: chat, msg_type: "text", content: text, create_time: String(Date.now() - 30_000 + n * 10), sender: { id: `ou_${sender}`, name: sender }, ...extra });
  return id;
};
const source = (space = "personal", chat = "oc_group") => one<{ id: string; text: string; meta: string }>(app.db, "select id, text, meta from sources where uri = ? and space_id = ? and deleted_at is null", `lark:${chat}`, space);
const text = async (space?: string, chat?: string) => (await source(space, chat))?.text ?? "";
const row = async (id: string) => (await one<{ content: string }>(app.db, "select content from lark_messages where message_id = ?", id))?.content;
const sentence = async (userId = "owner", more: object = {}, conditions?: (about: CaptureCondition) => CaptureCondition) => {
  const about = { field: "about", op: "equals", value: SAYS, ...more } as CaptureCondition;
  return saveCaptureRule(app, userId, { name: "招聘的不收", conditions: conditions?.(about) ?? about, collect: "skip" });
};
const later = (minutes: number) => vi.setSystemTime(Date.now() + minutes * MINUTE);
const records = async () => JSON.stringify([await all(app.db, "select * from material_decisions"), await all(app.db, "select * from decisions"), await all(app.db, "select * from audit_events where action like 'capture%'")]);

async function connect(user: string) {
  await createUser(app, { id: user, name: user });
  await linkIdentity(app, user, "lark", `ou_${user}`, { appId: "cli_omem" });
  await storeConnection(app, { userId: user, provider: "lark", accountId: `on_${user}`, accountName: user, scopes: scopesFor("lark", ["messages"]), accessToken: "at", refreshToken: "rt", expiresIn: 72_000, refreshExpiresIn: 604800 });
  await setChatCapture(app, user, { group: true, policies: { group: "ingest" } });
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: T0 });
  app = await testApp();
  app.config.timezone = "Asia/Shanghai";
  const cfg = testLarkConfig(app);
  Object.assign(cfg, { appId: "cli_omem", ownerOpenId: "ou_owner" });
  cfg.capture = { ...cfg.capture, mode: "all", attachments: false, docs: false, calendar: false, minutes: false, backfill: { days: 0, policies: [], pagesPerMinute: 60, concurrency: 4 } };
  await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  [chats, messages, n] = [[GROUP], [], 0];
  model = fakeJudge(app, (t) => (/招聘|薪资|月薪/.test(t) ? 0.94 : /期望/.test(t) ? 0.55 : 0.03));
  setLarkCliForTests(async (args) => {
    if (args[0] === "auth") return { data: { identities: { user: { openId: "ou_owner" } } } };
    if (args.includes("+chat-list")) return { data: { chats: chats.filter((c) => !(args.includes("--exclude-muted") && c.muted)) } };
    if (args.includes("+chat-messages-list")) {
      const time = (flag: string) => Date.parse(args[args.indexOf(flag) + 1]), chat = args[args.indexOf("--chat-id") + 1];
      return { data: { messages: messages.filter((m) => m.chat_id === chat && Number(m.create_time) >= time("--start") - 1000 && Number(m.create_time) <= time("--end") + 1000), has_more: false } };
    }
    if (args.includes("+messages-mget")) { const ids = args[args.indexOf("--message-ids") + 1].split(","); return { data: { messages: messages.filter((m) => ids.includes(String(m.message_id))) } }; }
    return { data: { items: [], results: [], messages: [], has_more: false } };
  });
});
afterEach(async () => { await goOn(app); model.stop(); vi.restoreAllMocks(); vi.useRealTimers(); setLarkCliForTests(null); app.db.close(); });

it("没写一句话规则的人：一次模型都不调用，别人写了也一样", async () => {
  await connect("ann");
  await sentence("ann");
  await saveCaptureRule(app, "owner", { name: "说到体检的不收", conditions: { field: "text", op: "contains", value: "体检" }, collect: "skip" });
  say("聊聊招聘");
  await pollLark(app);
  expect(model.asked).toEqual([]);
  expect(await text()).toContain("聊聊招聘");
  await pollMembers(app);
  expect(model.asked).toHaveLength(1);
  expect(await text("personal-ann")).toBe("");
});

it("符合的不收：材料、消息表、规则事件都没有，记录里只有编号和把握；引用它的那条也不带出来", async () => {
  await sentence();
  const gone = say("这个岗位招聘给多少薪资"), kept = say("方案我看完了"), reply = say("回头说", { parent_id: gone });
  await pollLark(app);
  expect((await text()).split("\n").map((l) => /\((\w+)\)$/.exec(l)![1])).toEqual([kept, reply]);
  expect([await row(gone), await row(kept)]).toEqual([undefined, "方案我看完了"]);
  expect(await all<{ message_id: string }>(app.db, "select message_id from handled_messages where message_id = ?", gone)).toEqual([]);
  expect(JSON.stringify([await text(), await all(app.db, "select * from lark_messages"), await all(app.db, "select * from rule_firings")])).not.toContain("薪资");
  // 三条一次问完，每条都有结论。
  expect(model.asked.map((a) => a.asked.map((q) => q.says))).toEqual([[SAYS, SAYS, SAYS]]);
  expect(await notKept(app, "owner", "lark", { limit: 9 })).toMatchObject([{ target: "oc_group", messageId: gone, by: "rule", ruleName: "招聘的不收", sure: 0.94 }]);
  expect(await records()).not.toMatch(/岗位|多少薪资|方案我看完了/);
  await pollLark(app);
  expect(model.asked).toHaveLength(1);
});

it("固定条件先判：不满足的、前面的规则已经定了的、单独设过的，都不问模型", async () => {
  chats = [GROUP, OTHER];
  await sentence("owner", {}, (about) => ({ all: [{ field: "sender", op: "contains", value: "小王" }, about] }));
  say("小林说招聘的事", {}, "oc_group", "小林");
  const asked = say("小王说招聘的事");
  await pollLark(app);
  expect(model.asked.flatMap((a) => a.asked.map((q) => q.text))).toEqual(["小王：小王说招聘的事"]);
  expect(await text()).toContain("小林说招聘的事");
  expect(await row(asked)).toBeUndefined();
  // 排在前面的固定规则先定下来。
  const first = await saveCaptureRule(app, "owner", { name: "闲聊群不收", conditions: { field: "name", op: "contains", value: "闲聊" }, collect: "skip" });
  await run(app.db, "update capture_rules set ord = 0 where id = ?", first.id);
  model.asked.length = 0;
  say("小王在闲聊群说招聘", {}, "oc_other");
  await pollLark(app);
  expect(model.asked).toEqual([]);
});

it("排在前面的一句话“照收”先问，不被后面的固定规则挡掉", async () => {
  chats = [{ ...GROUP, muted: true }];
  await saveCaptureRule(app, "owner", { name: "说到招聘的照收", conditions: { field: "about", op: "equals", value: SAYS }, collect: "ingest" });
  await saveCaptureRule(app, "owner", { name: "免打扰的都不收", conditions: { field: "muted", op: "is", value: true }, collect: "skip" });
  const kept = say("招聘的岗位开了"), gone = say("中午吃什么");
  await pollLark(app);
  expect([await row(kept), await row(gone)]).toEqual(["招聘的岗位开了", undefined]);
  expect((await notKept(app, "owner", "lark", { limit: 9 })).map((r) => [r.messageId, r.ruleName, r.sure])).toEqual([[gone, "免打扰的都不收", undefined]]);
  expect((await checksOf(app, "owner", { limit: 9 })).map((r) => [r.messageId, r.checks.map((c) => [c.label, c.result])])).toEqual([[kept, [["说到招聘的照收", "take"]]]]);
});

it("设了“不过模型”的会话从不发出去，那里只按固定条件", async () => {
  chats = [GROUP, OTHER];
  await sentence();
  await chooseJudge(app, "owner", { chat: { id: "oc_group", name: "项目 A 群", off: true } });
  say("招聘的事只在这里说");
  say("另一个群也聊招聘", {}, "oc_other");
  await pollLark(app);
  expect(await text()).toContain("招聘的事只在这里说");
  expect(model.asked.map((a) => a.read).join()).not.toContain("只在这里说");
  expect(await text(undefined, "oc_other")).toBe("");
});

it("模型不响应：这个群停住，读取位置不动；恢复后从原来的地方补齐，不漏不重", async () => {
  await sentence();
  say("第一句");
  await pollLark(app);
  model.down = true;
  say("聊招聘");
  await pollLark(app);
  later(10);
  await recover(app);
  say("第三句");
  await pollLark(app);
  expect((await text()).split("\n")).toHaveLength(1);
  model.down = false;
  await recover(app);
  await pollLark(app);
  await pollLark(app);
  expect((await text()).split("\n").map((l) => /\((\w+)\)$/.exec(l)![1])).toEqual(["om_1", "om_3"]);
});

/** 关掉模型一小时。 */
async function hourWithout(minutes = 61) {
  model.down = true;
  await pollLark(app);
  for (let at = 10; at <= minutes; at += 10) { later(10); await recover(app); await pollLark(app); }
}

it("关掉一小时：按没有这条规则收下，标着还没判过，不归队；恢复后补判，该不收的三处都没有", async () => {
  const seen: string[] = [];
  vi.spyOn(mentions, "queueMention").mockImplementation(async (_app, _chat, list) => { seen.push(...list.map((m) => String(m.content))); return null; });
  await sentence();
  const gone = say("招聘的薪资范围定了"), kept = say("方案定了");
  await hourWithout(50);
  expect(await text()).toBe("");
  await hourWithout(20);
  expect([await row(gone), await row(kept)]).toEqual(["招聘的薪资范围定了", "方案定了"]);
  expect(seen).toContain("招聘的薪资范围定了");
  expect(JSON.parse((await source())!.meta)).toMatchObject({ captureScope: "mine", scopeBy: "unjudged", labels: ["还没判过"] });
  expect(await one(app.db, "select mode, pending from source_routes where source_id = ?", (await source())!.id)).toMatchObject({ mode: "fallback", pending: 0 });
  expect((await checksOf(app, "owner", { limit: 9 })).map((r) => [r.messageId, r.checks[0].result]).sort()).toEqual([[gone, "later"], [kept, "later"]].sort());
  expect((await one<{ title: string }>(app.db, "select title from notifications where title like '一句话规则%'"))?.title).toContain("没有响应");
  model.down = false;
  await recover(app);
  await goOn(app);
  expect(await text()).toContain("方案定了");
  for (const table of ["sources", "lark_messages", "chunks", "rule_firings", "handled_messages", "notifications", "erasures", "erasure_items", "erasure_prints"]) expect(JSON.stringify(await all(app.db, `select * from ${table}`)), table).not.toContain("薪资范围");
  expect(await row(gone)).toBe(ERASED);
  expect(await all(app.db, "select * from capture_blocks")).toEqual([]);
  const { captureScope, scopeBy, labels } = JSON.parse((await source())!.meta);
  expect([captureScope, scopeBy, labels]).toEqual([undefined, undefined, undefined]);
  expect((await notKept(app, "owner", "lark", { limit: 9 })).map((r) => [r.messageId, r.sure, r.waits])).toEqual([[gone, 0.94, undefined]]);
  const calls = model.asked.length;
  await recover(app);
  expect(model.asked).toHaveLength(calls);
});

it("“判断不了就先不收”：一小时后那几条记着没收，别的照收；恢复后自动补上，规则那边也补到", async () => {
  await sentence("owner", { unsure: "hold" });
  const gone = say("招聘的事"), kept = say("方案定了");
  await hourWithout();
  expect(await text()).toBe("");
  expect((await notKept(app, "owner", "lark", { limit: 9 })).map((r) => [r.messageId, r.waits]).sort()).toEqual([[gone, "model"], [kept, "model"]].sort());
  // 读取位置已经往前走了：只能按编号重读。
  model.down = false;
  await pollLark(app);
  expect(await text()).toBe("");
  await recover(app);
  expect(await text()).toContain(`方案定了 (${kept})`);
  expect(await text()).not.toContain("招聘");
  expect((await notKept(app, "owner", "lark", { limit: 9 })).map((r) => [r.messageId, r.waits])).toEqual([[gone, undefined]]);
});

it("直接进团队空间的群：没判出来的先不进，恢复后补进团队那份", async () => {
  await setChatSpace(app, "oc_group", "team");
  await sentence();
  const gone = say("招聘的事"), kept = say("方案定了");
  await hourWithout();
  expect([await text("team"), await text()]).toEqual(["", ""]);
  model.down = false;
  await recover(app);
  expect(await text("team")).toContain(`方案定了 (${kept})`);
  expect(await row(gone)).toBeUndefined();
});

it("模型没把握：不硬判，按没有这条规则收下并标出来；换一个模型就再问一次", async () => {
  await sentence();
  const doubt = say("他的期望比预算高");
  await pollLark(app);
  expect(await text()).toContain("期望比预算高");
  expect(JSON.parse((await source())!.meta).scopeBy).toBe("unjudged");
  expect((await checksOf(app, "owner", { limit: 9 }))[0].checks).toMatchObject([{ result: "doubt", sure: 0.55 }]);
  const calls = model.asked.length;
  await recover(app);
  expect(model.asked).toHaveLength(calls);
  await chooseJudge(app, "owner", { use: "b/m-b" });
  model.stop();
  model = fakeJudge(app, () => 0.95);
  await recover(app);
  await goOn(app);
  expect(model.asked.map((a) => [a.url, a.model])).toEqual([["https://judge.example.test/v1/decisions", "m-b"]]);
  expect(await row(doubt)).toBe(ERASED);
  expect(await text()).not.toContain("期望");
});

it("模型别的都答，只有一条答不上：不当成停机，只有那一条按没把握处理", async () => {
  await sentence();
  model.refuses = (read) => read.includes("乱码");
  const odd = say("乱码乱码"), beside = say("招聘写在旁边");
  await pollLark(app);
  expect([await row(odd), await row(beside)]).toEqual(["乱码乱码", undefined]);
  expect((await checksOf(app, "owner", { limit: 9 })).map((r) => [r.messageId, r.checks[0].result, r.checks[0].sure])).toEqual([[odd, "doubt", 0]]);
  const gone = say("招聘的事");
  await pollLark(app);
  expect(await row(gone)).toBeUndefined();
});

it("还没判过的内容不能提给团队", async () => {
  const { requireOwnOrigins } = await import("../../../../../src/kernel/proposals/origins.ts");
  await sentence();
  say("他的期望比预算高");
  await pollLark(app);
  const proposal = async (to: object) => ({ ref: { kind: "memory", id: "p" }, from: { level: "personal", userId: "owner", spaceId: "personal" }, to, evidence: { refs: [`src:${(await source())!.id}#L1`] }, change: {} }) as unknown as Parameters<typeof requireOwnOrigins>[2];
  await expect(async () => requireOwnOrigins(app, "owner", await proposal({ level: "space", spaceId: "team" }))).rejects.toThrow("还没按他的采集规则判过");
  await expect((async () => requireOwnOrigins(app, "owner", await proposal({ level: "personal", userId: "owner", spaceId: "personal" })))()).resolves.not.toThrow();
});

// ---- 判错了 ----

it("判错了：这一条马上收下并记着，不再问；判错满三次提议改写，同意了才改", async () => {
  const { id: rule } = await sentence();
  const wrong = [say("招聘会场地订好了"), say("招聘会的横幅印好了"), say("招聘会志愿者名单")];
  await pollLark(app);
  expect(await text()).toBe("");
  const said = (m: string) => sayApplies(app, "owner", { kind: "chat", target: "oc_group", messageId: m, rule }, false);
  later(1);
  expect(await said(wrong[0])).toEqual({ gone: false, proposed: false });
  expect(await text()).toContain(`招聘会场地订好了 (${wrong[0]})`);
  expect((await notKept(app, "owner", "lark", { limit: 9 })).map((r) => r.messageId).sort()).toEqual(wrong.slice(1).sort());
  await said(wrong[1]);
  expect((await said(wrong[2])).proposed).toBe(true);
  expect(model.asked).toHaveLength(1);
  const p = (await one<{ id: string; change: string; version: string }>(app.db, "select id, change, version from proposals where kind = 'capture-sentence'"))!;
  expect(sentenceOf((await captureRules(app, "owner"))[0].conditions)!.says).toBe(SAYS);
  const { readProposalDetail } = await import("../../../../../src/kernel/proposals/service.ts");
  const detail = await readProposalDetail(app, { userId: "owner", runId: null }, { kind: "capture-sentence", id: p.id });
  await decideProposal(app, { userId: "owner", runId: null }, { kind: "capture-sentence", id: p.id }, { action: "adopt", version: detail.proposal.version });
  expect(sentenceOf((await captureRules(app, "owner"))[0].conditions)!.says).toMatch(/^聊到招聘和薪资的（下面这几种不算：“招聘会/);
});

it("没把握的那条，他说“该不收”就删掉，说“该收”就去掉标记", async () => {
  const { id: rule } = await sentence();
  const one_ = say("他的期望是下周定稿"), two = say("期望薪酬没谈拢");
  await pollLark(app);
  await sayApplies(app, "owner", { kind: "chat", target: "oc_group", messageId: one_, rule }, false);
  expect(JSON.parse((await source())!.meta).scopeBy).toBe("unjudged");
  await sayApplies(app, "owner", { kind: "chat", target: "oc_group", messageId: two, rule }, true);
  await goOn(app);
  expect(await row(two)).toBe(ERASED);
  expect(await text()).toContain("下周定稿");
  expect(JSON.parse((await source())!.meta).scopeBy).toBeUndefined();
});

// ---- 机器人在的群 ----

it("机器人实时收到的：没响应时记编号，满一小时按默认收下，恢复后补判；同一条消息轮询再读到不重复问", async () => {
  const sent = new Map<string, string>();
  const client: any = new Proxy(() => {}, {
    get: (_, key) => (key === "then" ? undefined : key === "request" ? async (r: { url: string }) => {
      const m = /messages\/(\w+)$/.exec(r.url)?.[1];
      return m ? { data: { items: [{ message_id: m, chat_id: "oc_group", msg_type: "text", create_time: String(T0), sender: { id: "ou_wang", sender_type: "user" }, body: { content: JSON.stringify({ text: sent.get(m) }) } }] } } : { bot: { open_id: "ou_omem" }, data: {} };
    } : client),
    apply: () => Promise.resolve({ code: 0, bot: { open_id: "ou_omem" }, data: { name: "项目 A 群", user: { name: "小王" } } }),
  });
  chats = [];
  await sentence();
  const bot = await setupLarkBot(app, "main", client);
  const send = async (content: string) => {
    const message_id = `om_b${++n}`;
    sent.set(message_id, content);
    await bot.message({ sender: { sender_type: "user", sender_id: { open_id: "ou_wang" } }, message: { message_id, chat_id: "oc_group", chat_type: "group", message_type: "text", create_time: String(Date.now()), content: JSON.stringify({ text: content }), mentions: [] } });
    await bot.settled();
    return message_id;
  };
  try {
    const first = await send("招聘的事");
    expect(await row(first)).toBeUndefined();
    expect(await notKept(app, "owner", "lark", { limit: 9 })).toMatchObject([{ messageId: first, sure: 0.94 }]);
    chats = [GROUP];
    messages.push({ message_id: first, chat_id: "oc_group", msg_type: "text", content: "招聘的事", create_time: String(T0 - 1000), sender: { id: "ou_wang", name: "小王" } });
    await pollLark(app);
    expect(model.asked).toHaveLength(1);
    chats = [];
    model.down = true;
    const gone = await send("招聘又开了一个岗位"), kept = await send("方案定了");
    expect(await text()).toBe("");
    later(30);
    await recover(app);
    expect(await text()).toBe("");
    later(31);
    await recover(app);
    expect([(await text()).includes(kept), (await text()).includes(gone)]).toEqual([true, true]);
    model.down = false;
    await recover(app);
    await goOn(app);
    expect(await row(gone)).toBe(ERASED);
    expect(await text()).toContain(kept);
  } finally { bot.stop(); }
});
