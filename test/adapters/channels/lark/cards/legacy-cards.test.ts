import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { handleCardAction } from "../../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { purposeHandlers } from "../../../../../src/adapters/channels/lark/bot/actions/index.ts";
import { legacyCardFor, migrateLegacyCards, registerLegacyCard, type LegacyCard, type LegacyRow } from "../../../../../src/adapters/channels/lark/cards/legacy-cards.ts";
import { getInteraction, recordInteraction, setLarkBotClient, type Interaction } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { all, one, run } from "../../../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../../../src/core/users.ts";
import { answerAsk, getAsk } from "../../../../../src/kernel/asks/asks.ts";
import { askHandlers, registerAskHandler } from "../../../../../src/kernel/asks/handlers.ts";
import { answeredMeanwhile } from "../../../../../src/loops/intake/listen-first-look.ts";
import type { FirstLookInput } from "../../../../../src/loops/rules/listen/first-look.ts";
import { workOverview } from "../../../../../src/context/items/work/work-http.ts";
import { testApp } from "../../../../helpers.ts";

/** A purpose and a handler only this test knows: no business card is involved. */
const PURPOSE = "test-legacy" as Interaction["purpose"];
const HANDLER = "test-legacy-send";

/** Every call the bot's SDK client gets: rebinding must make none. */
const requests: string[] = [];
function fakeClient(): any {
  const make = (path: string): any => new Proxy(function () {}, {
    get: (_t, k) => (typeof k !== "string" || k === "then" ? undefined : make(path ? `${path}.${k}` : k)),
    apply: () => { requests.push(path); return Promise.resolve({ code: 0, data: {} }); },
  });
  return make("");
}

const handled: string[] = [];
const oldBranch: string[] = [];
const clicks: LegacyRow[] = [];
let undo: () => void = () => {};

/** The old draft card: 发送 / 不发 as `value.action`, the draft text in `payload.text`. */
const defaultConvert: LegacyCard["convert"] = (_app, row) => ({
  create: { userId: "wang", runId: row.runId, question: "要发这条草稿吗？", options: [{ label: "发送" }, { label: "不发" }], context: { handler: HANDLER, text: row.payload.text } },
});
let convertSpy = vi.fn(defaultConvert);
const fakeCard: LegacyCard = {
  purpose: PURPOSE,
  convert: (app, row) => convertSpy(app, row),
  click: (row, action) => {
    clicks.push(row);
    const act = (action.value as { action?: string } | undefined)?.action;
    return { name: act === "send" ? "opt_0" : act === "drop" ? "opt_1" : action.name };
  },
};

beforeAll(() => {
  setLarkBotClient("main", fakeClient(), "ou_bot");
  registerAskHandler(HANDLER, async (_app, ask) => { handled.push(ask.id); });
  purposeHandlers.set(PURPOSE, async ({ inter }) => { oldBranch.push(inter.id); return { toast: { type: "success", content: "旧分支处理了" } }; });
  undo = registerLegacyCard(fakeCard);
});
afterAll(() => {
  undo();
  askHandlers.delete(HANDLER);
  purposeHandlers.delete(PURPOSE);
  setLarkBotClient("main", null);
});

const apps: ReturnType<typeof testApp>[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.db.close();
  handled.length = oldBranch.length = clicks.length = requests.length = 0;
  convertSpy = vi.fn(defaultConvert);
});

