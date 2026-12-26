import { dbAfter } from "../../../core/db.ts";
import { isAbsolute, win32 } from "node:path";
import { commandGate } from "../../../kernel/agent/commands/command-gate.ts";
import { evaluationExecution } from "../../../kernel/agent/credentials/credential-execution.ts";
import { credentialArgs } from "../../../kernel/agent/credentials/credential-args.ts";
import { credentialCommand } from "../../../kernel/agent/credentials/credential-outcome.ts";
import { credentialReadOnly, describeCall, noteOperationFactHit } from "../../../kernel/agent/commands/operation-facts.ts";
import { addRunEvent } from "../../../kernel/agent/run/runs.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { OWNER } from "../../../core/users.ts";
import { now } from "../../../core/util.ts";
import type { TapeLiveCall } from "./tape.ts";

export const replayIgnoreOptions = (name: string, args: string[]) => credentialCommand(name, args)?.command.replay?.ignoreOptions ?? [];

type Result = { execution: NonNullable<Awaited<ReturnType<typeof evaluationExecution>>>; at: string };
const MAX_CALLS = 200, MAX_BYTES = 32 * 1024 * 1024, MAX_PENDING = 8;

/** Kept for the whole evaluation. Exact argv, including display options: unlike tape matching, never mix two real queries. */
export class LiveCommandCache {
  private readonly entries = new Map<string, Promise<Result | null>>();
  private bytes = 0;
  private pending = 0;
  readonly signal: AbortSignal;

  constructor(signal: AbortSignal) { this.signal = signal; }

  get(key: string, execute: () => Promise<Result | null>) {
    const prior = this.entries.get(key);
    if (prior) return prior;
    if (this.signal.aborted || this.entries.size >= MAX_CALLS || this.bytes >= MAX_BYTES || this.pending >= MAX_PENDING) return null;
    this.pending++;
    const result = Promise.resolve().then(() => dbAfter(() => execute())).then(value => {
      if (value) this.bytes += Buffer.byteLength(JSON.stringify(value));
      return value;
    }).catch(() => null).finally(() => this.pending--);
    this.entries.set(key, result);
    return result;
  }
}

// Live reads run in a throwaway working directory, not in an agent-supplied directory. Reject argv
// values naming an absolute or escaping path: a plugin's read can still write to a local output file.
function localArgs(args: string[]) {
  return args.every(arg => {
    const eq = arg.startsWith("-") ? arg.indexOf("=") : -1;
    const value = eq >= 0 ? arg.slice(eq + 1) : arg;
    return !isAbsolute(value) && !win32.isAbsolute(value) && !/^(?:[A-Za-z]:|~(?:[\\/]|$))/.test(value) && !value.split(/[\\/]/).includes("..");
  });
}

export async function liveCommand(ctx: ToolContext, call: { command: string; args: string[]; cwd: string }, active: () => boolean | Promise<boolean>, onQuery: () => void) {
  const { app, view, runId } = ctx;
  const replay = view?.commandReplay;
  if (!replay || !view.tape || !view.asOf || !runId || ctx.userId !== OWNER || ctx.actor !== "agent" || !localArgs(call.args)) return null;
  if (!await active() || replay.live.signal.aborted) return null;
  const entry = credentialCommand(call.command, call.args);
  if (!entry?.command.replay?.live?.length) return null;
  const { command, method } = entry;
  const matches = credentialArgs(call.args, command).matches;
  const age = Date.now() - Date.parse(view.asOf);
  if (!(age >= 0) || !command.readOnly?.some(matches) || !entry.command.replay.live.some(rule => age <= rule.days * 86400_000 && matches(rule.match))) return null;

  const judgeCall = { command: call.command, argv: call.args, cwd: call.cwd, member: OWNER, runId };
  const operation = await describeCall(app, entry, judgeCall);
  if (operation?.lendable === false || !(await credentialReadOnly(app, entry, judgeCall, operation, false)).read) return null;

  // Every arm is checked even when another arm already ran the query. Never consume a grant or open a card.
  onQuery();
  const rules = app.config.security.operationRules, legacy = app.config.security.commandRules;
  const eligible = () => !method.signal.aborted && rules === app.config.security.operationRules && legacy === app.config.security.commandRules;
  if ((await commandGate(app, ctx, { ...call, command: command.name }, undefined, true)).decision !== "allow" || !eligible() || !await active()) return null;
  const key = JSON.stringify([method.kind, command.name, call.args]);
  const result = await replay.live.get(key, async () => {
    const at = now();
    const execution = await evaluationExecution({ ...ctx, runId }, entry, call.args, eligible, replay.live.signal);
    return execution && { at, execution };
  });
  if (!result || !eligible() || !await active()) return null;
  await noteOperationFactHit(app, runId, operation);
  const used: TapeLiveCall = { name: command.name, args: call.args, at: result.at, code: result.execution.code };
  view.tape.live.push(used);
  await addRunEvent(app, runId, "status", { text: `实时查询：${command.name}（可能包含提问之后的数据）`, liveCommand: { name: used.name, at: used.at, code: used.code } });
  return result.execution;
}
