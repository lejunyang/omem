import type { TurnLead } from "../../../kernel/agent/session/leads.ts";
import { registerContextInjection, registerContextPredicate } from "../../../kernel/modules/context-registry.ts";
import type { InjectionInput } from "../../../kernel/modules/context-types.ts";
import "./opening.ts";

/** Chosen already, those the session was given before left out (kernel/agent/session/leads.ts). `withTools`: it can open them. */
type Leads = { leads: readonly TurnLead[]; withTools: boolean };
export type OpeningTaskInput = InjectionInput<"task"> & Leads;
export type OpeningTurnInput = InjectionInput<"turn"> & Leads;

const section = (by: string, leads: readonly TurnLead[]) => `## 可能用得上的材料和页面

${by}自动找到的，每条只有一行，还没读过：对得上的先直接打开（材料用 read_source，页面用 read_page），不用再搜一遍；对不上的忽略，也不用提起。这里没有不等于没有，照常用 search 找。

${leads.map((l) => `- ${l.text}`).join("\n")}`;
const available = ({ leads, withTools }: Leads) => withTools && leads.length > 0;

/** Called by the implementation loader, after declarations have been registered. */
export function bindOpeningInjection(): void {
  registerContextInjection<"task", OpeningTaskInput>("search", "search.opening", "task", "OpeningTaskInput", {
    mode: "sync",
    render: ({ leads }) => section("按这次任务的内容", leads),
    renderedItems: ({ leads }) => leads.length,
  });
  registerContextInjection<"turn", OpeningTurnInput>("search", "search.opening", "turn", "OpeningTurnInput", {
    mode: "sync",
    render: ({ leads }) => section("按这条消息和它的前文", leads),
    renderedItems: ({ leads }) => leads.length,
  });
  registerContextPredicate<"task", OpeningTaskInput>("search", "search.openingAvailable", "task", "OpeningTaskInput", available);
  registerContextPredicate<"turn", OpeningTurnInput>("search", "search.openingAvailable", "turn", "OpeningTurnInput", available);
}