/** An app with 小王 (ou_wang) and 小李 (ou_li) known to the main bot. */
function setup() {
  const app = testApp();
  apps.push(app);
  createUser(app, { id: "wang", name: "小王" });
  createUser(app, { id: "li", name: "小李" });
  linkIdentity(app, "wang", "lark", "ou_wang", { kind: "alias" });
  linkIdentity(app, "li", "lark", "ou_li", { kind: "alias" });
  return app;
}
let cardNo = 0;
function oldCard(app: ReturnType<typeof testApp>, allowed = ["ou_wang"], purpose = PURPOSE, payload: Record<string, unknown> = { text: "今天下午三点开会", notificationId: "n1" }) {
  const messageId = `om_old_${++cardNo}`;
  const id = recordInteraction(app, { messageId, chatId: "oc_group", conversationId: null, runId: null, purpose, allowed, payload });
  return { id, messageId };
}
/** A question made for the card on another device (pulled in): only the row, as the pull writes it. */
function pulledAsk(app: ReturnType<typeof testApp>, card: string, o: { id: string; at: string; status?: string; userId?: string; answerers?: string[] }) {
  const context = { handler: HANDLER, notificationOnly: true, legacyCard: card, ...(o.answerers ? { answerPolicy: { decision: { action: "users.manage" }, users: o.answerers } } : {}) };
  run(app.db, "insert into asks(id,user_id,kind,question,options,status,created_at,context,allow_text,consumed) values(?,?,'question','要发这条草稿吗？',?,?,?,?,1,0)",
    o.id, o.userId ?? "wang", JSON.stringify([{ label: "发送" }, { label: "不发" }]), o.status ?? "pending", o.at, JSON.stringify(context));
}
const legacyAsks = (app: ReturnType<typeof testApp>, card: string) =>
  all<{ id: string }>(app.db, "select id from asks where json_extract(context, '$.legacyCard') = ? order by id", card).map((r) => r.id);
const click = (app: ReturnType<typeof testApp>, messageId: string, openId: string, act = "send") =>
  handleCardAction(app, { operator: { open_id: openId }, context: { open_message_id: messageId, open_chat_id: "oc_group" }, action: { tag: "button", value: { action: act } } });

