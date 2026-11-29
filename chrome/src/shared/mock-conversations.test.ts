import { describe, expect, it, vi } from "vitest";
import { MOCK_CONVERSATIONS_KEY, MOCK_CONVERSATIONS_MAX, mockConversationStore, normalizeMockConversations } from "./mock-conversations.ts";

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
