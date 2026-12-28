import type { App } from "../../../../core/app.ts";
import type { Entry } from "../../../agent/credentials/process.ts";
import { callResource } from "../../../agent/credentials/credential-outcome.ts";
import { loanInputs, type DescribedOperation } from "../../../agent/commands/operation-facts.ts";
import { operationWho } from "../../../agent/commands/operation-policy.ts";
import type { ToolContext } from "../../../tools/context.ts";
import { checkLoan, type LoanAction } from "./policy.ts";
export { loanMessage } from "./policy.ts";

export function managedLoan(app: App, { method }: Entry) {
  return !!(method.loanCapabilities?.length || app.config.plugins.loans?.[method.plugin]);
}

/** Called only when borrowing. The guest profile and the assistant answering a guest both use a host account. */
export async function commandLoan(ctx: ToolContext, entry: Entry, args: string[], operation?: DescribedOperation | null,
  log = false): Promise<LoanAction> {
  if (!managedLoan(ctx.app, entry) && !operation?.requires) return "allow";
  const { method, command } = entry;
  const who = await operationWho(ctx);
  const guest = ctx.role === "guest" || ctx.commandHomeUser === null;
  const caps = method.loanCapabilities;
  const resource = callResource(command, args, operation);
  const capability = caps?.find(c => c.id === operation?.op)?.id ?? "";
  const requires = operation?.requires ?? [{ capability, ...(resource && { resources: [resource] }) }];
  return checkLoan(ctx.app, method.plugin, caps,
    { user: who.member, guest: guest ? who.guestSpec || "*" : undefined, space: ctx.spaceId },
    { target: "command:" + command.name, texts: [...args, ...loanInputs(operation)], requires,
      incomplete: !!(operation?.unread || operation?.unavailable || command.inputs && !operation || caps?.length && !operation?.requires && !capability) },
    log ? { requester: who.member, runId: ctx.runId } : undefined);
}
