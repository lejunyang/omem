import type { App } from "../../../core/app.ts";
import { HttpError, now, untilAbort } from "../../../core/util.ts";
import { cancelAsk, registerAskHandler } from "../../asks/asks.ts";
import { audit } from "../../identity/permissions.ts";
import { answerOf, signalDecision } from "../command-gate/requests.ts";
import type { CredentialMethod } from "../credentials/credential-registry.ts";
import { addRunEvent } from "../run/runs.ts";
import { askInstallation, requireInstallDecision } from "./approval.ts";
import { installedTool, toolRoot } from "./locations.ts";
import { publishTool } from "./publish.ts";

const handler = "command-install";
const pending = new Map<string, () => Promise<boolean>>();
const installing = new WeakMap<CredentialMethod, Promise<boolean>>();

registerAskHandler(handler, async (_app, ask) => { signalDecision(ask); }, async (app, ask, context, by, answer) => {
  await requireInstallDecision(app, ask, by, answer);
  if (String(context.expiresAt) <= now() || !await pending.get(ask.id)?.())
    throw new HttpError(409, "原命令已停止或安装要求已变化。");
}, undefined, async (app, ask, context) => {
  const job = String(context.blockingRunId), approved = ask.choice === 0;
  await audit(app, ask.userId, "command.install.decide", job, { ask: ask.id, approved, tool: context.tool, result: approved ? "已批准" : "已拒绝" });
  const text = approved ? "主人已批准安装，正在准备工具。" : "主人拒绝了安装申请。";
  await addRunEvent(app, job, "status", { text, askId: ask.id });
  return text;
});

/** A single grant publishes one version. Other calls can only reuse the finished, read-only program. */
export async function ensureCommandTool(app: App, job: string, person: string, command: string, method: CredentialMethod,
  signal: AbortSignal, live: () => Promise<boolean>) {
  const provider = method.provides.commandTool!;
  if (installedTool(app, method)) return true;
  const tool = { source: method.kind, name: provider.name, version: provider.version };
  const label = `${tool.source}/${tool.name}@${tool.version}`;
  const active = async () => !signal.aborted && !method.signal.aborted && await live();
  if (!await active()) return false;
  const current = installing.get(method);
  if (current) return await untilAbort(signal, () => current) && await active();
  const work = async () => {
    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    const question = [
      `**问答需要工具 · ${command}**`,
      `通过已信任的插件安装 ${label}。`,
      "只安装这个版本。需要它的命令可以共用程序，账号各自授权。安装完成后继续原查询。请在 10 分钟内答复。",
      `申请人 ${person}，运行 ${job}。`,
    ].join("\n\n");
    const ask = await askInstallation(app, job, question, { handler, tool, expiresAt }, false);
    pending.set(ask.id, active);
    try {
      await audit(app, person, "command.install.request", job, { ask: ask.id, tool, result: label });
      await addRunEvent(app, job, "status", { text: `已请主人批准安装 ${provider.name} ${provider.version}。`, askId: ask.id });
      const answer = await answerOf(app, ask.id, Math.max(0, Date.parse(expiresAt) - Date.now()), signal);
      if (answer?.status !== "answered" || answer.choice !== 0 || !await active()) return false;
      await audit(app, ask.userId, "command.install.run", job, { ask: ask.id, tool, result: label });
      try {
        await publishTool(toolRoot(app, method), provider, provider.version, signal);
      } catch {
        await audit(app, ask.userId, "command.install.result", job, { ask: ask.id, tool, result: "安装失败" });
        await addRunEvent(app, job, "status", { text: `${provider.name} 安装失败，未执行查询。请检查插件和安装来源。`, askId: ask.id });
        throw new Error("工具安装失败");
      }
      await audit(app, ask.userId, "command.install.result", job, { ask: ask.id, tool, result: "安装成功" });
      await addRunEvent(app, job, "status", { text: `${provider.name} 已安装，继续原查询。`, askId: ask.id });
      return true;
    } finally {
      pending.delete(ask.id);
      await cancelAsk(app, ask.id, "原命令已停止或安装申请超时");
    }
  };
  const task = work();
  installing.set(method, task);
  try { return await task; }
  finally { installing.delete(method); }
}
