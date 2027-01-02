import type { Condition } from "../components/RuleConditions.vue";
import type { FirstLookFields as FirstLook } from "./first-look";

/**
 * Rules: "when this happens, have this done" (docs/v2/loops/rules.md). The owner's words are the rule;
 * conditions are what the host evaluates, the model writes them and judges what they cannot say.
 */
export type Reply = "none" | "draft" | "auto";
type Unless = "owner-engaged" | "answered";
export type Action =
  | { type: "agent"; spec: string; space?: string; task: string; ownTopic: boolean; reply: Reply | "silent"; hideThinking?: boolean; failureTo?: "owner" | "chat"; allowUrgent?: boolean; allowPrivate?: boolean; merge?: boolean; mergeReply?: "combined" | "separate"; template?: string; docTemplate?: string; section?: string; category?: string; ai?: { profile: string; model?: string; effort?: string }; fullAccess?: boolean; runAs?: string[]; runAsAnyone?: boolean; runAsFor?: "member" } & FirstLook
  | { type: "watch"; spec: string; on: "all" | "mention" | "keyword"; pattern?: string; reply: Reply }
  | { type: "context"; context: string; adopt?: boolean }
  | { type: "invite-bot" }
  | { type: "create-item"; title: string; owner?: string }
  | { type: "start-flow"; flow: string }
  | { type: "forward"; to: { chatId: string; name: string; kind: "group" | "p2p" | "origin" }; note: string }
  | { type: "wait-message"; chatId: string; name: string; minutes: number; contains: string; matches: string; onTimeout: "notify" | "none" }
  | { type: "capture" }
  | { type: "notify"; urgent: boolean; quiet?: boolean }
  | { type: "meeting-bot"; bots: string[]; confirm: boolean | Condition; record: boolean; spec: string; space?: string; task: string; answer: boolean; answerFrom?: "all" | "owner"; answerMode?: "draft" | "auto"; answerMax?: number; answerSpoken?: boolean; answerBy?: "assistant" | "guest"; answerNames?: string[]; proactive?: boolean; proactiveMax?: number; meetingKind?: "auto" | "problem" | "review" | "other"; importShared: boolean; leaveWithOwner: boolean; notifyJoinFail?: boolean; listen?: "window" | "after"; listenEvery?: number; listenLines?: number; listenPrefilter?: boolean; listenRollover?: number }
  | { type: "delay"; minutes: number }
  | { type: "check"; question: string }
  | { type: "probe"; name: string }
  | { type: "script"; runtime: "node" | "python" | "bash"; code: string; timeoutSec: number; approval: { by: "none" | "owner" | "person" | "ai"; person?: string; hint?: string } };
export type QuietStats = { days7: { fired: number; quiet: number }; days30: { fired: number; quiet: number } };
export const quietLine = (s: QuietStats) => `触发 / 安静结束：7 天 ${s.days7.fired} / ${s.days7.quiet} · 30 天 ${s.days30.fired} / ${s.days30.quiet}`;
export type Rule = {
  canEdit?: boolean;
  id?: string;
  spaceId?: string;
  conversationId?: string;
  name: string;
  description: string;
  enabled: boolean;
  trigger: { event: "message" | "chat-new" | "schedule" | "meeting" | "doc" | "object" | "omem"; meetingFrom?: "joined" | "group" | "both"; docs?: string[]; pollMinutes?: number; objectKind?: string; objectStatuses?: string[]; objectChanges?: ("status" | "updated" | "new")[]; omemTypes?: string[]; once: "event" | "chat"; cron?: string; waitMinutes: number; unless: Unless[]; fast?: boolean };
  conditions: Condition | null;
  judge: "code" | "ai" | "code+ai";
  judgeWith?: "decision" | "general";
  actions: Action[];
  hits?: number;
  quietStats?: QuietStats;
  lastFiredAt?: string | null;
  conditionText?: string;
  createdBy?: string;
  /**
   * Brought by a plugin, or a 持续跟进 rule (src/loops/situations/settings.ts: its follow-up's settings are a 关注
   * row; `manual` — the owner set its conditions by hand, a new sentence leaves them alone).
   */
  origin?: { plugin: string; name: string; file: string } | { kind: "situation"; contextId: string; name: string; manual?: boolean } | null;
  /** A 持续跟进 rule in the list: its follow-up's space and what it is for. */
  follow?: { spaceId: string; note: string; spec: string; status: string };
};
type FollowOrigin = { kind: "situation"; contextId: string; name: string; manual?: boolean };
/** A 持续跟进 rule: its action is fixed (开一次跟进), its settings sit under that action. */
export const followOf = (r: Pick<Rule, "origin"> | null | undefined): FollowOrigin | null => (r?.origin && "kind" in r.origin && r.origin.kind === "situation" ? r.origin : null);
export const pluginOf = (r: Pick<Rule, "origin">) => (r.origin && "plugin" in r.origin ? r.origin : null);
export type Firing = { id: number; at: string; summary: string; judgedBy: string; reason: string; results: { action: string; ok: boolean; detail: string; runId?: string }[] };
export type Options = { decision?: { ready: boolean; detail: string }; fields: Record<string, string>; eventFields?: Record<"message" | "meeting" | "doc" | "object" | "omem", string[]>; objectKinds?: { kind: string; label: string; statuses: Record<string, string>; final: string[] }[]; omemTypes?: { type: string; label: string }[]; bots?: { id: string; name: string }[]; ops: string[]; specs: { name: string; description: string; agent?: string; category?: string }[]; categories?: { id: string; name: string; description: string; scheduled: boolean; event: boolean }[]; backends?: { id: string; name: string; installed: boolean; transport?: string; model?: string; effort?: string; probe?: any }[]; chats: { chat_id: string; name: string; chat_mode?: string | null }[]; botReady: boolean; groups: { chat_id: string; name: string }[]; conversations: { id: string; title: string; channel: string; space_id: string; external_id: string | null }[]; contexts?: { id: string; name: string; kind: string; chats: number; status: string; itemId: string | null }[] };
export type TestResult = { checked: number; matches: { messageId: string; chat: string; sender: string; text: string; at: string; reason: string; by: string; action?: string }[]; note: string };

// ---- actions ------------------------------------------------------------------------
export const ACTION_LABEL: Record<Action["type"], string> = { agent: "交给 Agent", watch: "持续监听这个群", context: "交给关注", "invite-bot": "拉机器人进群", forward: "转发到", "wait-message": "等某个会话的新消息", capture: "优先采集这个群", notify: "通知我", "create-item": "建一件事项", "start-flow": "开始流程", "meeting-bot": "拉机器人入会", delay: "延时", check: "模型判断", script: "执行脚本", probe: "预查" };
export type AgentAction = Extract<Action, { type: "agent" }>;
export const TRIGGERS: { value: Rule["trigger"]["event"]; label: string }[] = [
  { value: "message", label: "新消息" }, { value: "chat-new", label: "第一次看到的群" }, { value: "schedule", label: "定时" }, { value: "meeting", label: "会议" },
  { value: "doc", label: "文档变化" }, { value: "object", label: "对象状态变化" }, { value: "omem", label: "omem 里发生的事" },
];
