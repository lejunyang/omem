import type { InjectionInput } from "../../kernel/modules/context-types.ts";
import { registerContextInjection, registerContextPredicate } from "../../kernel/modules/context-registry.ts";

/** brief 已由原入口按 briefChars 和本次 withTools 格式化；cold 不使用续轮的 stamp 条件。 */
export type WorkSummaryColdInput = InjectionInput<"cold"> & {
  ownerTurn: boolean;
  hasItem: boolean;
  inject: boolean;
  brief: string;
};

/** turn 的 brief 独立沿用原入口预算与工具提示，stamp 的维护仍在 sessions。 */
export type WorkSummaryTurnInput = InjectionInput<"turn"> & {
  ownerTurn: boolean;
  hasItem: boolean;
  inject: boolean;
  brief: string;
  currentBrief: string;
  canResume: boolean;
  stamp: string | null;
  workStateSeen: string | null | undefined;
};

export function registerWorkSummaryInjections(): void {
  registerContextPredicate<"cold", WorkSummaryColdInput>("work", "work.summary", "cold", "WorkSummaryColdInput",
    input => input.ownerTurn && !input.hasItem && input.inject && !!input.brief);
  registerContextInjection<"cold", WorkSummaryColdInput>("work", "work.summary", "cold", "WorkSummaryColdInput", {
    mode: "sync", render: input => `## 本人近况\n\n${input.brief}`,
  });
  registerContextPredicate<"turn", WorkSummaryTurnInput>("work", "work.summary", "turn", "WorkSummaryTurnInput",
    input => input.ownerTurn && !input.hasItem && input.inject && !!input.brief && input.canResume && input.workStateSeen !== input.stamp);
  registerContextInjection<"turn", WorkSummaryTurnInput>("work", "work.summary", "turn", "WorkSummaryTurnInput", {
    mode: "sync", render: input => `# 本人近况（会话开始后重新整理过）\n\n${input.currentBrief}`,
  });
}
