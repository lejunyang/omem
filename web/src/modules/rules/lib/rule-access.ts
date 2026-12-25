import { computed } from "vue";
import { useRoute } from "vue-router";
import { capIn, hasCap, moduleOn } from "../../../lib/caps";
import { state } from "../../../store";
import type { Rule } from "./rule-model";

export function ruleAccess() {
  const me = state.me;
  const signedIn = !!me && moduleOn("rules");
  const globalView = signedIn && hasCap("rules.view");
  const globalEdit = globalView && hasCap("rules.edit");
  // Unknown capabilities on a pre-capabilities server fall back to membership in lib/caps.
  const inSpace = (cap: string) => signedIn && !!me?.spaceCaps && !!state.space && capIn(cap, state.space);
  // Shared rules live in shared spaces only (loops/rules/access.ts sharedRuleGrant), not personal or worktree ones.
  const kind = state.spaces.find((s) => s.id === state.space)?.kind;
  const shared = kind !== "personal" && kind !== "worktree";
  const spaceEdit = shared && inSpace("rules.space.edit");
  return {
    globalView, globalEdit, spaceEdit,
    shared: globalView || (shared && inSpace("rules.space.view")) || spaceEdit,
    // 权限收回以后，已有的还看得到、删得掉。The owner's rules are the shared ones.
    personal: signedIn && me?.role !== "owner" && (!!me?.caps?.includes("rules.own") || !!me?.ownRules),
    wakes: signedIn,
  };
}

export type Scope = "shared" | "personal" | "wakes";
export function useRuleScope() {
  const route = useRoute();
  const access = computed(ruleAccess);
  const choices = computed(() => [
    { value: "shared" as const, label: "共享规则" },
    { value: "personal" as const, label: "我的规则" },
    { value: "wakes" as const, label: "临时唤醒" },
  ].filter(o => access.value[o.value]));
  const scope = computed<Scope>(() => {
    if (route.query.wake || route.query.scope === "wakes") return "wakes";
    if (route.query.scope === "personal") return access.value.personal ? "personal" : "wakes";
    if (!access.value.shared && (route.query.scope === "shared" || route.query.id || route.query.new)) return "wakes";
    return choices.value[0]?.value ?? "wakes";
  });
  return { access, choices, scope };
}

export type Summary = Pick<Rule, "name" | "description" | "enabled" | "quietStats" | "origin"> & {
  id: string; spaceId?: string | null; canEdit?: boolean; event?: string; actions?: { type: string }[];
};
export type SharedRule = Summary | (Rule & { id: string });
export const fullRule = (row: SharedRule): row is Rule & { id: string } =>
  "trigger" in row && !!row.trigger && !!row.actions?.length && row.canEdit !== false;
export const eventOf = (row: SharedRule) => "trigger" in row ? row.trigger.event : row.event;
export const spaceName = (id?: string | null) => id ? state.spaces.find(s => s.id === id)?.name ?? id : "全局";
/** A wake on a script's output (GET /api/wakes): how often, what it waits for, and the last checks, newest first. */
export type ScriptWake = {
  name: string; args: Record<string, string | number | boolean>; every: string; condition: string; checks: number; fails: number; waiting: boolean;
  /** Only one that goes on after waking has `keep`. */
  enough?: string; keep?: string; wakes?: number; badSince?: string;
  /** Where the output says what time its data is from; how many checks did not count, and after how many a break came. */
  dataAt?: string; thin: number; repeats: number; lates: number; gaps: number;
  recent: { at: string; ok: boolean; met?: boolean; thin?: boolean; old?: "repeat" | "late"; text: string }[];
};
export const WAKE_KIND = { timed: "定时", event: "消息", script: "脚本" } as const;
export type Wake = { id: string; kind: keyof typeof WAKE_KIND; script?: ScriptWake; note: string; at: string | null; expiresAt: string | null; setBy: { agent: string; runId: string | null }; target: { conversationId?: string; spec?: string }; detail: string };
