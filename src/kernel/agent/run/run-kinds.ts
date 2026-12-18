export const runKinds = [
  "commit-claim", "item-follow", "item-takeover", "study-trial", "peer-work", "archive",
  "archive-rule-draft", "ai-policy-draft", "ask", "front", "pair-scout", "pair-check", "pair-watch", "pair-second", "pair-followup", "agent", "agent-followup", "thread-summary", "ingest",
  "heartbeat",
  "sync", "brief",
  "ingest-shadow", "note-review",
  "wake",
  "triage", "digest", "peer-agent",
  "speaking-review", "quality-audit",
  "outcome-review", "asks-backfill",
  "first-look", "probe", "supervise", "tab-plan",
] as const;
export interface ModuleRunKinds {}
export type CoreRunKind = (typeof runKinds)[number];
export type RunKind = CoreRunKind | keyof ModuleRunKinds;
