import type { CoreRunKind, RunKind } from "../../kernel/agent/run/run-kinds.ts";

export const scenes = ["问答", "排查", "编码", "评审", "文档与知识", "会议", "提醒与跟进", "整理（后台）", "其他"] as const;
export type Scene = typeof scenes[number];
/** 核心运行逐项归类；模块从核心接管、名字没变的运行（清单 `adopts.runKinds`）照旧归类。其他模块和历史上不认识的类型归入「其他」。 */
export const sceneTable = {
  "tab-plan": "问答", "pair-scout": "整理（后台）", "pair-check": "整理（后台）", "pair-watch": "整理（后台）", "pair-second": "问答", "pair-followup": "问答",
  ask: "问答", front: "问答", guest: "问答", "peer-agent": "问答", "lark-command": "问答", tutor: "问答",
  agent: "排查", "agent-followup": "排查", "rule-fire": "排查", "rule-script": "排查", "first-look": "排查", probe: "排查", "queries-preview": "排查", "study-trial": "排查", "peer-trial": "排查", "peer-work": "排查",
  code: "编码", "coding-check": "编码", "req-split": "编码", design: "编码", review: "评审", "coding-tour": "评审", "coding-trial": "评审", "speaking-review": "评审", "note-review": "评审",
  "intake-meeting-check": "会议",
  brief: "文档与知识", "lark-resource-parse": "文档与知识",
  supervise: "提醒与跟进", "actions-execute": "提醒与跟进", "items-notice-send": "提醒与跟进", "item-deadline-check": "提醒与跟进", "commit-claim": "提醒与跟进", "item-follow": "提醒与跟进", "item-takeover": "提醒与跟进", "flow-reconcile": "提醒与跟进", "flows-request": "提醒与跟进", "flow-blocker-check": "提醒与跟进", heartbeat: "提醒与跟进", wake: "提醒与跟进", mention: "提醒与跟进", "item-settle": "提醒与跟进", "work-state": "提醒与跟进", "flow-stage": "提醒与跟进", "flow-runner": "提醒与跟进", "problem-follow": "提醒与跟进",
  archive: "整理（后台）", "ai-policy-draft": "其他", "archive-rule-draft": "整理（后台）", "thread-summary": "整理（后台）", "learn-feed": "整理（后台）",
  ingest: "整理（后台）", "ingest-shadow": "整理（后台）", "wiki-plan": "整理（后台）", "wiki-write": "整理（后台）", "wiki-lint": "整理（后台）",
  "wiki-organize": "整理（后台）", "wiki-resolve": "整理（后台）", "wiki-sweep": "整理（后台）", "wiki-gate": "整理（后台）", distill: "整理（后台）",
  dream: "整理（后台）", sync: "整理（后台）", curate: "整理（后台）", "lark-guest-trial": "整理（后台）", "memory-review": "整理（后台）", "memory-organize": "整理（后台）", "skill-organize": "整理（后台）",
  "role-merge": "整理（后台）", "profile-review": "整理（后台）", "flow-review": "整理（后台）", triage: "整理（后台）", digest: "整理（后台）",
  replay: "整理（后台）", "replay-arm": "整理（后台）", "replay-judge": "整理（后台）", eval: "整理（后台）", "eval-arm": "整理（后台）", "eval-judge": "整理（后台）", "eval-author": "整理（后台）", "kb-scout": "整理（后台）", "quality-audit": "整理（后台）", "listen-coach": "整理（后台）", "listen-triage": "整理（后台）", "outcome-review": "整理（后台）", "distill-scout": "整理（后台）", "file-scout": "整理（后台）", "miss-scout": "整理（后台）", "asks-backfill": "整理（后台）",
} satisfies Record<CoreRunKind, Scene> & Partial<Record<RunKind, Scene>>;

export const profileScenes: Record<string, Scene> = {
  "wiki-writer": "文档与知识", writer: "文档与知识", distiller: "文档与知识", summarizer: "文档与知识",
  reviewer: "评审", "review-lead": "评审", coder: "编码", investigator: "排查", "meeting-assistant": "会议", "intake-meeting-check": "会议",
};
/** Ticks on a timer: counted as use only when they came to something. */
const TICKS = new Set(["heartbeat", "wake", "item-settle", "work-state"]);
export function sceneOf(r: { kind: string; spec?: string | null; roles?: string | null; via?: string | null; quiet?: number | boolean | null }): Scene {
  // A patrol every quarter of an hour that found nothing to say is the system idling, not someone
  // using it: with the upkeep, not in the usage totals. One that reminded or acted stays 提醒与跟进.
  if (r.quiet && TICKS.has(r.kind)) return "整理（后台）";
  if (["agent", "agent-followup", "rule-fire", "rule-script"].includes(r.kind)) {
    if (r.via === "mention") return "提醒与跟进";
    if (r.spec && profileScenes[r.spec]) return profileScenes[r.spec];
    for (const role of (r.roles ?? "").split("|")) if (profileScenes[role]) return profileScenes[role];
  }
  return Object.hasOwn(sceneTable, r.kind) ? sceneTable[r.kind as keyof typeof sceneTable] : "其他";
}