describe("旧卡换绑成提问", () => {
  it("换绑一次：同一条消息、同一行，payload 原有的键都在，两次调用只有一条提问，不发飞书请求", () => {
    const app = setup();
    const card = oldCard(app);
    const first = migrateLegacyCards(app);
    const second = migrateLegacyCards(app);
    expect(first).toEqual({ moved: 1, kept: 0, failed: 0 });
    expect(second).toEqual({ moved: 0, kept: 0, failed: 0 });
    const asks = legacyAsks(app, card.id);
    expect(asks).toHaveLength(1);
    const inter = getInteraction(app, card.id)!;
    expect(inter).toMatchObject({ id: card.id, messageId: card.messageId, purpose: "ask", status: "open", allowed: ["ou_wang"] });
    expect(inter.payload).toEqual({ text: "今天下午三点开会", notificationId: "n1", askId: asks[0], legacyPurpose: PURPOSE });
    const ask = getAsk(app, asks[0]);
    expect(ask).toMatchObject({ status: "pending", handler: HANDLER, userId: "wang" });
    expect(one(app.db, "select json_extract(context, '$.notificationOnly') n from asks where id = ?", ask.id)).toEqual({ n: 1 });
    expect(convertSpy).toHaveBeenCalledTimes(1);
    expect(requests).toEqual([]);
  });

  it("经真实回调点旧按钮：click 换格式、handler 跑一次、answered_by 是点的人", async () => {
    const app = setup();
    const card = oldCard(app);
    migrateLegacyCards(app);
    const askId = legacyAsks(app, card.id)[0];
    const r = await click(app, card.messageId, "ou_wang", "send");
    expect(r.toast.type).toBe("success");
    expect(clicks).toHaveLength(1);
    expect(clicks[0]).toMatchObject({ id: card.id, allowedUsers: ["wang"] });
    await vi.waitFor(() => expect(handled).toEqual([askId]));
    expect(getAsk(app, askId)).toMatchObject({ status: "answered", choice: 0, answeredBy: "wang" });
    expect(oldBranch).toEqual([]);
  });

  it("不在 allowed 里的人点换绑过的卡，提示和没换绑的同一种卡一样", async () => {
    const app = setup();
    const moved = oldCard(app);
    migrateLegacyCards(app);
    undo();
    const kept = oldCard(app);
    try {
      const a = await click(app, moved.messageId, "ou_li");
      const b = await click(app, kept.messageId, "ou_li");
      expect(a.toast).toEqual(b.toast);
      expect(a.toast.content).toMatch(/^只有 .+ 可以处理/);
      expect(handled).toEqual([]);
      expect(oldBranch).toEqual([]);
      expect(getAsk(app, legacyAsks(app, moved.id)[0]).status).toBe("pending");
    } finally {
      undo = registerLegacyCard(fakeCard);
    }
  });

  it("网页先答、再点旧按钮：已经处理过了，handler 只跑一次", async () => {
    const app = setup();
    const card = oldCard(app);
    migrateLegacyCards(app);
    const askId = legacyAsks(app, card.id)[0];
    await answerAsk(app, askId, { choice: 0, by: "wang" });
    expect(handled).toEqual([askId]);
    const r = await click(app, card.messageId, "ou_wang");
    expect(r.toast.content).toBe("已经处理过了");
    await new Promise((ok) => setTimeout(ok, 100));
    expect(handled).toEqual([askId]);
  });

  it.each([
    ["convert 返回 null", () => { convertSpy = vi.fn(() => null); }, ["ou_wang"]],
    ["handler 没登记", () => { convertSpy = vi.fn((app, row) => { const p = defaultConvert(app, row) as { create: any }; return { create: { ...p.create, context: { ...p.create.context, handler: "test-legacy-missing" } } }; }); }, ["ou_wang"]],
    ["回答名单和 allowedUsers 不等", () => {}, ["ou_wang", "ou_li"]],
    ["allowed 里有人对不上用户", () => {}, ["ou_wang", "ou_stranger"]],
  ] as const)("%s：记录原样、没有提问，点击进旧分支", async (_name, arrange, allowed) => {
    const app = setup();
    arrange();
    const card = oldCard(app, [...allowed]);
    const before = getInteraction(app, card.id);
    expect(migrateLegacyCards(app)).toEqual({ moved: 0, kept: 1, failed: 0 });
    expect(getInteraction(app, card.id)).toEqual(before);
    expect(one(app.db, "select count(*) n from asks")).toEqual({ n: 0 });
    const r = await click(app, card.messageId, "ou_wang");
    expect(r.toast.content).toBe("旧分支处理了");
    expect(oldBranch).toEqual([card.id]);
    expect(requests).toEqual([]);
  });

  it("convert 第一次抛错：这一行不变、同一批的另一行照换；第二次换好，共两条提问", () => {
    const app = setup();
    const bad = oldCard(app);
    const good = oldCard(app);
    let calls = 0;
    convertSpy = vi.fn((a, row) => {
      if (row.id === bad.id && calls++ === 0) throw new Error("读不到运行");
      return defaultConvert(a, row);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(migrateLegacyCards(app)).toEqual({ moved: 1, kept: 0, failed: 1 });
    } finally { warn.mockRestore(); }
    expect(getInteraction(app, bad.id)?.purpose).toBe(PURPOSE);
    expect(getInteraction(app, good.id)?.purpose).toBe("ask");
    expect(migrateLegacyCards(app)).toEqual({ moved: 1, kept: 0, failed: 0 });
    expect(getInteraction(app, bad.id)?.purpose).toBe("ask");
    expect(one(app.db, "select count(*) n from asks")).toEqual({ n: 2 });
  });

  it("别的设备换绑过、本机还没换：复用已有提问，不调 convert", () => {
    const app = setup();
    const card = oldCard(app);
    pulledAsk(app, card.id, { id: "ask_remote", at: new Date().toISOString() });
    expect(migrateLegacyCards(app)).toEqual({ moved: 1, kept: 0, failed: 0 });
    migrateLegacyCards(app);
    expect(convertSpy).not.toHaveBeenCalled();
    expect(legacyAsks(app, card.id)).toEqual(["ask_remote"]);
    expect(getInteraction(app, card.id)?.payload).toMatchObject({ askId: "ask_remote", legacyPurpose: PURPOSE });
  });

  it("复用的提问已经答过：照样绑上，点旧按钮得到已经处理过了，handler 不跑", async () => {
    const app = setup();
    const card = oldCard(app);
    pulledAsk(app, card.id, { id: "ask_done", at: new Date().toISOString(), status: "answered" });
    expect(migrateLegacyCards(app)).toEqual({ moved: 1, kept: 0, failed: 0 });
    expect(getInteraction(app, card.id)?.payload.askId).toBe("ask_done");
    const r = await click(app, card.messageId, "ou_wang");
    expect(r.toast.content).toBe("已经处理过了");
    await new Promise((ok) => setTimeout(ok, 100));
    expect(handled).toEqual([]);
  });

  it.each([
    ["多一个人", ["wang", "li"]],
    ["少一个人", ["wang"]],
  ] as const)("复用的提问回答名单%s：不换绑、计入 kept，点击进旧分支、权限照旧", async (_name, answerers) => {
    const app = setup();
    const card = oldCard(app, answerers.length === 1 ? ["ou_wang", "ou_li"] : ["ou_wang"]);
    pulledAsk(app, card.id, { id: "ask_wide", at: new Date().toISOString(), answerers: [...answerers] });
    const before = getInteraction(app, card.id);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(migrateLegacyCards(app)).toEqual({ moved: 0, kept: 1, failed: 0 });
      expect(migrateLegacyCards(app)).toEqual({ moved: 0, kept: 1, failed: 0 });
      expect(log.mock.calls.flat().join("\n")).toContain("回答名单");
    } finally { log.mockRestore(); }
    expect(getInteraction(app, card.id)).toEqual(before);
    expect(legacyAsks(app, card.id)).toEqual(["ask_wide"]);
    expect(convertSpy).not.toHaveBeenCalled();
    if (answerers.length === 2) expect((await click(app, card.messageId, "ou_li")).toast.content).toMatch(/^只有 /);
    expect((await click(app, card.messageId, "ou_wang")).toast.content).toBe("旧分支处理了");
  });

  it("复用的提问 handler 没登记：不换绑", () => {
    const app = setup();
    const card = oldCard(app);
    pulledAsk(app, card.id, { id: "ask_other", at: new Date().toISOString() });
    run(app.db, "update asks set context = json_set(context, '$.handler', 'test-legacy-missing') where id = 'ask_other'");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(migrateLegacyCards(app)).toEqual({ moved: 0, kept: 1, failed: 0 });
    } finally { log.mockRestore(); }
    expect(getInteraction(app, card.id)?.purpose).toBe(PURPOSE);
  });
});

