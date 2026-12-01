import { describe, expect, it, vi } from "vitest";
import {
  joinConversationMessages, MOCK_CACHED_MESSAGES, MOCK_CACHED_TEXT, MOCK_CONVERSATION_MESSAGE_ENTRIES, MOCK_CONVERSATIONS_KEY, MOCK_CONVERSATIONS_MAX,
  MOCK_REPLY_TEXT, mockConversationStore, mockSiteKey, normalizeConversationMessages, normalizeMockConversationReply, normalizeMockConversations
} from "./mock-conversations.ts";

describe("Mock 对话：每个集当前是哪一段", () => {
  it("认数字键对象，丢掉坏条目，同一连接同一集只留最新的", () => {
    const list = normalizeMockConversations({
      0: { scope: "a", setId: "set-1", conversationId: "c-old", at: 1 },
      1: { scope: "a", setId: "set-1", conversationId: "c-new", at: 2 },
      2: { scope: "b", setId: "set-1", conversationId: "c-b", at: 3 },
      3: { scope: "a", setId: "", conversationId: "c", at: 4 },
      other: { scope: "a", setId: "set-2", conversationId: "c", at: 5 }
    });
    expect(list).toEqual([
      { scope: "a", setId: "set-1", conversationId: "c-new", at: 2 },
      { scope: "b", setId: "set-1", conversationId: "c-b", at: 3 }
    ]);
    expect(normalizeMockConversations(null)).toEqual([]);
  });

  it("最多留 100 条，旧的先丢", () => {
    const many = Array.from({ length: MOCK_CONVERSATIONS_MAX + 5 }, (_, i) => ({ scope: "a", setId: `set-${i}`, conversationId: `c-${i}`, at: i }));
    const list = normalizeMockConversations(many);
    expect(list).toHaveLength(MOCK_CONVERSATIONS_MAX);
    expect(list[0].setId).toBe("set-5");
  });

  it("读空 key 不写回；记下新对话替换同一集的旧对话，别的连接读不到", async () => {
    let data: Record<string, unknown> = {};
    const set = vi.fn(async (items: Record<string, unknown>) => { data = { ...data, ...items }; });
    const store = mockConversationStore({ get: async () => data, set }, {});
    expect(await store.current("a", "set-1")).toBeNull();
    expect(set).not.toHaveBeenCalled();
    await store.remember("a", "set-1", "c-1", 1);
    await store.remember("a", "set-1", "c-2", 2);
    expect(await store.current("a", "set-1")).toBe("c-2");
    expect(await store.current("b", "set-1")).toBeNull();
    expect(data[MOCK_CONVERSATIONS_KEY]).toEqual([{ scope: "a", setId: "set-1", conversationId: "c-2", at: 2 }]);
  });
});

const msg = (text: string, minute: number, role: "user" | "assistant" = "user") => ({ role, text, at: new Date(Date.UTC(2026, 11, 1, 2, minute)).toISOString() });

