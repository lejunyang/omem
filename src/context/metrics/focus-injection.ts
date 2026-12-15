import { truncate } from "../../core/util.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import type { InjectionInput } from "../../kernel/modules/context-types.ts";
import { registerContextInjection, registerContextPredicate } from "../../kernel/modules/context-registry.ts";

export const METRICS_FOCUS_BUDGET = 235;
/** 已在原取数点按 ids/spaces 查出、按七点基线判定且最多三个的指标描述。 */
export type MetricsFocusTurnInput = InjectionInput<"turn"> & { flagged: readonly string[] };

export function renderMetricsFocus(input: Pick<MetricsFocusTurnInput, "flagged">): string {
  return truncate(input.flagged.map(s => `越过门槛 · ${truncate(s.replace(/\s+/g, " ").trim(), 70)}`).join("\n"), METRICS_FOCUS_BUDGET);
}

export function registerMetricsFocusInjection(): void {
  registerContextPredicate<"turn", MetricsFocusTurnInput>("metrics", "metrics.focus", "turn", "MetricsFocusTurnInput", input => moduleEnabled("metrics") && input.flagged.length > 0);
  registerContextInjection<"turn", MetricsFocusTurnInput>("metrics", "metrics.focus", "turn", "MetricsFocusTurnInput", {
    mode: "sync", render: renderMetricsFocus,
  });
}