describe("空 allowed（群里谁都能点）的旧卡不换绑", () => {
  it.each([
    ["本机新建单收件人提问", (_app: ReturnType<typeof testApp>, _card: string) => {}],
    ["拉回已有单收件人提问", (app: ReturnType<typeof testApp>, card: string) => pulledAsk(app, card, { id: "ask_single", at: new Date().toISOString() })],
  ] as const)("%s：kept、记录原样，收件人之外的群成员点击仍走旧分支", async (_name, arrange) => {
    const app = setup();
    const card = oldCard(app, []);
    arrange(app, card.id);
    const asksBefore = all(app.db, "select id, status, context from asks order by id");
    const before = getInteraction(app, card.id);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(migrateLegacyCards(app)).toEqual({ moved: 0, kept: 1, failed: 0 });
      expect(migrateLegacyCards(app)).toEqual({ moved: 0, kept: 1, failed: 0 });
      expect(log.mock.calls.flat().join("\n")).toContain("allowed 为空");
    } finally { log.mockRestore(); }
    expect(getInteraction(app, card.id)).toEqual(before);
    expect(all(app.db, "select id, status, context from asks order by id")).toEqual(asksBefore);
    const r = await click(app, card.messageId, "ou_li");
    expect(r.toast.content).toBe("旧分支处理了");
    expect(oldBranch).toEqual([card.id]);
    await new Promise((ok) => setTimeout(ok, 50));
    expect(handled).toEqual([]);
    expect(requests).toEqual([]);
  });
});

