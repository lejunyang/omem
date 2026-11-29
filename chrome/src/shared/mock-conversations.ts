import { getStorageItems, setStorageItems, type RuntimeLike, type StorageAreaLike } from "./extension-storage.ts";
import { normalizeStoredList } from "./stored-list.ts";

// 侧边栏 Mock 页“和助手说”的当前对话：omem 对同一个人、同一个集有一段“当前对话”（`POST /api/mocks/assist` 返回的
// conversationId，`fresh:true` 另起一段）。提议按对话 id 认是不是这一段的（docs/v2/browser-extension.md 第八节
// 「扩展调用约定」），侧边栏关了再开也要知道当前是哪一段，所以后台在每次 assist 成功后记下来。
// 存 chrome.storage.local（`omem.mock.conversations`）：按连接（mock-cache 的 scope）和集 id 分开，最多 100 条，旧的先丢。

export const MOCK_CONVERSATIONS_KEY = "omem.mock.conversations";
export const MOCK_CONVERSATIONS_MAX = 100;

export interface MockConversationEntry {
  /** 连接的归属（`mockCacheScope`）：换了 omem 或账号，旧连接记下的对话不算 */
  scope: string;
  setId: string;
  conversationId: string;
  at: number;
}

const text = (value: unknown, max: number) => (typeof value === "string" && value.trim() && value.length <= max ? value : undefined);

/** 读出记下的对话：也认数字键对象；坏条目丢掉；同一个连接和集只留最新的一条 */
export function normalizeMockConversations(raw: unknown): MockConversationEntry[] {
  const list: MockConversationEntry[] = [];
  for (const entry of normalizeStoredList(raw)) {
    const value = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : null;
    const scope = text(value?.scope, 2000);
    const setId = text(value?.setId, 200);
    const conversationId = text(value?.conversationId, 200);
    const at = typeof value?.at === "number" && Number.isFinite(value.at) ? value.at : 0;
    if (!scope || !setId || !conversationId) continue;
    const same = list.findIndex((item) => item.scope === scope && item.setId === setId);
    if (same >= 0 && list[same].at >= at) continue;
    if (same >= 0) list.splice(same, 1);
    list.push({ scope, setId, conversationId, at });
  }
  return list.sort((a, b) => a.at - b.at).slice(-MOCK_CONVERSATIONS_MAX);
}

/** 记下一段对话成为这个集的当前对话（替换同一连接、同一集的旧记录） */
export function withMockConversation(list: readonly MockConversationEntry[], entry: MockConversationEntry): MockConversationEntry[] {
  return normalizeMockConversations([...list.filter((item) => item.scope !== entry.scope || item.setId !== entry.setId), entry]);
}

export function mockConversationStore(area: StorageAreaLike, runtime: RuntimeLike = chrome.runtime) {
  async function read(): Promise<MockConversationEntry[]> {
    return normalizeMockConversations((await getStorageItems(area, MOCK_CONVERSATIONS_KEY, runtime))[MOCK_CONVERSATIONS_KEY]);
  }
  return {
    /** 读空 key 只返回 null，不回写 */
    async current(scope: string, setId: string): Promise<string | null> {
      return (await read()).find((item) => item.scope === scope && item.setId === setId)?.conversationId ?? null;
    },
    async remember(scope: string, setId: string, conversationId: string, at = Date.now()): Promise<void> {
      await setStorageItems(area, { [MOCK_CONVERSATIONS_KEY]: withMockConversation(await read(), { scope, setId, conversationId, at }) }, runtime);
    }
  };
}
