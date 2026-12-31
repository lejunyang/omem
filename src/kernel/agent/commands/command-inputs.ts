import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join, posix, resolve } from "node:path";
import type { CredentialCommand } from "../../../../packages/plugin-sdk/credential.ts";
import type { ToolContext } from "../../tools/context.ts";
import { canonical, under } from "../sandbox/own-sandbox.ts";
import { runDirectoryMountPlan } from "../sandbox/mount-plan.ts";
import { pathAccess, sandboxView } from "../sandbox/sandbox-access.ts";

/**
 * The files a command line names as its input (`--file query.sql`), read where the run sees them, so the plugin
 * judges what the command will send and not only that it reads a file. A path the run cannot see, a link out of its
 * own /tmp, a folder, a binary or an oversized file is left out: the plugin then has to treat the call as not read.
 * The command reads the file again itself: a process of the same run that swaps it in between is not caught.
 */
export type CommandInput = { path: string; text: string };
type Scope = NonNullable<ToolContext["commandSandbox"]>;
const MAX_FILES = 4, MAX_BYTES = 4 * 1024 * 1024;

/** The host's path of `file` as the run sees it; null when the run sees something else there, or nothing. */
export function inputPath(scope: Scope | undefined, cwd: string, file: string): string | null {
  if (!file || file === "-" || file.startsWith("~") || file.includes("\0")) return null;
  if (!scope) return isAbsolute(file) || cwd ? resolve(cwd, file) : null;
  if (!posix.isAbsolute(cwd) && !posix.isAbsolute(file)) return null;
  const path = posix.resolve(cwd || "/", file), tmp = scope.own?.plan.privateTmp ?? scope.workspace.privateTmp;
  // The run's /tmp is a folder of its own on the host, except for its workspace folders mounted there. A link in it
  // points somewhere else inside the sandbox than here.
  // The executor adds these mounts separately, including the member's scratch directory.
  // Only trust the final workspace, never a path supplied by the command or a previous turn.
  const dirs = runDirectoryMountPlan(scope.workspace.runDirs ?? {}).rw;
  const runFile = dirs.some(dir => under(path, dir));
  if (runFile && canonical(path) !== path) return null;
  const mounted = runFile || [scope.own?.plan, scope.workspace].flatMap(plan => plan ? [...plan.ro, ...plan.rw] : [])
    .some(dir => dir !== "/" && dir !== "/tmp" && under(path, dir));
  const inTmp = mounted ? null : under(path, "/tmp") ? posix.relative("/tmp", path) : tmp && under(path, tmp) ? posix.relative(tmp, path) : null;
  if (inTmp !== null) {
    if (!tmp) return null;
    const host = join(canonical(tmp), inTmp);
    return canonical(host) === host ? host : null;
  }
  const view = sandboxView(scope);
  if (!view) return null;
  if (runFile) view.rw = [...view.rw, ...dirs];
  const { access } = pathAccess(view, path);
  return access === "rw" || access === "ro" ? canonical(path) : null;
}

/** `unread`: the command line names a file whose text is not among `inputs`. */
export function commandInputs(ctx: Pick<ToolContext, "commandSandbox">, command: CredentialCommand, argv: readonly string[], cwd: string): { inputs: CommandInput[]; unread: boolean } {
  let named: readonly string[];
  try { named = [...new Set(command.inputs?.([...argv]) ?? [])]; } catch { return { inputs: [], unread: true }; }
  if (named.length > MAX_FILES) return { inputs: [], unread: true };
  let remaining = MAX_BYTES;
  const inputs = named.flatMap(path => {
    try {
      const host = typeof path === "string" ? inputPath(ctx.commandSandbox, cwd, path) : null;
      if (!host) return [];
      const file = statSync(host);
      if (!file.isFile() || file.size > remaining) return [];
      const bytes = readFileSync(host);
      if (bytes.length > remaining) return [];
      remaining -= bytes.length;
      return [{ path, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) }];
    } catch { return []; }
  });
  return { inputs, unread: inputs.length < named.length };
}
