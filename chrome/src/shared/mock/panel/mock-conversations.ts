import { getStorageItems, setStorageItems, type RuntimeLike, type StorageAreaLike } from "../../extension-storage.ts";
import { normalizeStoredList } from "../../stored-list.ts";
import type { MockProposal } from "../mock-sync-types.ts";

// 侧边栏 Mock 页“和助手说”的当前对话：omem 对同一个人、同一个集有一段“当前对话”（`POST /api/mocks/assist` 返回的
// conversationId，`fresh:true` 另起一段），对话内容以 omem 为准（`GET /api/mocks/:id/conversation`，没有集时
// `GET /api/mocks/conversation?conversationId=`，docs/v2/adapters/browser-extension.md 第八节）。
// 这里存的 `omem.mock.conversations`（chrome.storage.local）只是缓存：
// - 当前是哪一段对话（assist 成功后后台记下；提议按对话 id 认是不是这一段的）；
// - 上次从 omem 读到的消息：侧边栏打开、还没取到接口之前先显示，离线或接口失败时继续显示。取到以后整份换成接口的。
// 按连接（mock-cache 的 scope）和键分开：键是集 id；还没有集时是 `site:<页面 origin>`（omem 每说一次都新开一段，
// 这一段里说过的几段对话 id 都记下，最多 5 段）。最多 100 条，旧的先丢；只有最近的 20 条带消息，免得缓存撑大。

export const MOCK_CONVERSATIONS_KEY = "omem.mock.conversations";
export const MOCK_CONVERSATIONS_MAX = 100;
/** 带消息的条目最多几条（按时间最近的）：其余只留对话 id */
export const MOCK_CONVERSATION_MESSAGE_ENTRIES = 20;
/** 缓存里每段最多几条消息、每条多长（omem 返回最多 50 条、每条 16000 字符） */
export const MOCK_CACHED_MESSAGES = 30;
export const MOCK_CACHED_TEXT = 4000;
/** 接口返回的上限，超出的当成坏数据截掉 */
export const MOCK_REPLY_MESSAGES = 50;
export const MOCK_REPLY_TEXT = 16000;
/** 没有集时一个站点记几段对话 */
export const MOCK_SITE_CONVERSATIONS = 5;

export interface MockConversationMessage {
  role: "user" | "assistant";
  text: string;
  /** omem 给的 UTC ISO 时间 */
  at: string;
  runId?: string;
}

export interface MockConversationEntry {
  /** 连接的归属（`mockCacheScope`）：换了 omem 或账号，旧连接记下的对话不算 */
  scope: string;
  /** 集 id；没有集时是 `site:<origin>` */
  setId: string;
  conversationId: string;
  at: number;
  /** 这一键下认的全部对话 id（没有集时一个站点可能有几段）；只有一段时省略 */
  conversationIds?: string[];
  /** 上次从 omem 读到的消息（缓存，按时间从早到晚） */
  messages?: MockConversationMessage[];
}

/** 后台给侧边栏的一份对话：source 说明是缓存、接口还是接口失败后退回的缓存 */
export interface MockHistory {
  conversationId: string | null;
  conversationIds: string[];
  messages: MockConversationMessage[];
  proposals: MockProposal[];
  source: "cache" | "omem" | "offline";
}

/** 还没有集时的缓存键 */
export function mockSiteKey(origin: string): string {
  return "site:" + origin;
}

const text = (value: unknown, max: number) => (typeof value === "string" && value.trim() && value.length <= max ? value : undefined);

/**
 * 校验并限长一组消息：omem 的返回和缓存都是不可信的 JSON。角色只认 user / assistant，时间要能解析，
 * 正文超长的截断（不丢整条），runId 不对就省略；只留最后 max 条。
 */
export function normalizeConversationMessages(raw: unknown, limits: { max: number; text: number }): MockConversationMessage[] {
  const list: MockConversationMessage[] = [];
  for (const entry of normalizeStoredList(raw)) {
    const value = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : null;
    if (!value || (value.role !== "user" && value.role !== "assistant") || typeof value.text !== "string" || !value.text.trim()) continue;
    if (typeof value.at !== "string" || value.at.length > 40 || Number.isNaN(Date.parse(value.at))) continue;
    const runId = text(value.runId, 100);
    list.push({ role: value.role, text: value.text.slice(0, limits.text), at: value.at, ...(runId ? { runId } : {}) });
  }
  return list.slice(-limits.max);
}

/** 接口返回的提议概要：只认带 id、集 id 的待处理项，其余字段按 MockProposal 的形状收 */
function normalizeProposals(raw: unknown): MockProposal[] {
  const list: MockProposal[] = [];
  for (const entry of normalizeStoredList(raw)) {
    const value = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : null;
    const id = text(value?.id, 200);
    const setId = text(value?.setId, 200);
    if (!value || !id || !setId || list.some((item) => item.id === id)) continue;
    const status = value.status === "accepted" || value.status === "rejected" ? value.status : "pending";
    list.push({
      id, setId, status,
      baseRevision: typeof value.baseRevision === "number" && Number.isFinite(value.baseRevision) ? value.baseRevision : 0,
      runId: text(value.runId, 100) ?? null,
      conversationId: text(value.conversationId, 200) ?? null,
      createdAt: text(value.createdAt, 40) ?? ""
    });
    if (list.length === 100) break;
  }
  return list;
}

