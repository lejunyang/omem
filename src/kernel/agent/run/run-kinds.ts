import { modules } from "../../modules/sync.ts";

export const runKinds = [
  "commit-claim", "item-follow", "item-takeover", "study-trial", "peer-work", "archive",
  "archive-rule-draft", "ai-policy-draft", "ask", "front", "pair-scout", "pair-check", "pair-watch", "pair-second", "pair-followup", "agent", "agent-followup", "thread-summary", "ingest",
  "heartbeat",
  "sync",
  "ingest-shadow", "note-review",
  "wake",
  "triage", "digest", "peer-agent",
  "speaking-review", "quality-audit",
  "outcome-review", "asks-backfill",
  "first-look", "probe", "tab-plan",
] as const;
/** Include disabled modules so a saved filter still makes sense when a module returns. */
export function registeredRunKinds(manifests = modules()) {
  return new Set<string>([...runKinds, ...manifests.flatMap(m => Object.keys(m.runKinds ?? {}))]);
}
export interface ModuleRunKinds {}
export type CoreRunKind = (typeof runKinds)[number];
export type RunKind = CoreRunKind | keyof ModuleRunKinds;
