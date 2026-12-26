import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { git } from "../../../core/git.ts";
import type { App } from "../../../core/app.ts";
import { credentialCommand } from "../credentials/credential-outcome.ts";
import { gateOperation } from "../commands/command-gate.ts";
import { sawCommandGate } from "../commands/command-gate-watch.ts";
import { auditOperation, decide, digest, operationWho, type Operation } from "../commands/operation-policy.ts";
import { under } from "../sandbox/own-sandbox.ts";
import { modelOnlyContext, toolContextForToken } from "../../tools/tokens.ts";

type ToolCall = RequestPermissionRequest["toolCall"];
const fileKinds = { read: "read", edit: "write", delete: "delete", move: "rename" } as const;
const stringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every(arg => typeof arg === "string");

function operations(call: ToolCall, cwd: string): Operation[] {
  const input = (call.rawInput && typeof call.rawInput === "object" ? call.rawInput : {}) as Record<string, unknown>;
  if (call.kind === "execute") {
    // Adapters may supply the whole command as an array, or separate the executable and arguments.
    // Free-form shell strings and display titles have no reliable argv.
    const command = input.command ?? (input.executable === undefined ? input.argv : undefined);
    const vector = stringArray(command) ? command : undefined;
    const executable = vector?.[0] ?? input.executable ?? input.command;
    if (typeof executable !== "string" || !executable) return [];
    if (!vector && !input.executable && /\s/.test(executable)) return [];
    const argv = vector ? vector.slice(1) : input.argv ?? input.args;
    return [{ kind: "command", executable, argv: stringArray(argv) ? argv : undefined,
      cwd: typeof input.cwd === "string" ? resolve(cwd, input.cwd) : cwd }];
  }
  const kind = call.kind;
  if (kind !== "read" && kind !== "edit" && kind !== "delete" && kind !== "move") return [];
  const paths: unknown[] = [input.path, input.file_path, input.filePath, ...(call.locations ?? []).map(l => l.path)];
  for (const part of call.content ?? []) if (part.type === "diff") paths.push(part.path);
  if (kind === "move") paths.push(input.source, input.destination, input.from, input.to, input.old_path, input.new_path);
  const targets = paths.filter((p): p is string => typeof p === "string" && !!p).map(p => resolve(cwd, p));
  return [...new Set(targets)].map(path => ({ kind: "file", operation: fileKinds[kind], path }));
}

/**
 * Whether Git ignores this path in the repository it lies in (dependencies, caches, build output): a run
 * that may not change the workspace may still write such files, as running its tests does. A tracked file
 * is never one, even under an ignored pattern. A path below a linked folder (a worktree's node_modules
 * linked to the main checkout's) counts by the first ignored folder on its way.
 */