describe("Mock 对话：缓存上次读到的消息", () => {
  it("旧结构（只有对话 id）照常读出，没有消息；数字键的消息列表也认，坏消息丢掉、超长的截断", () => {
    const [old] = normalizeMockConversations([{ scope: "a", setId: "set-1", conversationId: "c-1", at: 1 }]);
    expect(old).toEqual({ scope: "a", setId: "set-1", conversationId: "c-1", at: 1 });
    const [entry] = normalizeMockConversations([{ scope: "a", setId: "set-1", conversationId: "c-1", at: 1, messages: {
      0: msg("你好", 1), 1: { role: "system", text: "x", at: msg("", 2).at }, 2: { role: "user", text: "没时间" }, 3: msg("x".repeat(MOCK_CACHED_TEXT + 10), 3, "assistant")
    } }]);
    expect(entry.messages?.map((item) => [item.role, item.text.length])).toEqual([["user", 2], ["assistant", MOCK_CACHED_TEXT]]);
    expect(normalizeConversationMessages(Array.from({ length: 40 }, (_, i) => msg(`第 ${i} 句`, i)), { max: MOCK_CACHED_MESSAGES, text: 100 })).toHaveLength(MOCK_CACHED_MESSAGES);
  });

  it("只有最近的 20 条带消息，其余只留对话 id", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ scope: "a", setId: `set-${i}`, conversationId: `c-${i}`, at: i, messages: [msg("说过的话", 1)] }));
    const list = normalizeMockConversations(many);
    expect(list.filter((item) => item.messages)).toHaveLength(MOCK_CONVERSATION_MESSAGE_ENTRIES);
    expect(list[0].messages).toBeUndefined();
    expect(list.at(-1)?.messages).toHaveLength(1);
  });

  it("存下读到的：同一段保留消息、换了一段清空；站点那一段把几段对话 id 都记下；omem 上没有了就删掉这一条", async () => {
    let data: Record<string, unknown> = {};
    const store = mockConversationStore({ get: async () => data, set: async (items: Record<string, unknown>) => { data = { ...data, ...items }; } }, {});
    await store.saveHistory("a", "set-1", { conversationId: "c-1", messages: [msg("一", 1), msg("二", 2, "assistant")] }, 1);
    await store.remember("a", "set-1", "c-1", 2);
    expect((await store.cached("a", "set-1"))?.messages).toHaveLength(2);
    await store.remember("a", "set-1", "c-2", 3);
    expect(await store.cached("a", "set-1")).toEqual({ conversationId: "c-2", conversationIds: ["c-2"], messages: [] });

    const site = mockSiteKey("https://shop.example.test");
    await store.remember("a", site, "c-s1", 4, true);
    await store.saveHistory("a", site, { conversationId: "c-s1", messages: [msg("站点上的", 4)] }, 5);
    await store.remember("a", site, "c-s2", 6, true);
    expect(await store.cached("a", site)).toEqual({ conversationId: "c-s2", conversationIds: ["c-s1", "c-s2"], messages: [msg("站点上的", 4)] });

    await store.saveHistory("a", "set-1", { conversationId: null, messages: [] });
    expect(await store.cached("a", "set-1")).toBeNull();
    expect(await store.cached("b", site)).toBeNull();
  });

  it("接口的返回按不可信数据校验：形状不对返回 null，提议只收带 id 和集 id 的", () => {
    expect(normalizeMockConversationReply(null)).toBeNull();
    expect(normalizeMockConversationReply({ conversationId: 3, messages: [] })).toBeNull();
    expect(normalizeMockConversationReply({ conversationId: "c-1" })).toBeNull();
    expect(normalizeMockConversationReply({ conversationId: null, messages: [], proposals: [] })).toEqual({ conversationId: null, messages: [], proposals: [] });
    const reply = normalizeMockConversationReply({
      conversationId: "c-1",
      messages: [msg("x".repeat(MOCK_REPLY_TEXT + 5), 1), { ...msg("回答", 2, "assistant"), runId: "r-1" }, { ...msg("坏的 runId", 3, "assistant"), runId: 5 }],
      proposals: [{ id: "p-1", setId: "set-1", status: "pending", conversationId: "c-1", runId: "r-1", baseRevision: 2, createdAt: "2026-12-01T02:00:00.000Z" }, { id: "p-2" }, { id: "p-1", setId: "set-1" }]
    });
    expect(reply?.messages.map((item) => [item.text.length, item.runId])).toEqual([[MOCK_REPLY_TEXT, undefined], [2, "r-1"], [8, undefined]]);
    expect(reply?.proposals.map((item) => item.id)).toEqual(["p-1"]);
  });

  it("几段对话的消息按时间合成一列", () => {
    expect(joinConversationMessages([[msg("a", 1), msg("c", 3)], [msg("b", 2)]]).map((item) => item.text)).toEqual(["a", "b", "c"]);
  });
});
