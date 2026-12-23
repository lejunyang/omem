import { PAIR_LABELS } from "../../../loops/chat/pair/pair-labels.ts";
/** Stable policy categories shared by settings, the scheduler and the routing model. */
export const runClasses = {
  routine: { name: "日常整理", description: "每来一批材料就跑，次数多、量大，要省、要稳", kinds: ["ingest", "ingest-shadow", "archive", "archive-rule-draft", "thread-summary", "memory-review", "memory-organize", "skill-organize", "item-settle", "item-follow", "item-takeover", "commit-claim", "learn-feed", "note-review", "curate", "sync", "role-merge", "lark-resource-parse", "distill-scout", "file-scout", "miss-scout", "asks-backfill"], roles: ["ingest", "distill-scout", "file-scout", "miss-scout", "asks-writer", "archivist", "archive-rule-writer", "summarizer", "memory-reviewer", "memory-organizer", "skill-organizer", "item-follow", "commit-claim", "note-reviewer", "curator"] },
  watch: { name: "巡检与分诊", description: "频繁触发，需要快速发现和分诊问题", kinds: ["heartbeat", "triage", "mention", "first-look", "listen-triage", "digest", "problem-follow", "item-deadline-check", "kb-scout", "wake", "listen-coach"], roles: ["heartbeat", "triager", "mention-triage", "first-look", "listen-triage", "distiller", "kb-scout", "listen-coach"] },
  pair: { name: PAIR_LABELS.name, description: "替正在回答的助手查遗漏的材料，短时并行；帮查与检查默认用省组，盯着不低于工作轮，双答选同档的另一家", kinds: ["pair-scout", "pair-check", "pair-watch", "pair-second"], roles: ["pair-scout", "pair-checker", "pair-watcher"] },
  chat: { name: "对话", description: "有人在等回答", kinds: ["ask", "pair-followup", "front", "lark-command", "guest", "lark-guest-trial", "tutor", "tab-plan"], roles: ["assistant", "front-desk", "gatekeeper", "guest", "tutor", "coach", "tab-organizer"] },
  writing: { name: "写作", description: "写作与组织知识，输出长", kinds: ["wiki-plan", "wiki-write", "wiki-organize", "wiki-resolve", "wiki-sweep", "wiki-gate", "distill", "brief", "dream", "work-state"], roles: ["wiki-planner", "wiki-writer", "wiki-organizer", "wiki-checker", "wiki-gate", "brief", "dreamer", "work-state"] },
  // 巡检和写作分开：写的要强，巡检次数多、用省的就行，两边的规则互不影响。
  lint: { name: "Wiki 巡检", description: "定期检查页面有没有过时、断链、和材料对不上；次数多，用省的就行", kinds: ["wiki-lint"], roles: ["wiki-linter"] },
  coding: { name: "编码", description: "按编码角色的设置实现需求", kinds: ["code", "design", "req-split"], roles: ["coder", "tech-designer", "req-splitter", "business-analyst"] },
  review: { name: "评审", description: "按评审角色的设置独立检查", kinds: ["review", "quality-audit", "outcome-review", "flow-review", "profile-review", "replay-judge", "eval-judge", "speaking-review"], roles: ["reviewer", "review-business", "review-arch", "review-style", "review-history", "review-simplify", "review-lead", "replay-judge", "outcome-reviewer"] },
  agents: { name: "调查与交办", description: "档案和其他设备承接的任务，内容差别大", kinds: ["agent", "ai-policy-draft", "agent-followup", "peer-agent", "peer-work", "rule-fire", "rule-script"], roles: [] },
  flows: { name: "流程与研究", description: "按阶段推进，可以为每个阶段指定 AI", kinds: ["flow-stage", "flow-runner", "flows-request", "flow-reconcile", "flow-blocker-check", "study-trial", "peer-trial"], roles: ["flow-reconcile"] },
  supervise: { name: "长任务跟进", description: "长任务由一个固定的强模型跟进到底，要强、要稳定", kinds: ["supervise"], roles: ["supervisor"] },
} satisfies Record<string, { name: string; description: string; kinds: string[]; roles: string[] }>;
export type RunClass = keyof typeof runClasses;
export const classIds = Object.keys(runClasses) as RunClass[];
export const internalKinds = ["probe", "queries-preview", "replay", "replay-arm", "eval", "eval-arm"];
export function runClass(kind?: string, role?: string, declared?: RunClass): RunClass | undefined {
  if (kind && internalKinds.includes(kind)) return undefined;
  if (declared) return declared;
  if (role === "supervisor" || kind === "supervise") return "supervise";
  const lookup = (key: "kinds" | "roles", value?: string) => value && classIds.find(id => (runClasses[id][key] as string[]).includes(value));
  return lookup("kinds", kind) || lookup("roles", role) || "agents";
}