describe("同一张旧卡的重复提问", () => {
  /** Rebound here to A; B, for the same card, came in from another device. */
  function twoDevices(bAt: string) {
    const app = setup();
    const card = oldCard(app);
    migrateLegacyCards(app);
    const a = legacyAsks(app, card.id)[0];
    pulledAsk(app, card.id, { id: "ask_b", at: bAt });
    return { app, card, a };
  }
  const earlier = () => new Date(Date.now() - 3_600_000).toISOString();
  const later = () => new Date(Date.now() + 3_600_000).toISOString();

  it("B 比 A 早：A 失效（同一张旧卡的重复提问），记录改指 B；再调一次没有变化", () => {
    const { app, card, a } = twoDevices(earlier());
    migrateLegacyCards(app);
    expect(getAsk(app, a)).toMatchObject({ status: "cancelled", lapsed: "同一张旧卡的重复提问" });
    expect(getAsk(app, "ask_b").status).toBe("pending");
    expect(getInteraction(app, card.id)?.payload.askId).toBe("ask_b");
    const snapshot = all(app.db, "select id, status, context from asks order by id");
    migrateLegacyCards(app);
    expect(all(app.db, "select id, status, context from asks order by id")).toEqual(snapshot);
    expect(getInteraction(app, card.id)?.payload.askId).toBe("ask_b");
    expect(requests).toEqual([]);
  });

  it("B 比 A 晚：保留 A、作废 B，记录不变", () => {
    const { app, card, a } = twoDevices(later());
    migrateLegacyCards(app);
    expect(getAsk(app, "ask_b")).toMatchObject({ status: "cancelled", lapsed: "同一张旧卡的重复提问" });
    expect(getAsk(app, a).status).toBe("pending");
    expect(getInteraction(app, card.id)?.payload.askId).toBe(a);
  });

  it("created_at 相同时按 id 选，插入顺序相反的两个库选出同一条", () => {
    const at = new Date().toISOString();
    const kept = [["ask_y", "ask_x"], ["ask_x", "ask_y"]].map((order) => {
      const app = setup();
      const card = oldCard(app);
      for (const id of order) pulledAsk(app, card.id, { id, at });
      migrateLegacyCards(app);
      const pending = all<{ id: string }>(app.db, "select id from asks where status = 'pending'").map((r) => r.id);
      expect(getInteraction(app, card.id)?.payload.askId).toBe(pending[0]);
      return pending;
    });
    expect(kept).toEqual([["ask_x"], ["ask_x"]]);
  });

  it("运行中拉回重复提问、不重启直接点旧按钮：先去重，由 B 回答，handler 只跑一次，A 已失效", async () => {
    const { app, card, a } = twoDevices(earlier());
    const r = await click(app, card.messageId, "ou_wang");
    expect(r.toast.type).toBe("success");
    await vi.waitFor(() => expect(handled).toEqual(["ask_b"]));
    expect(getAsk(app, "ask_b")).toMatchObject({ status: "answered", answeredBy: "wang" });
    expect(getAsk(app, a)).toMatchObject({ status: "cancelled", lapsed: "同一张旧卡的重复提问" });
    expect(getInteraction(app, card.id)?.payload.askId).toBe("ask_b");
  });
});

describe("按 purpose 查草稿的两处", () => {
  it("换绑过的 watch-draft 卡仍算等确认的草稿，计数和换绑前一样", async () => {
    const app = setup();
    const handler = askHandlers.get("watch-draft");
    registerAskHandler("watch-draft", async () => {});
    const convert = vi.spyOn(legacyCardFor("watch-draft")!, "convert").mockImplementation((_app, row) => ({
      create: { userId: "owner", runId: null, question: "发这条草稿吗？", options: [{ label: "发送" }], context: { handler: "watch-draft" } },
    }));
    try {
      linkIdentity(app, "owner", "lark", "ou_owner", { kind: "alias" });
      const card = recordInteraction(app, { messageId: "om_watch", chatId: "oc_group", conversationId: "conv_watch", runId: null, purpose: "watch-draft", allowed: ["ou_owner"], payload: { chatId: "oc_group" } });
      const input = { chat: { id: "oc_group", name: "项目 A", kind: "group" }, listen: { contextId: "ctx", conversationId: "conv_watch", name: "项目 A" } } as unknown as FirstLookInput;
      const since = new Date(Date.now() - 60_000).toISOString();
      const before = { drafts: (await workOverview(app, "owner")).waiting.drafts, meanwhile: answeredMeanwhile(app, input, [], since) };
      expect(before).toEqual({ drafts: 1, meanwhile: "这个群还有一条等本人确认的草稿" });
      expect(migrateLegacyCards(app)).toEqual({ moved: 1, kept: 0, failed: 0 });
      expect(getInteraction(app, card)?.purpose).toBe("ask");
      expect({ drafts: (await workOverview(app, "owner")).waiting.drafts, meanwhile: answeredMeanwhile(app, input, [], since) }).toEqual(before);
    } finally {
      convert.mockRestore();
      if (handler) askHandlers.set("watch-draft", handler);
      else askHandlers.delete("watch-draft");
    }
  });
});
