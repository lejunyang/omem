import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join, normalize } from "node:path";
import { withAgentPath } from "../../../core/tools.ts";
import { HttpError } from "../../../core/util.ts";
import { credentialCommand } from "../credentials/credential-outcome.ts";
import type { ToolContext } from "../../tools/context.ts";
import { credentialMethods, type CredentialCommand } from "../credentials/credential-registry.ts";
import { accountOf } from "../sandbox/sandbox.ts";
import type { CommandSandbox } from "./command-executor.ts";
import { inspectHostProgram } from "./program-path.ts";
import { decide, operationWho } from "./operation-policy.ts";

type Lookup = (name: string) => string | null | undefined;
export type VisibleCommand = (command: CredentialCommand) => boolean;

/** Only use static rules for discovery. A hint never runs a plugin hook, asks for approval or grants access. */
export async function visibleCommands(ctx: ToolContext): Promise<VisibleCommand> {
  if (ctx.commandHomeUser === null || ctx.role === "guest" || ctx.boardAccess || ctx.shadow || ctx.view) return () => false;
  const who = await operationWho(ctx);
  return ({ name, subcommand }) => {
    const argv = [...subcommand ?? [], "--help"];
    if (decide(ctx.app, { kind: "command", executable: name, argv }, who).action === "deny") return false;
    return !ctx.tools?.has("run_protected_command") ||
      decide(ctx.app, { kind: "tool", name: "run_protected_command", args: { command: name, args: argv } }, who).action !== "deny";
  };
}

/** Check the launch PATH without omem's own wrappers. A wrapper only proves a name is protected. */
export function programLookup(env?: NodeJS.ProcessEnv) {
  return lookupOnPath(withAgentPath({ ...process.env, ...env }));
}

function lookupOnPath(launch: NodeJS.ProcessEnv) {
  const key = Object.keys(launch).find(k => k.toUpperCase() === "PATH") ?? "PATH";
  const dirs = (launch[key] ?? "").split(delimiter).filter(d => isAbsolute(d) && !/[\\/]bin[\\/]guarded[\\/]?$/.test(normalize(d)));
  const extensions = process.platform === "win32" ? ["", ...(launch.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";")] : [""];
  return (name: string) => {
    for (const dir of dirs) for (const ext of extensions) {
      const file = join(dir, name + ext);
      try { if (statSync(file).isFile()) { accessSync(file, constants.X_OK); return file; } } catch { /* next directory */ }
    }
    return null;
  };
}

/** A protected program in a sandbox runs on the executor's PATH, regardless of the model's shell. */
export function commandLookup(scope?: CommandSandbox, env?: NodeJS.ProcessEnv): Lookup {
  if (!scope) return lookupOnPath({ ...process.env, ...env });
  const home = accountOf(scope.profile)?.home;
  const dirs = scope.workspace.runDirs;
  const writable = scope.own?.plan.rw ?? [...scope.workspace.rw, ...[home, dirs?.runDir, dirs?.artifactDir].filter((d): d is string => !!d)];
  return name => inspectHostProgram(name, writable);
}

/**
 * A plugin may declare both a standalone program and the subcommand that ships with a suite.
 * Shared credentials are a discovery clue only. Never translate argv or transfer an approval.
 */
export function relatedEntry(name: string, find: Lookup, visible: VisibleCommand) {
  const methods = credentialMethods().filter(m => m.provides.commands.some(c => c.name === name));
  if (methods.length !== 1) return;
  const method = methods[0]!;
  const standalone = method.provides.commands.filter(c => !c.subcommand && !c.hosts);
  if (standalone.length !== 1 || standalone[0]?.name !== name || !visible(standalone[0])) return;
  const choices = new Set<string>();
  for (const c of method.provides.commands) {
    if (c.name === name || c.hosts || !c.subcommand?.length || !c.subcommand.every(s => /^[a-z0-9][\w.-]{0,49}$/i.test(s))) continue;
    if (visible(c) && credentialCommand(c.name, c.subcommand)?.method === method && find(c.name))
      choices.add([c.name, ...c.subcommand].join(" "));
  }
  if (choices.size !== 1 || find(name) !== null) return;
  return [...choices][0];
}

export const entryHint = (name: string, entry: string) =>
  `PATH 里没有独立的 ${name}。同一凭据还登记了 ${entry}，先用 ${entry} --help 核对是否支持所需操作和参数。不要自行安装、切换登录或照搬原命令。`;

/** Only a confirmed missing program with an unambiguous sibling gets an actionable launch error. */
export class MissingCommandEntry extends HttpError {
  constructor(name: string, entry: string) { super(409, entryHint(name, entry)); }
}

export function commandEntryNotes(env?: NodeJS.ProcessEnv, scope?: CommandSandbox, visible: VisibleCommand = () => true) {
  const find = commandLookup(scope, env);
  const notes = new Map<string, string>();
  for (const { provides } of credentialMethods()) {
    if (!provides.commands.some(c => c.subcommand?.length)) continue;
    const name = provides.commands.find(c => !c.subcommand && !c.hosts)?.name;
    if (!name) continue;
    const entry = relatedEntry(name, find, visible);
    if (entry) notes.set(name, entry);
  }
  return notes;
}

export const entryNotes = (entries: Map<string, string>) =>
  [...entries].map(([name, entry]) => "- " + entryHint(name, entry) + "\n").join("");
