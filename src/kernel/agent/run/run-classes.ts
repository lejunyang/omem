import { PAIR_LABELS } from "../../../loops/chat/pair/pair-labels.ts";
/** Stable policy categories shared by settings, the scheduler and the routing model. */
export const runClasses = {
  routine: { name: "日常整理", description: "每来一批材料就跑，次数多、量大，要省、要稳", kinds: ["ingest", "ingest-shadow", "archive", "archive-rule-draft", "thread-summary", "memory-review", "memory-organize", "skill-organize", "item-settle", "item-follow", "item-takeover", "commit-claim", "learn-feed", "note-review", "curate", "sync", "role-merge", "lark-resource-parse", "distill-scout", "file-scout", "miss-scout", "asks-backfill"], roles: ["ingest", "distill-scout", "file-scout", "miss-scout", "asks-writer", "archivist", "archive-rule-writer", "summarizer", "memory-reviewer", "memory-organizer", "skill-organizer", "item-follow", "commit-claim", "note-reviewer", "curator"] },
  watch: { name: "巡检与分诊", description: "频繁触发，需要快速发现和分诊问题", kinds: ["heartbeat", "triage", "mention", "first-look", "listen-triage", "intake-meeting-check", "digest", "problem-follow", "item-deadline-check", "kb-scout", "wake", "listen-coach"], roles: ["heartbeat", "triager", "mention-triage", "first-look", "listen-triage", "intake-meeting-check", "distiller", "kb-scout", "listen-coach"] },
  pair: { name: PAIR_LABELS.name, description: "替正在回答的助手查遗漏的材料，短时并行；帮查与检查默认用省组，盯着不低于工作轮，双答选同档的另一家", kinds: ["pair-scout", "pair-check", "pair-watch", "pair-second"], roles: ["pair-scout", "pair-checker", "pair-watcher"] },
  chat: { name: "对话", description: "有人在等回答", kinds: ["ask", "pair-followup", "front", "lark-command", "guest", "lark-guest-trial", "tutor", "tab-plan"], roles: ["assistant", "front-desk", "gatekeeper", "guest", "tutor", "coach", "tab-organizer"] },
  writing: { name: "写作", description: "写作与组织知识，输出长", kinds: ["wiki-plan", "wiki-write", "wiki-organize", "wiki-resolve", "wiki-sweep", "wiki-gate", "distill", "brief", "dream", "work-state"], roles: ["wiki-planner", "wiki-writer", "wiki-organizer", "wiki-checker", "wiki-gate", "brief", "dreamer", "work-state"] },
  // 巡检和写作分开：写的要强，巡检次数多、用省的就行，两边的规则互不影响。
  lint: { name: "Wiki 巡检", description: "定期检查页面有没有过时、断链、和材料对不上；次数多，用省的就行", kinds: ["wiki-lint"], roles: ["wiki-linter"] },
  coding: { name: "编码", description: "按编码角色的设置实现需求", kinds: ["code", "design", "req-split"], roles: ["coder", "tech-designer", "req-splitter", "business-analyst"] },
  review: { name: "评审", description: "按评审角色的设置独立检查", kinds: ["review", "coding-tour", "quality-audit", "outcome-review", "flow-review", "profile-review", "replay-judge", "eval-judge", "eval-author", "speaking-review"], roles: ["reviewer", "review-business", "review-arch", "review-style", "review-history", "review-simplify", "review-lead", "coding-tour", "replay-judge", "outcome-reviewer"] },
  agents: { name: "主动调查与交办", description: "从对话交给助手或档案的任务，包括后续调查", kinds: ["agent", "ai-policy-draft", "agent-followup"], roles: [] },
  background: { name: "后台轻量任务", description: "自动检查工作线、事项收尾和例行采集", kinds: [], roles: [] },
  alerts: { name: "报警与监控", description: "消息、文档、平台事件等触发的规则交办", kinds: ["rule-fire", "rule-script"], roles: [] },
  scheduled: { name: "定时报告与复杂规则", description: "按时间触发的规则交办，其他规则也可以单独选这一类", kinds: [], roles: [] },
  peer: { name: "跨设备交办", description: "其他设备交来的任务", kinds: ["peer-agent", "peer-work"], roles: [] },
  other: { name: "未分类任务", description: "没有登记用途的运行，默认按角色选择 AI", kinds: [], roles: [] },
  flows: { name: "流程与研究", description: "按阶段推进，可以为每个阶段指定 AI", kinds: ["flow-stage", "flow-runner", "flows-request", "flow-reconcile", "flow-blocker-check", "study-trial", "peer-trial"], roles: ["flow-reconcile"] },
  supervise: { name: "长任务跟进", description: "长任务由一个固定的强模型跟进到底，要强、要稳定", kinds: ["supervise"], roles: ["supervisor"] },
} satisfies Record<string, { name: string; description: string; kinds: string[]; roles: string[] }>;
export type BuiltinClass = keyof typeof runClasses;
export type RunClass = BuiltinClass | `custom-${string}`;
export const classIds = Object.keys(runClasses) as BuiltinClass[];
export const internalKinds = ["probe", "queries-preview", "replay", "replay-arm", "eval", "eval-arm"];
export function runClass(kind?: string, role?: string, declared?: BuiltinClass): BuiltinClass | undefined {
  if (kind && internalKinds.includes(kind)) return undefined;
  if (declared) return declared;
  if (role === "supervisor" || kind === "supervise") return "supervise";
  const lookup = (key: "kinds" | "roles", value?: string) => value && classIds.find(id => (runClasses[id][key] as string[]).includes(value));
  return lookup("kinds", kind) || lookup("roles", role) || "other";
}
