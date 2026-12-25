import type { TurnLead } from "../../../kernel/agent/session/leads.ts";
import { registerContextInjection, registerContextPredicate } from "../../../kernel/modules/context-registry.ts";
import type { InjectionInput } from "../../../kernel/modules/context-types.ts";
import { openingBlock } from "./opening.ts";

/** Chosen already, those the session was given before left out (kernel/agent/session/leads.ts). `withTools`: it can open them. */
type Leads = { leads: readonly TurnLead[]; withTools: boolean };
export type OpeningTaskInput = InjectionInput<"task"> & Leads;
export type OpeningTurnInput = InjectionInput<"turn"> & Leads;

const available = ({ leads, withTools }: Leads) => withTools && leads.length > 0;

/** Called by the implementation loader, after declarations have been registered. */
export function bindOpeningInjection(): void {
  registerContextInjection<"task", OpeningTaskInput>("search", "search.opening", "task", "OpeningTaskInput", {
    mode: "sync",
    render: ({ leads }) => openingBlock("task", leads),
    refs: ({ leads }) => leads.map((l) => l.ref),
  });
  registerContextInjection<"turn", OpeningTurnInput>("search", "search.opening", "turn", "OpeningTurnInput", {
    mode: "sync",
    render: ({ leads }) => openingBlock("turn", leads),
    refs: ({ leads }) => leads.map((l) => l.ref),
  });
  registerContextPredicate<"task", OpeningTaskInput>("search", "search.openingAvailable", "task", "OpeningTaskInput", available);
  registerContextPredicate<"turn", OpeningTurnInput>("search", "search.openingAvailable", "turn", "OpeningTurnInput", available);
}
