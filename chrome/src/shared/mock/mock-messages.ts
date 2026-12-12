import type { MockTabState } from "./mock-session.ts";
import type { CompiledInterface } from "./mock-compile.ts";
import type { MockSample } from "./panel/mock-samples.ts";
import type { MockContent, MockVariant } from "./mock-set.ts";
import type { MockHistory } from "./panel/mock-conversations.ts";
import type { MockDecision, MockLocation, MockProposal, MockProposalPreview, MockRevision, MockSet, MockSetSummary, MockSnapshot } from "./mock-sync-types.ts";

export interface MockHit {
  setId: string; interfaceId: string; variantId: string; reason: CompiledInterface["reason"];
  method: string; url: string; at: number; patchMiss: boolean; returned: boolean;
}
export type MockMutation =
  | { kind: "enabled" | "inherit"; value: boolean }
  | { kind: "draft"; setId: string; id: string; variant: MockVariant | null }
  | { kind: "sets"; ids: string[] }
  | { kind: "scene"; setId: string; id: string }
  | { kind: "switch"; setId: string; id: string; on: boolean }
  | { kind: "dimension" | "flow" | "override"; setId: string; id: string; value: string | null };

export interface MockPageView {
  state: MockTabState; sets: MockSetSummary[]; compiled: CompiledInterface[];
  offline: boolean; sampleCount: number;
}
type Saved = Pick<MockSetSummary, "id" | "revision" | "space">;
type SetId = { id: string };
type ProposalId = SetId & { proposal: string };
type Cmd<A, V> = { args: A; value: V };
export interface MockCommands {
  state: Cmd<{}, MockPageView>;
  change: Cmd<{ mutation: MockMutation }, MockPageView>;
  hits: Cmd<{}, MockHit[]>;
  link: Cmd<{}, string>;
  get: Cmd<SetId, MockSet>;
  create: Cmd<{ space: string | null; data: MockSnapshot }, Saved>;
  save: Cmd<SetId & { baseRevision: number; data: MockSnapshot; note?: string }, Saved>;
  delete: Cmd<SetId & { baseRevision: number }, void>;
  publish: Cmd<SetId & { space: string }, Saved>;
  revisions: Cmd<SetId, MockRevision[]>;
  revert: Cmd<SetId & { revision: number; baseRevision: number }, Saved>;
  proposals: Cmd<SetId, MockProposal[]>;
  proposal: Cmd<ProposalId, MockProposalPreview>;
  try: Cmd<ProposalId, MockPageView>;
  endTrial: Cmd<{}, MockPageView>;
  accept: Cmd<ProposalId, MockDecision>;
  reject: Cmd<ProposalId, MockDecision>;
  sampling: Cmd<{ enabled: boolean }, number>;
  samples: Cmd<{}, MockSample[]>;
  sampleScene: Cmd<{}, MockContent>;
  /** browser：这台浏览器在助手通道里登记的 id（没登记、站点名单为空时不带）；omem 不认时回 browserIgnored 说明 */
  assist: Cmd<{ text: string; setId?: string; space?: string; fresh?: boolean; browser?: string }, { conversationId: string; runId: string; browserIgnored?: string }>;
  /**
   * 这个集（没有 id 时是这个站点）当前的 Mock 对话：cached 只读本地缓存（先显示用），否则问 omem，
   * 读到了更新缓存（source "omem"），读不到退回缓存（source "offline"）。从来没说过话时 conversationId 为 null。
   */
  history: Cmd<{ id?: string; cached?: boolean }, MockHistory>;
  site: Cmd<{}, MockLocation[]>;
}
export type MockCommand = { [K in keyof MockCommands]: { type: "omem-mock:command"; tabId: number; op: K } & MockCommands[K]["args"] }[keyof MockCommands];
export type MockReply<K extends keyof MockCommands> = { ok: true; value: MockCommands[K]["value"] } |
  { ok: false; error: string; status?: number; current?: MockSet };
export interface MockChangedMessage { type: "omem-mock:changed"; tabId: number; event?: import("./mock-events.ts").MockEvent }
export const MOCK_CHANGED = "omem-mock:changed";

export function mockCommand<K extends keyof MockCommands>(tabId: number, op: K, args: MockCommands[K]["args"]): Promise<MockReply<K>> {
  return chrome.runtime.sendMessage({ ...args, type: "omem-mock:command", tabId, op });
}

/**
 * 管理页用的“集的清单”：不跟着哪个标签页（tabId 无关），列出本人在当前连接上能读的全部集和这台浏览器里的本地集，
 * 能导入（建本地集）、导出（读详情）、把本地集存到 omem、删除。写完后后台让各标签页重读。
 */
export interface MockLibraryCommands {
  list: Cmd<{}, { sets: MockSetSummary[]; offline: boolean; server: string | null }>;
  get: Cmd<SetId, MockSet>;
  create: Cmd<{ space: string | null; data: MockSnapshot }, Saved>;
  publish: Cmd<SetId & { space: string }, Saved>;
  delete: Cmd<SetId & { baseRevision: number }, void>;
}
export const MOCK_LIBRARY = "omem-mock:library";
export type MockLibraryCommand = { [K in keyof MockLibraryCommands]: { type: typeof MOCK_LIBRARY; op: K } & MockLibraryCommands[K]["args"] }[keyof MockLibraryCommands];
export type MockLibraryReply<K extends keyof MockLibraryCommands> = { ok: true; value: MockLibraryCommands[K]["value"] } | { ok: false; error: string; status?: number };

export function mockLibrary<K extends keyof MockLibraryCommands>(op: K, args: MockLibraryCommands[K]["args"]): Promise<MockLibraryReply<K>> {
  return chrome.runtime.sendMessage({ ...args, type: MOCK_LIBRARY, op });
}
