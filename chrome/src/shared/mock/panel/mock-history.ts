import type { MockConversationMessage, MockHistory } from "./mock-conversations.ts";
import type { MockProposal } from "../mock-sync-types.ts";

// 侧边栏 Mock 页对话区的一行一行：omem 读回来的消息（本人说的、助手答的）加上侧边栏自己的说明（“存下来了”、
// “这一轮没有交回改动”、“助手这次用不了这台浏览器”）。纯函数，给 use-mock-assist.ts 用，单元测试在同名 test。

export interface AssistTurn {
  role: "me" | "assistant" | "note";
  text: string;
  tone?: "default" | "danger" | "ok";
  /** 毫秒时间：排序用。omem 的消息按它给的时间，本地的按发生的时间 */
  at: number;
  /** 从 omem（或它的缓存）读来的；没有的是侧边栏本地加的（刚发出、还没读回的话和各种说明） */
  fromOmem?: boolean;
  runId?: string;
  /** 说明的种类：浏览器用不了的那句单独标出来（界面上不显眼） */
  kind?: "browser";
}

/** omem 的一条消息变成对话区的一行 */
export function turnFromMessage(message: MockConversationMessage): AssistTurn {
  return { role: message.role === "user" ? "me" : "assistant", text: message.text, at: Date.parse(message.at) || 0, fromOmem: true,
    ...(message.runId ? { runId: message.runId } : {}) };
}

/**
 * 读回 omem 的消息后合成对话区：omem 的为准（上次读到的那批整份换掉），本地加的说明留着；
 * 本地刚发出的话，omem 里已经有同样一句（本人的原话）就不再单列，没有的（还没写进去、读的时候还在路上）留着。
 * 按时间排，时间相同时 omem 的在前、同一来源内原来的先后不变。
 */
export function mergeAssistTurns(local: readonly AssistTurn[], messages: readonly MockConversationMessage[]): AssistTurn[] {
  const remote = messages.map(turnFromMessage);
  const said = new Map<string, number>();
  for (const turn of remote) if (turn.role === "me") said.set(turn.text.trim(), (said.get(turn.text.trim()) ?? 0) + 1);
  const kept = local.filter((turn) => {
    if (turn.fromOmem) return false;
    if (turn.role !== "me") return true;
    const left = said.get(turn.text.trim()) ?? 0;
    if (!left) return true;
    said.set(turn.text.trim(), left - 1);
    return false;
  });
  return [...remote.map((turn, index) => ({ turn, index, from: 0 })), ...kept.map((turn, index) => ({ turn, index, from: 1 }))]
    .sort((a, b) => a.turn.at - b.turn.at || a.from - b.from || a.index - b.index)
    .map((item) => item.turn);
}

/** 一段对话在侧边栏里和“读回来”有关的那几样 */
export interface TalkHistoryState {
  turns: AssistTurn[];
  conversationId: string | null;
  conversationIds: string[];
  /** 点了「新对话」还没发下一句 */
  fresh: boolean;
  /** 记录从哪来：还没读过、本地缓存、omem、读不到 omem（显示的是缓存） */
  history: "none" | "cache" | "omem" | "offline";
}

/**
 * 后台给的一份对话怎么放进这一段（use-mock-assist.ts 的 apply）：
 * - 点了「新对话」还没发：omem 那边还是旧的那段，什么都不动；
 * - 缓存只在还没显示过东西时用；读不到 omem 时，已经读到过 omem 的留着，只标离线；还没有的显示缓存并标离线；
 * - 有集时 omem 的当前对话换了一段（别处另起了新对话）：记录、卡片、等待一起换掉（switched）；
 * - 合并记录（mergeAssistTurns），返回这段对话里还等着、要读详情显示的提议（只认这段对话的待处理提议，最多 5 条）。
 * 返回 null 表示不动。
 */
export function applyHistory(talk: TalkHistoryState, history: MockHistory, site: boolean):
  | { state: TalkHistoryState; switched: boolean; show: MockProposal[] }
  | null {
  if (talk.fresh) return null;
  if (history.source === "cache" && talk.history !== "none") return null;
  if (history.source === "offline" && talk.history === "omem") return { state: { ...talk, history: "offline" }, switched: false, show: [] };
  const switched = history.source === "omem" && !site && !!history.conversationId && !!talk.conversationId && history.conversationId !== talk.conversationId;
  const state: TalkHistoryState = { ...talk, turns: mergeAssistTurns(switched ? [] : talk.turns, history.messages), history: history.source };
  if (history.conversationId) {
    state.conversationId = history.conversationId;
    state.conversationIds = site ? [...new Set([...talk.conversationIds, ...history.conversationIds])] : [history.conversationId];
  }
  const show = history.source === "omem"
    ? history.proposals.filter((item) => item.status === "pending" && !!item.conversationId && state.conversationIds.includes(item.conversationId)).slice(-5)
    : [];
  return { state, switched, show };
}

/** 一张提议卡放进列表：同一个提议（事件和读回的对话可能同时到）只留一张，已有的原位更新 */
export function upsertById<T extends { id: string }>(list: T[], item: T): T[] {
  const at = list.findIndex((other) => other.id === item.id);
  if (at < 0) return [...list, item];
  const next = [...list];
  next.splice(at, 1, { ...list[at], ...item });
  return next;
}

/** 这一轮（runId）助手是不是已经答了：读回来的消息里有它的回答 */
export function answeredRun(turns: readonly AssistTurn[], runId: string): boolean {
  return turns.some((turn) => turn.role === "assistant" && turn.runId === runId);
}
