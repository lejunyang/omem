import { truncate } from "../../core/util.ts";
import type { InjectionInput } from "../../kernel/modules/context-types.ts";
import { registerContextInjection, registerContextPredicate } from "../../kernel/modules/context-registry.ts";

export const CASES_FOCUS_BUDGET = 200;
/** 已由 turn-focus 检查可见性并取好的关注字段、经验路径和材料 id。 */
export type CasesFocusPayload = {
  name: string;
  note: string;
  valid: string;
  path: string;
  sourceId: string | null;
};
export type CasesFocusTurnInput = InjectionInput<"turn"> & { context: CasesFocusPayload | null };

export function renderCasesFocus(input: Pick<CasesFocusTurnInput, "context">): string {
  if (!input.context) return "";
  const { name, note, valid, path, sourceId } = input.context;
  const compact = (text: string, n: number) => truncate(text.replace(/\s+/g, " ").trim(), n);
  return truncate([
    `关注《${compact(name, 40)}》 ${compact(note || valid || "", 60)}`.trim(),
    ...(sourceId ? [`经验文件 ${path}，要细节用 read_file 读，或 read_source(src:${sourceId})。`] : []),
  ].join("\n"), CASES_FOCUS_BUDGET);
}

export function registerCasesFocusInjection(): void {
  registerContextPredicate<"turn", CasesFocusTurnInput>("intake", "cases.focus", "turn", "CasesFocusTurnInput", input => input.context !== null);
  registerContextInjection<"turn", CasesFocusTurnInput>("intake", "cases.focus", "turn", "CasesFocusTurnInput", {
    mode: "sync", render: renderCasesFocus, refs: ({ context }) => context?.sourceId ? [`src:${context.sourceId}`] : undefined,
  });
}