export function ignoredByGit(path: string): boolean {
  // The repository the path lies in, from the closest folder that exists: past a linked folder (which
  // leads into another tree), and with the path spelled through real folders as Git spells its root.
  let root = "", parts: string[] = [];
  for (let dir = dirname(path), n = 0; !root && n < 64; n++) {
    if (existsSync(dir)) {
      const top = git(dir, ["rev-parse", "--show-toplevel"]);
      if (top.ok) {
        const at = resolve(top.stdout.trim());
        const rest = relative(at, join(realpathSync(dir), relative(dir, path)));
        if (rest && !isAbsolute(rest) && rest.split(sep)[0] !== "..") { root = at; parts = rest.split(sep).filter(Boolean); }
      }
    }
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  if (!root || parts[0] === ".git") return false;
  for (let i = 1; i <= parts.length; i++) {
    const prefix = parts.slice(0, i).join("/");
    if (git(root, ["check-ignore", "-q", "--", prefix]).ok) return true;
    // Git stops at a link; what lies past it is not this repository's to judge. A linked folder is
    // still a folder to a `name/` pattern.
    if (i < parts.length) {
      let link = false;
      try { link = lstatSync(resolve(root, prefix)).isSymbolicLink(); } catch { return false; }
      if (link) return git(root, ["check-ignore", "-q", "--", `${prefix}/`]).ok;
    }
  }
  return false;
}

/**
 * A permission request's tool call with what the agent already reported for it. In ACP the request carries a
 * tool call update, where a field left out is unchanged: Codex-based adapters ask for a file change by its
 * id and title only ("Editing files"), the paths having come with the earlier tool_call. Without them a change
 * to the run's own /tmp could not be told from one to the workspace.
 */
export function withKnownCall(call: ToolCall, known?: Partial<ToolCall>): ToolCall {
  if (!known) return call;
  const given = <T>(value: T | null | undefined) => value != null && !(Array.isArray(value) && !value.length) ? value : undefined;
  return {
    ...call,
    kind: call.kind ?? known.kind,
    title: call.title ?? known.title,
    locations: given(call.locations) ?? known.locations,
    content: given(call.content) ?? known.content,
    rawInput: given(call.rawInput) ?? known.rawInput,
  };
}

export async function acpPermission(request: RequestPermissionRequest, opts: {
  app?: App; token?: string; runId?: string | null; accountUserId?: string; backend: string; cwd: string; writable: boolean; guardedDir?: string;
  /** Folders of the run's own (its private /tmp, its scratch folder) as the agent sees them. */
  scratch?: string[];
}) {
  const { toolCall: call, options } = request;
  const kind = call.kind ?? "other";
  const changes = ["edit", "delete", "move"].includes(kind);
  let message: string | undefined;
  const ops = operations(call, opts.cwd);
  // A run that may not change the workspace still keeps files of its own: a change whose every
  // path lies in the run's folders goes ahead, as the same write by a command already does; so does
  // one to files Git ignores (dependencies, caches, build output), which no review reads as the change.
  const own = changes && ops.length > 0 && ops.every(op => op.kind === "file" && (!!opts.scratch?.some(root => under(op.path, root)) || (!opts.writable && ignoredByGit(op.path))));
  let allowed = opts.writable || !changes || own;
  const targets = changes && !allowed ? ops.flatMap(op => op.kind === "file" ? [op.path] : []) : [];
  if (opts.app && ops.length) {
    const ctx = opts.token ? await toolContextForToken(opts.app, opts.token)
      : await modelOnlyContext(opts.app, opts.backend, opts.runId ?? null, opts.accountUserId);
    if (!ctx) allowed = false;
    else {
      const who = await operationWho(ctx);
      for (const raw of ops) {
        const op = raw.kind === "command" ? { ...raw, executable: basename(raw.executable) } : raw;
        const wrapper = opts.guardedDir && op.kind === "command" ? resolve(opts.guardedDir, op.executable) : undefined;
        if (ctx.view?.tape && wrapper && raw.kind === "command" && existsSync(wrapper)) {
          // The evaluation gate alone decides replay/live; an ACP request must neither open a card nor authorize a direct executable.
          if (raw.executable === basename(raw.executable) || resolve(raw.cwd!, raw.executable) === wrapper) continue;
          allowed = false;
          message = "评测重答的受管命令只能通过 omem 的命令垫片调用。";
          sawCommandGate(opts.app, ctx.runId, raw.executable);
          break;
        }
        const { rule, action } = decide(opts.app, op, who);
        const guestCommand = who.guestSpec && op.kind === "command";
        if (action === "log" && !guestCommand) await auditOperation(opts.app, op, who, rule, action, allowed ? "允许" : "拒绝");
        const judged = !rule && op.kind === "command" && op.argv && credentialCommand(op.executable, op.argv)?.command.judge;
        if (guestCommand || action === "deny" || ((judged || action === "approve") && allowed)) {
          const throughWrapper = wrapper && raw.kind === "command" && existsSync(wrapper)
            && (raw.executable === basename(raw.executable) || resolve(raw.cwd!, raw.executable) === wrapper)
            && options.some(option => option.kind === "allow_once");
          const gate = await gateOperation(opts.app, ctx, op, {
            stage: throughWrapper ? "before-wrapper" : undefined,
          }, !ctx.runId && opts.token ? digest(opts.token) : undefined);
          if (gate.decision !== "allow") {
            allowed = false;
            message = gate.message;
            if (op.kind === "command") sawCommandGate(opts.app, ctx.runId, op.executable);
            break;
          }
          if (guestCommand) message = "允许通过命令垫片执行 " + op.executable;
        }
      }
    }
  }
  // A backend-wide grant would skip subsequent policy checks. omem MCP checks each call itself.
  const session = !ops.length && allowed && call.title === "MCP tool call approval" && options.find(o => o.optionId === "allow_session");
  const option = session || options.find(o => o.kind === (allowed ? "allow_once" : "reject_once"))
    || (!ops.length ? options.find(o => o.kind.startsWith(allowed ? "allow" : "reject")) : undefined);
  const where = targets.length ? `（${targets.slice(0, 3).join("、")}${targets.length > 3 ? ` 等 ${targets.length} 个` : ""}）` : "";
  return { optionId: option?.optionId, message: message ?? `${allowed && option ? "允许" : "拒绝"}操作：${call.title ?? kind}${where}` };
}
