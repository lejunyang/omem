import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { activeUser, findUser } from "../../../core/users.ts";
import { catalogProfile } from "../backends/catalog.ts";
import { actingAs } from "../../identity/run-subjects.ts";
import { credentialMethod } from "../credentials/credential-registry.ts";
import { loginForCommand, usableCredential } from "../credentials/credentials.ts";
import { borrowedAiLogin, credentialOutcome, reportable } from "../credentials/credential-outcome.ts";
import type { Entry } from "../credentials/process.ts";
import { runWith, type Caller } from "../credentials/run-with-login.ts";
import { addRunEvent, getRun, runUser } from "../run/runs.ts";
import { sandboxSupport } from "../sandbox/sandbox.ts";
import { ensureCommandTool } from "./command-install.ts";
import { commandToolContext, installedTool } from "./locations.ts";

const name = z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/);
const request = z.union([z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  loginFile: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/).optional(),
}).strict(), z.object({ nodeModule: name }).strict(), z.object({ runtime: name }).strict()]);
const deny = (message: string) => ({ decision: "deny" as const, message });
export type CommandToolMount = { modules: string; session?: never } | { executable: string; name: string; pathEnv?: string; session?: { source: string; path: string } };

/** Hold the already gated read at its prerequisite. No command output or model report can select an installer. */
export async function withCommandTool(ctx: Caller, entry: Entry, args: string[], read: boolean,
  live: () => boolean | Promise<boolean>, runSignal: AbortSignal, retryOrLoan: boolean) {
  const { app, runId, userId } = ctx;
  const { method, command } = entry;
  if (!command.requiresTool) return;
  try {
    const value = command.requiresTool([...args]);
    if (value === null) return;
    const selection = request.parse(value);
    const provider = "id" in selection ? credentialMethod(method.plugin + ":" + selection.id) : method;
    const loginFile = "id" in selection ? selection.loginFile : undefined;
    const dependency = "nodeModule" in selection ? method.provides.commandModules?.find(m => m.name === selection.nodeModule)
      : "runtime" in selection ? method.provides.commandRuntimes?.find(m => m.name === selection.runtime) : undefined;
    const tool = "id" in selection ? provider?.provides.commandTool : dependency;
    if (!provider || !tool) return deny("查询依赖的安装器未启用。");
    const pathEnv = "pathEnv" in tool && typeof tool.pathEnv === "string" ? tool.pathEnv : undefined;
    // A read may be private to the caller. Preparing its dependencies does not make it lendable.
    const privateRead = (dependency || loginFile && pathEnv) && ctx.operation?.effect === "read" && !ctx.operation.dynamic && ctx.operation.lendable === false;
    if (retryOrLoan || !(read || privateRead) || !sandboxSupport().ok || ctx.peer || ctx.role === "guest" ||
        !(reportable(ctx) || borrowedAiLogin(ctx))) return deny("此工具只供发起人在隔离执行器中运行只读命令。");
    // Even a terminal outside the sandbox must never use a shared temporary directory for a private login.
    if (!ctx.commandSandbox && (app.config.agents.accountIsolation === "require" || app.config.security.egress.mode === "all-sandboxed"))
      return deny("当前隔离设置要求使用原运行的命令执行器。");
    const commandSandbox = ctx.commandSandbox ?? {
      profile: catalogProfile({ id: method.kind, name: method.name, command: command.name }), workspace: { ro: [], rw: [] },
    };
    const signal = AbortSignal.any([method.signal, provider.signal, runSignal]);
    const active = async () => !signal.aborted && !actingAs(runId) && await live() && activeUser(await findUser(app, userId)) &&
      await runUser(app, runId) === userId && (await getRun(app, runId)).status === "running";
    if (!await active()) return deny("原运行已停止。");
    const canAsk = ["ask", "front"].includes((await getRun(app, runId)).kind);
    if (!installedTool(app, provider, dependency)) {
      if (!canAsk) return deny(`需要主人在问答中批准安装 ${tool.name}。`);
      const op = ctx.operation?.op ?? "";
      const suffix = op.endsWith("#help") ? " --help" : op.endsWith("#version") ? " --version" : "";
      const base = op.replace(/#(help|version)$/, "");
      // Disclose only registered command words, including a parent group that supplies its own help.
      const declared = tool.uses?.find(path => path === base || base.startsWith(path + " "));
      const group = suffix && tool.uses?.some(path => path.startsWith(base + " ")) ? base : command.name;
      const label = (declared ?? group) + suffix;
      if (!await ensureCommandTool(app, runId, userId, label, provider, signal, active, { dependency }))
        return deny(`${tool.name} 安装未获批准，未执行命令。`);
    }
    const path = installedTool(app, provider, dependency);
    if (!path || !await active()) return deny("安装要求或运行已变化。");
    const mount: CommandToolMount = "nodeModule" in selection ? { modules: path }
      : { executable: path, name: tool.name, pathEnv };
    const session = loginFile && join(commandToolContext(app, provider, userId)!.directory, "session");
    const ready = async () => {
      if (!session) return true;
      const stat = lstatSync(session, { throwIfNoEntry: false });
      return !!stat?.isFile() && stat.nlink === 1 && realpathSync(session) === session && await usableCredential(app, userId, provider.kind);
    };
    if (session && "executable" in mount) {
      if (!await ready()) {
        if (!canAsk) return deny(`请先在账号页授权${provider.name}。`);
        await addRunEvent(app, runId, "status", { text: `等待发起人授权${provider.name}，授权后继续查询。` });
        await loginForCommand(app, userId, provider.kind, `${command.name} 查询需要你的${provider.name}。`, signal);
        if (!await ready())
          return deny("登录未完成，未执行查询。");
      }
      mount.session = { source: session, path: "/tmp/" + loginFile };
    }
    const eligible = async () => await active() && await ready() && !signal.aborted;
    const ran = await runWith({ ...ctx, commandSandbox, commandTool: mount }, entry, args, userId, eligible, signal, {
      reason: "使用发起人自己的命令依赖", text: `用发起人自己的账号运行 ${command.name}（${tool.name} ${tool.version}）。`, audited: "credentials.command",
    });
    if (!ran || ran === "unavailable" || ran.aborted) return deny("原查询未能在发起人的隔离环境中完成。");
    const result = await credentialOutcome(app, userId, runId, { command: command.name, args, cwd: ctx.commandCwd,
      ...ran.execution, output: ran.output, expectedMethod: method });
    return { execution: ran.execution, notice: result.notice };
  } catch {
    const message = "无法准备查询所需的工具或个人登录，请检查插件、安装来源和账号授权。未换账号重试。";
    await addRunEvent(app, runId, "status", { text: message });
    return deny(message);
  }
}
