import { z } from "zod";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import type { Rule } from "../types.ts";

export const RULES_MODULE = "rules";
export const ruleSettings = z.object({ aiPerHour: z.number().int().nonnegative().default(60) });
export const rulesEnabled = () => moduleEnabled(RULES_MODULE);

/** The core wake tool's own temporary, code-only message rule, not a temporary business policy. */
export function ruleCanRun(rule: Pick<Rule, "temporary" | "trigger" | "actions" | "judge" | "origin" | "createdBy">) {
  if (rule.origin && "kind" in rule.origin && !moduleEnabled("situations")) return false;
  return rulesEnabled() || !!(rule.createdBy === "agent" && rule.temporary?.setBy && !rule.origin && rule.judge === "code"
    && rule.trigger.event === "message" && !rule.trigger.fast && !rule.trigger.waitMinutes && !rule.trigger.unless.length
    && rule.actions.length === 1 && rule.actions[0]?.type === "wake");
}
