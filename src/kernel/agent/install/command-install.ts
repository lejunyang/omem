import type { CredentialContext, CredentialStep } from "../../../../packages/plugin-sdk/credential.ts";
import type { App } from "../../../core/app.ts";
import { activeUser, findUser } from "../../../core/users.ts";
import { HttpError, now, untilAbort } from "../../../core/util.ts";
import { cancelAsk, registerAskHandler } from "../../asks/asks.ts";
import { audit } from "../../identity/permissions.ts";
import { hostAccount, requireHostAccount } from "../../identity/space-jobs.ts";
import { answerOf, signalDecision } from "../command-gate/requests.ts";
import type { CredentialMethod } from "../credentials/credential-registry.ts";
import { addRunEvent } from "../run/runs.ts";
import { askInstallation, requireInstallDecision } from "./approval.ts";
import { commandToolContext, installedTool, toolRoot, type CommandDependency } from "./locations.ts";
import { publishTool } from "./publish.ts";

const handler = "command-install";
const pending = new Map<string, () => Promise<boolean>>();
const installing = new WeakMap<CommandDependency, Promise<boolean>>();
type Display = (step: CredentialStep) => Promise<string | undefined>;

registerAskHandler(handler, async (_app, ask) => { signalDecision(ask); }, async (app, ask, context, by, answer) => {
  await requireInstallDecision(app, ask, by, answer);
  if (String(context.expiresAt) <= now() || !await pending.get(ask.id)?.())
    throw new HttpError(409, "安装申请已失效。");
}, undefined, async (app, ask, context) => {
  const job = context.blockingRunId as string | undefined, approved = ask.choice === 0;
  await audit(app, ask.userId, "command.install.decide", job ?? String(context.credential), {
    ask: ask.id, approved, tool: context.tool, result: approved ? "已批准" : "已拒绝",
  });
  const text = approved ? "主人已批准安装，正在准备工具。" : "主人拒绝了安装申请。";
  if (job) await addRunEvent(app, job, "status", { text, askId: ask.id });
  return text;
});

/** A single grant publishes one version. Other calls can only reuse the finished, read-only program. */
export async function ensureCommandTool(app: App, job: string | null, person: string, command: string, method: CredentialMethod,
  signal: AbortSignal, live: () => Promise<boolean>, { display, dependency }: { display?: Display; dependency?: CommandDependency }) {
  const provider = dependency ?? method.provides.commandTool!;
  const node = dependency && !("pathEnv" in dependency);
  if (installedTool(app, method, dependency)) return true;
  const tool = { ...(node ? { format: "node" } : "pathEnv" in provider && provider.pathEnv ? { format: "runtime" } : {}), source: method.kind, name: provider.name, version: provider.version };
  const label = `${tool.source}/${tool.name}@${tool.version}`;
  const active = async () => !signal.aborted && !method.signal.aborted && await live();
  if (!await active()) return false;
  const current = installing.get(provider);
  if (current) {
    await display?.({ text: `${tool.name} 已有安装申请，安装完成后会继续登录。` });
    return await untilAbort(signal, () => current) && await active();
  }
  const work = async () => {
    const { userId } = await hostAccount(app);
    const target = job ?? method.kind;
    let askId: string | undefined;
    try {
      if (!job && person === userId && display) {
        // Only the owner's web session can answer this one-use login question.
        await audit(app, person, "command.install.request", target, { tool, result: label });
        const approved = await display({ input: {
          label: `安装 ${tool.name} ${tool.version} 并继续登录？`,
          hint: `由插件 ${method.plugin} 提供。程序安装在这台机器上，每个人单独授权。`,
          choices: [{ label: "安装并继续", value: "install" }, { label: "取消", value: "cancel" }],
        } }) === "install";
        await requireHostAccount(app, person);
        await audit(app, person, "command.install.decide", target, { tool, approved, result: approved ? "已批准" : "已取消" });
        if (!approved) return false;
      } else {
        const expiresAt = new Date(Date.now() + 600_000).toISOString();
        const question = [
          job ? `**问答需要工具 · ${command}**` : `**登录需要工具 · ${method.name}**`,
          `通过已信任的插件安装${node ? " Node.js 模块" : ""} ${label}。`,
          node ? "模块和依赖装在专用目录，查询时只读加载。安装后会继续原查询。请在 10 分钟内答复。"
            : `只安装这个版本。需要它的命令可以共用程序，账号各自授权。安装完成后继续${job ? "原查询" : "登录"}。请在 10 分钟内答复。`,
          job ? `申请人 ${person}，运行 ${job}。` : `申请人 ${person}。`,
        ].join("\n\n");
        const ask = await askInstallation(app, job, question, { handler, tool, expiresAt, credential: method.kind }, false);
        askId = ask.id;
        pending.set(ask.id, active);
        await audit(app, person, "command.install.request", target, { ask: ask.id, tool, result: label });
        const text = `已请主人批准安装 ${provider.name} ${provider.version}。`;
        if (job) await addRunEvent(app, job, "status", { text, askId });
        await display?.({ text: text + "安装完成后会继续登录。" });
        const answer = await answerOf(app, ask.id, Math.max(0, Date.parse(expiresAt) - Date.now()), signal);
        if (answer?.status !== "answered" || answer.choice !== 0) return false;
      }
      if (!await active()) return false;
      await requireHostAccount(app, userId);
      await audit(app, userId, "command.install.run", target, { ask: askId, tool, result: label });
      try {
        await publishTool(toolRoot(app, method, dependency), provider, provider.version, signal, node ? "node" : "binary");
      } catch {
        await audit(app, userId, "command.install.result", target, { ask: askId, tool, result: "安装失败" });
        if (job) await addRunEvent(app, job, "status", { text: `${provider.name} 安装失败，未执行查询。请检查插件和安装来源。`, askId });
        throw new Error("工具安装失败");
      }
      await audit(app, userId, "command.install.result", target, { ask: askId, tool, result: "安装成功" });
      if (job) await addRunEvent(app, job, "status", { text: `${provider.name} 已安装，继续原查询。`, askId });
      return true;
    } finally {
      if (askId) {
        pending.delete(askId);
        await cancelAsk(app, askId, "申请已停止或超时");
      }
    }
  };
  const task = work();
  installing.set(provider, task);
  try { return await task; }
  finally { installing.delete(provider); }
}

// Only these host-generated messages are safe to show after the login page has already opened.
export class LoginInstallError extends Error {}
export async function prepareLoginTool(app: App, method: CredentialMethod, ctx: CredentialContext, display: Display) {
  const tool = method.provides.commandTool;
  if (!tool || ctx.commandTool) return;
  const live = async () => activeUser(await findUser(app, ctx.userId));
  try {
    const approved = await ensureCommandTool(app, null, ctx.userId, method.name, method, ctx.signal, live, { display });
    if (!approved) throw new LoginInstallError(`未安装 ${tool.name}。需要时可重新登录。`);
    ctx.signal.throwIfAborted();
    ctx.commandTool = commandToolContext(app, method, ctx.userId);
    if (!ctx.commandTool || !await live()) throw new Error();
  } catch (error) {
    if (error instanceof LoginInstallError) throw error;
    throw new LoginInstallError(`${tool.name} ${tool.version} 安装失败，请检查安装来源后重试。`);
  }
}