/** omem 的 `{conversationId,messages,proposals}`：形状不对返回 null（调用方按接口失败处理） */
export function normalizeMockConversationReply(raw: unknown): Omit<MockHistory, "conversationIds" | "source"> | null {
  const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  if (!value || (value.conversationId !== null && !text(value.conversationId, 200)) || !Array.isArray(value.messages)) return null;
  return {
    conversationId: (value.conversationId as string | null) ?? null,
    messages: normalizeConversationMessages(value.messages, { max: MOCK_REPLY_MESSAGES, text: MOCK_REPLY_TEXT }),
    proposals: normalizeProposals(value.proposals)
  };
}

/** 几段对话的消息合成一列：按时间排，同一段里原来的先后不变 */
export function joinConversationMessages(parts: MockConversationMessage[][]): MockConversationMessage[] {
  return parts.flatMap((messages, part) => messages.map((message, index) => ({ message, part, index })))
    .sort((a, b) => Date.parse(a.message.at) - Date.parse(b.message.at) || a.part - b.part || a.index - b.index)
    .map((item) => item.message);
}

/** 读出记下的对话：也认数字键对象；坏条目丢掉；同一个连接和键只留最新的一条；只有最近的几条带消息 */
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
    // 旧结构没有 conversationIds、messages：缺了就当只有当前这一段、没有缓存的消息
    const ids = normalizeStoredList(value?.conversationIds).flatMap((id) => text(id, 200) ?? []);
    const conversationIds = [...new Set([...ids.filter((id) => id !== conversationId), conversationId])].slice(-MOCK_SITE_CONVERSATIONS);
    const messages = value?.messages === undefined ? [] : normalizeConversationMessages(value.messages, { max: MOCK_CACHED_MESSAGES, text: MOCK_CACHED_TEXT });
    list.push({ scope, setId, conversationId, at, ...(conversationIds.length > 1 ? { conversationIds } : {}), ...(messages.length ? { messages } : {}) });
  }
  const sorted = list.sort((a, b) => a.at - b.at).slice(-MOCK_CONVERSATIONS_MAX);
  // 只有最近的几条留消息：每条最多 30 × 4000 字符，100 条都带会把 storage 撑到几十 MB
  return sorted.map((entry, index) => {
    if (index >= sorted.length - MOCK_CONVERSATION_MESSAGE_ENTRIES || !entry.messages) return entry;
    const { messages: _messages, ...rest } = entry;
    return rest;
  });
}

/**
 * 记下一段对话成为这个键的当前对话（替换同一连接、同一键的旧记录）。
 * - 同一段对话：消息缓存留着。
 * - 换了一段（新对话、别处 fresh 了）：有集时整份换掉，消息清空；没有集时（append）接在这个站点的几段后面，消息留着。
 */
export function withMockConversation(list: readonly MockConversationEntry[], entry: MockConversationEntry, append = false): MockConversationEntry[] {
  const old = list.find((item) => item.scope === entry.scope && item.setId === entry.setId);
  let next = entry;
  if (old && old.conversationId === entry.conversationId) next = { ...old, ...entry, messages: entry.messages ?? old.messages, conversationIds: entry.conversationIds ?? old.conversationIds };
  else if (old && append) next = { ...entry, conversationIds: [...(old.conversationIds ?? [old.conversationId]), entry.conversationId], messages: entry.messages ?? old.messages };
  return normalizeMockConversations([...list.filter((item) => item !== old), next]);
}

export function mockConversationStore(area: StorageAreaLike, runtime: RuntimeLike = chrome.runtime) {
  async function read(): Promise<MockConversationEntry[]> {
    return normalizeMockConversations((await getStorageItems(area, MOCK_CONVERSATIONS_KEY, runtime))[MOCK_CONVERSATIONS_KEY]);
  }
  async function write(list: MockConversationEntry[]): Promise<void> {
    await setStorageItems(area, { [MOCK_CONVERSATIONS_KEY]: list }, runtime);
  }
  return {
    /** 读空 key 只返回 null，不回写 */
    async current(scope: string, setId: string): Promise<string | null> {
      return (await read()).find((item) => item.scope === scope && item.setId === setId)?.conversationId ?? null;
    },
    /** 缓存的这一份：当前对话、这个键下认的全部对话、上次读到的消息；没有时返回 null，不回写 */
    async cached(scope: string, setId: string): Promise<Omit<MockHistory, "proposals" | "source"> | null> {
      const entry = (await read()).find((item) => item.scope === scope && item.setId === setId);
      return entry ? { conversationId: entry.conversationId, conversationIds: entry.conversationIds ?? [entry.conversationId], messages: entry.messages ?? [] } : null;
    },
    async remember(scope: string, setId: string, conversationId: string, at = Date.now(), append = false): Promise<void> {
      await write(withMockConversation(await read(), { scope, setId, conversationId, at }, append));
    },
    /**
     * 存下从 omem 读到的一份（以接口为准）：conversationId 为 null（omem 上没有进行中的对话）时删掉这一条。
     * 消息按缓存的上限截短。
     */
    async saveHistory(scope: string, setId: string, history: { conversationId: string | null; conversationIds?: string[]; messages: MockConversationMessage[] }, at = Date.now()): Promise<void> {
      const list = await read();
      if (!history.conversationId) {
        if (list.some((item) => item.scope === scope && item.setId === setId)) await write(list.filter((item) => item.scope !== scope || item.setId !== setId));
        return;
      }
      const messages = normalizeConversationMessages(history.messages, { max: MOCK_CACHED_MESSAGES, text: MOCK_CACHED_TEXT });
      await write(withMockConversation(list, { scope, setId, conversationId: history.conversationId, at, conversationIds: history.conversationIds, messages }));
    }
  };
}
