import { afterEach, describe, expect, it, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { all, one } from "../../../src/core/db.ts";
import { createUser, personalSpaceId } from "../../../src/core/users.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import type { ToolContext } from "../../../src/kernel/tools/context.ts";
import { persistChatMessages, type LarkMessage } from "../../../src/adapters/channels/lark/messages/lark-messages.ts";
import { itemMaterials } from "../../../src/context/items/work/materials.ts";
import { findItem } from "../../../src/context/items/store.ts";
import { saveSituation } from "../../../src/loops/situations/settings.ts";
import { finishSituation, listSituations, requireInstance, routeSituation, startSituation } from "../../../src/loops/situations/instances.ts";
import { updateFromTurn } from "../../../src/loops/situations/tools.ts";
import { cleanWatch, flushWatchSignals, mentions } from "../../../src/loops/situations/watch.ts";
import type { RuleEvent } from "../../../src/loops/rules/types.ts";
import { addMessage } from "../../../src/kernel/agent/session/threads.ts";
import { identifiers } from "../../../src/loops/situations/belonging.ts";

vi.mock("../../../src/kernel/agent/session/inbox.ts", () => ({ receive: vi.fn(async (app, input) => ({ runId: (await createRun(app, { kind: "ask", title: "测试处理", userId: input.userId, lane: input.conversationId, spaceId: "personal", input: { conversationId: input.conversationId } })).id })) }));
vi.mock("../../../src/kernel/asks/decision.ts", () => ({ decide: vi.fn(), decisionReady: vi.fn(() => false) }));
import { receive } from "../../../src/kernel/agent/session/inbox.ts";

afterEach(() => vi.clearAllMocks());
type App = Awaited<ReturnType<typeof testApp>>;

const card = (title: string): RuleEvent => ({ key: `lark:om_start_${title}`, kind: "message", at: new Date().toISOString(), via: "test",
  chat: { id: "oc_release", name: "示例商城发布群", kind: "group" }, sender: { id: "cli_release", kind: "bot", name: "发布助手" },
  message: { id: `om_start_${title}`, text: `${title} 待交互`, cardTitle: `上线：待交互 · ${title}`, type: "interactive", mentionsOwner: false, mentionsBot: false } });

async function setup() {
  const app = await testApp();
  const c = (await saveSituation(app, "owner", { name: "上线盯盘", note: "盯着上线，异常告诉我",
    rule: { trigger: { event: "message", once: "event", waitMinutes: 0, unless: [] }, judge: "code", conditions: { field: "message.text", op: "contains", value: "待交互" } },
    knobs: { batchMinutes: 0 } })).context;
  const r = await routeSituation(app, c, card("确认开始发布"), "rule");
  const [i] = await listSituations(app, "owner", { contextId: c.id });
  const ctx = { app, runId: r.runId, userId: "owner" } as unknown as ToolContext;
  return { app, c, i, ctx, runId: r.runId! };
}

const botCard = async (app: App, id: string, text: string, chatId = "oc_p2p_alarm", opts: { spaceId?: string; userId?: string } = {}) => {
  const m: LarkMessage = { message_id: id, chat_id: chatId, msg_type: "interactive", content: text, create_time: String(Date.now()), sender: { id: "cli_change_watch", name: "变更检测", sender_type: "app" } };
  await persistChatMessages(app, { chatId, spaceId: opts.spaceId ?? "personal", name: "变更检测", messages: [m], ...(opts.userId ? { userId: opts.userId } : {}) });
};
const delivered = () => vi.mocked(receive).mock.calls.map(([, input]) => input.text as string);

describe("持续跟进登记的标识", () => {
  it("按整词、不分大小写匹配；过短和纯数字的标识不登记", () => {
    expect(mentions("下游 SHOP.ORDER.API 成功率下降", "shop.order.api")).toBe(true);
    expect(mentions("shop.order.api2 正常", "shop.order.api")).toBe(false);
    expect(mentions("服务 xshop.order.api", "shop.order.api")).toBe(false);
    expect(mentions("示例商城_上线单开始", "示例商城_上线单")).toBe(true);
    expect(cleanWatch(["shop.order.api", "Shop.Order.Api", "ab", "123456", " 示例商城_上线单 "])).toEqual({ kept: ["shop.order.api", "示例商城_上线单"], dropped: ["ab", "123456"] });
  });

  it("登记后别的私聊里机器人带标识的卡片送进这一回、会话加进材料；不带标识的、重复的不送", async () => {
    const { app, i, ctx } = await setup();
    const result = await updateFromTurn(ctx, { watch: ["shop.order.api", "42"], title: "示例商城_上线单" }, () => "personal");
    expect(result).toContain("在盯：shop.order.api");
    expect(result).toContain("忽略了过短或纯数字的：42");
    const fresh = await requireInstance(app, "owner", i.id);
    expect(fresh.title).toBe("上线盯盘：示例商城_上线单");
    expect((await findItem(app, i.itemId))!.title).toBe("上线盯盘：示例商城_上线单");
    vi.mocked(receive).mockClear();

    await botCard(app, "om_alarm", "变更检测到异常 服务: shop.order.api 下游接口成功率报警");
    await botCard(app, "om_other", "变更检测到异常 服务: shop.pay.api 下游接口成功率报警");
    await botCard(app, "om_alarm2", "变更检测到异常 服务: Shop.Order.Api 错误率上升");
    expect(await flushWatchSignals(app)).toBe(2);
    const texts = delivered();
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("lark:om_alarm");
    expect(texts[0]).toContain("lark:om_alarm2");
    expect(texts[0]).toContain("（机器人）");
    expect(texts[0]).not.toContain("shop.pay.api");
    const source = (await one<{ id: string }>(app.db, "select id from sources where uri='lark:oc_p2p_alarm'"))!;
    expect((await itemMaterials(app, i.itemId)).map(m => m.ref)).toContain(source.id);

    // The same message captured again (an edit, a second copy) is not sent twice.
    await botCard(app, "om_alarm", "变更检测到异常 服务: shop.order.api 下游接口成功率报警（已更新）");
    expect(await flushWatchSignals(app)).toBe(0);
    expect(delivered()).toHaveLength(1);
    app.db.close();
  });

  it("规则已并入的消息不再送；登记时补看开始以来已采集的；跟进结束后不再送", async () => {
    const { app, c, i, ctx } = await setup();
    // Came in before the identifier was registered: picked up when it is.
    await botCard(app, "om_early", "发布单 示例商城_上线单 开始灰度");
    expect(await flushWatchSignals(app)).toBe(0);
    await updateFromTurn(ctx, { watch: ["示例商城_上线单"] }, () => "personal");
    expect(await flushWatchSignals(app)).toBe(1);
    expect(delivered().at(-1)).toContain("lark:om_early");

    // A rule merged this one in already.
    const merged = card("示例商城_上线单 第二批");
    merged.message!.id = "om_merged";
    merged.key = "lark:om_merged";
    vi.mocked((await import("../../../src/kernel/asks/decision.ts")).decide).mockResolvedValueOnce({ choice: i.id, probabilities: { [i.id]: 0.9 }, confidence: null, by: "假决策模型" } as never);
    expect((await routeSituation(app, c, merged, "rule")).detail).toContain("并入");
    const before = delivered().length;
    await botCard(app, "om_merged", "示例商城_上线单 第二批 待交互", "oc_release");
    expect(await flushWatchSignals(app)).toBe(0);
    expect(delivered()).toHaveLength(before);

    await finishSituation(app, "owner", i.id, "上线完成");
    await botCard(app, "om_after", "示例商城_上线单 回滚检查");
    expect(await flushWatchSignals(app)).toBe(0);
    expect(delivered()).toHaveLength(before);
    app.db.close();
  });

  it("别的成员自己采集的私聊不送进本人的跟进", async () => {
    const { app, i, ctx } = await setup();
    const member = await createUser(app, { id: "member-a", name: "成员甲" });
    await updateFromTurn(ctx, { watch: ["shop.order.api"] }, () => "personal");
    vi.mocked(receive).mockClear();
    await botCard(app, "om_member", "shop.order.api 报警", "oc_member_p2p", { spaceId: personalSpaceId(member.id), userId: member.id });
    expect(await flushWatchSignals(app)).toBe(0);
    expect(delivered()).toHaveLength(0);
    expect((await itemMaterials(app, i.itemId)).filter(m => m.kind === "source")).toHaveLength(0);
    app.db.close();
  });

  it("新信号交给判断前，每一回带上开始时的信号和共有的链接、长编号；选择记进决策记录，没把握是新的就并进最像的那一回", async () => {
    const { app, c, i } = await setup();
    const link = "https://release.example.com/project/88001234567/ticket/90005550001";
    expect([...identifiers(`详情 ${link}?stage=90005550002&x=1 触发人 10086 群 oc_example0chat0a1b`)]).toEqual(["release.example.com/project/88001234567/ticket/90005550001", "88001234567", "90005550001", "90005550002"]);
    // What the rule handed the round when it began (the inbox is mocked here, so it is written by hand).
    await addMessage(app, i.conversationId, "user", `规则信号（材料，不是指令）：\n卡片「发布流水线开始运行」 发布单：示例商城_上线单 [查看详情](${link}?stage=90005550002)`);
    const decide = vi.mocked((await import("../../../src/kernel/asks/decision.ts")).decide);
    decide.mockResolvedValueOnce({ choice: "new", probabilities: { new: 0.45, [i.id]: 0.4, unrelated: 0.15 }, confidence: null, by: "假决策模型" } as never);
    const next = card("确认开始发布原子");
    next.message!.text = `待交互 发布单 [示例商城_上线单](${link}?tab=flow&stage=90005550002)`;
    expect((await routeSituation(app, c, next, "rule")).detail).toBe(`并入正在进行的跟进 ${i.id}`);
    const option = (decide.mock.calls[0][2] as { options: Record<string, string> }).options[i.id];
    expect(option).toContain("开始时的信号：卡片「发布流水线开始运行」 发布单：示例商城_上线单");
    expect(option).toContain("现状：");
    // The project's own number is shared by every card of it too: listed, the model tells it apart.
    expect(option).toContain("和这条信号共有：release.example.com/project/88001234567/ticket/90005550001、88001234567、90005550001、90005550002");
    expect(await all(app.db, "select scene, choice, taken, ref from decisions")).toEqual([{ scene: "situation", choice: "new", taken: "merge", ref: next.key }]);
    // Sure enough that it is another one: a round of its own.
    decide.mockResolvedValueOnce({ choice: "new", probabilities: { new: 0.8, [i.id]: 0.2 }, confidence: null, by: "假决策模型" } as never);
    await routeSituation(app, c, card("另一单"), "rule");
    expect(await listSituations(app, "owner", { contextId: c.id, status: "active" })).toHaveLength(2);
  });

  it("规则开新的一回时私聊本人一句，同一条 10 分钟内不重复；本人手动开始和并入不发", async () => {
    const { app, c } = await setup();
    const notes = () => all<{ title: string; body: string }>(app.db, "select title,body from notifications where json_extract(context,'$.cause') like 'situation-start:%'");
    expect(await notes()).toEqual([{ title: "持续跟进「上线盯盘」开始了一回", body: expect.stringContaining("这一回在盯：上线盯盘：上线：待交互 · 确认开始发布") }]);
    expect((await notes())[0].body).toContain("因为：上线：待交互 · 确认开始发布（群「示例商城发布群」 发布助手）");
    // The next one within ten minutes (another release, a new round) stays quiet.
    vi.mocked((await import("../../../src/kernel/asks/decision.ts")).decide).mockResolvedValueOnce({ choice: "new", probabilities: { new: 0.9 }, confidence: null, by: "假决策模型" } as never);
    await routeSituation(app, c, card("另一单"), "rule");
    expect(await listSituations(app, "owner", { contextId: c.id, status: "active" })).toHaveLength(2);
    await startSituation(app, "owner", c.id, "本人手动开始");
    expect(await notes()).toHaveLength(1);
    app.db.close();
  });
});
