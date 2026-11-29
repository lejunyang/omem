import type { MockTabState } from "./mock-session.ts";
import type { CompiledInterface } from "./mock-compile.ts";
import type { MockSample } from "./mock-samples.ts";
import type { MockContent, MockVariant } from "./mock-set.ts";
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
  assist: Cmd<{ text: string; setId?: string; space?: string }, { conversationId: string; runId: string }>;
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
