export const runKinds = [
  "commit-claim", "item-follow", "item-takeover", "flow-reconcile", "flow-blocker-check", "flow-review", "study-trial", "peer-work", "peer-trial", "flow-stage", "flow-runner", "archive",
  "archive-rule-draft", "ai-policy-draft", "ask", "front", "pair-scout", "pair-check", "pair-watch", "pair-second", "pair-followup", "agent", "agent-followup", "thread-summary", "learn-feed", "ingest",
  "wiki-plan", "wiki-write", "wiki-lint", "wiki-organize", "wiki-resolve", "wiki-migrate", "heartbeat",
  "dream", "code", "review", "tutor", "sync", "brief", "curate",
  "ingest-shadow", "note-review", "memory-review", "memory-organize", "skill-organize", "item-settle", "role-merge",
  "profile-review", "rule-fire", "rule-script", "guest", "lark-command", "lark-resource-parse", "wake",
  "triage", "digest", "peer-agent", "replay", "replay-arm", "replay-judge", "eval", "eval-arm", "eval-judge", "kb-scout",
  "req-split", "design", "speaking-review", "mention", "work-state", "quality-audit", "wiki-sweep",
  "listen-coach", "outcome-review", "distill", "distill-scout", "file-scout", "miss-scout", "asks-backfill", "problem-follow", "item-deadline-check",
  "first-look", "probe", "supervise", "tab-plan", "listen-triage",
] as const;
export interface ModuleRunKinds {}
export type CoreRunKind = (typeof runKinds)[number];
export type RunKind = CoreRunKind | keyof ModuleRunKinds;
