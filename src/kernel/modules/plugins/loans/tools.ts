import { HttpError } from "../../../../core/util.ts";
import { digest, operationWho } from "../../../agent/commands/operation-policy.ts";
import { confirmCredential } from "../../../agent/credentials/credential-confirm.ts";
import { pluginLogins } from "../../../agent/credentials/credential-hooks.ts";
import { credentialMethods } from "../../../agent/credentials/credential-registry.ts";
import { lentConnection } from "../../../identity/connections/connection-sharing.ts";
import type { ToolContext } from "../../../tools/context.ts";
import type { PluginContext, PluginTool } from "../types.ts";
import type { LoanCapability } from "./schema.ts";
import { checkLoan, loanMessage } from "./policy.ts";

type Tool = Pick<PluginTool, "name" | "loan" | "write">;
type Plugin = { id: string; loanCapabilities?: LoanCapability[] };
const guestTurn = (ctx: ToolContext) => ctx.role === "guest" || ctx.actor === "agent" && ctx.commandHomeUser === null;
const managed = (ctx: ToolContext, plugin: Plugin) => !!(plugin.loanCapabilities?.length || ctx.app.config.plugins.loans?.[plugin.id]);

/** Approval belongs to one tool call, one provider and one login holder. */
function toolCheck(ctx: ToolContext, plugin: Plugin, tool: Tool, args: unknown) {
  const { app, userId, runId } = ctx;
  const guest = guestTurn(ctx);
  const approved = new Set<string>();
  const text = JSON.stringify(args);
  return async (holder: string, resource: string, active: () => Promise<boolean>, initial: boolean) => {
    const key = JSON.stringify([resource, holder]);
    const { guestSpec } = await operationWho(ctx);
    const check = (log: boolean) => checkLoan(app, plugin.id, plugin.loanCapabilities,
      { user: userId, guest: guest ? guestSpec || "*" : undefined, space: ctx.spaceId },
      { target: "tool:" + tool.name, texts: [text],
        requires: [{ capability: tool.loan ?? "", resources: [resource] }] },
      log ? { requester: userId, runId } : undefined);
    const action = await check(initial);
    if (action === "deny") throw new HttpError(403, loanMessage);
    if (action === "approve" && !approved.has(key)) {
      if (!initial || !runId || !await active() || await confirmCredential(app, runId, userId, holder, plugin.id,
        resource, (guest ? "访客请求使用工具 " : "使用工具 ") + tool.name, AbortSignal.timeout(600_000), undefined,
        active, { argsHash: digest([tool.name, text]), unverified: false }) !== true)
        throw new HttpError(403, "本次查询需要持有人批准，未使用共享登录");
      approved.add(key);
      if (await check(false) === "deny") throw new HttpError(403, loanMessage);
    }
    if (!await active()) throw new HttpError(403, "登录或共享范围已变化");
  };
}

export function borrowedToolConnection(ctx: ToolContext, plugin: Plugin, tool: Tool, args: unknown, connect: PluginContext["connection"]): PluginContext["connection"] {
  if (tool.write || !managed(ctx, plugin)) return connect;
  const ensure = toolCheck(ctx, plugin, tool, args);
  return async provider => {
    const connection = await connect(provider);
    if (!connection || !connection.shared && !guestTurn(ctx)) return connection;
    const holder = connection.shared?.owner ?? ctx.userId;
    const active = () => lentConnection(ctx.app, ctx.userId, holder, provider);
    await ensure(holder, provider, active, true);
    return { ...connection, async fetch(path, init) {
      await ensure(holder, provider, active, false);
      return connection.fetch(path, init);
    } };
  };
}

/** ctx.credential is synchronous. Check the available logins before passing them to a guest's read tool. */
export async function toolLogins(ctx: ToolContext, plugin: Plugin, tool: Tool, args: unknown) {
  const login = await pluginLogins(ctx.app, ctx.userId, plugin.id);
  if (tool.write || !guestTurn(ctx) || !managed(ctx, plugin)) return login;
  const ensure = toolCheck(ctx, plugin, tool, args);
  for (const method of credentialMethods()) {
    if (method.plugin !== plugin.id || !login(method.id)) continue;
    await ensure(ctx.userId, method.kind, async () => !!login(method.id), true);
  }
  return login;
}
