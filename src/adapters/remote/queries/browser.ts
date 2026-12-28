import { createHash } from "node:crypto";
import { HttpError } from "../../../core/util.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { hostAccount } from "../../../kernel/identity/space-jobs.ts";
import { browserBridge } from "../bridge/browser-bridge.ts";
import { loginStateResultSchema } from "../bridge/browser-login-contract.ts";
import { allowed, getTabs } from "../browser/browser-tools.ts";
import { filtered, parameters, type Query, type QueryRequest } from "./contract.ts";

export class LoginRequired extends HttpError {
  constructor(reason = "请共享人在已连接的 Chrome 中打开目标站点，启用一个带同源身份探针的登录档案，核对账号后重试") { super(409, reason); }
}

// The browser, endpoint and profile are never chosen by the requesting agent.
export async function readEndpoint(ctx: ToolContext, request: QueryRequest, input: Record<string, string>,
  check: () => unknown, expected?: Query["identity"]) {
  const query = parameters(request, input);
  const result = request.managed
    ? await (await import("./managed.ts")).readManaged(ctx.app, request, request.managed, query, check, expected)
    : await readExtension(ctx, request, query, check, expected);
  return { identity: result.identity, body: filtered(result.body, request.filter) };
}

async function readExtension(ctx: ToolContext, request: QueryRequest, query: Record<string, string>,
  check: () => unknown, expected?: Query["identity"]) {
  const shared = { holder: (await hostAccount(ctx.app)).userId, check };
  const bridge = browserBridge(ctx.app, shared.holder);
  const { origin, browserId, path } = request;
  const deadline = Date.now() + Math.min(60000, ctx.app.config.browserBridge.timeoutSeconds * 1000);
  const current = async () => {
    await check();
    const b = bridge.list().find(b => b.browserId === browserId);
    if (!b || !allowed(b, new URL(origin))) throw new LoginRequired();
    return b;
  };
  const list = await getTabs(ctx, await current(), deadline, shared);
  const tab = list.tabs.find(t => new URL(t.url).origin === origin);
  if (!tab) throw new LoginRequired();
  async function inspect() {
    await current();
    const reply = await bridge.send(ctx, browserId, "login-state", { action: "inspect", origin, expiresAt: deadline }, tab!.tabId, deadline, undefined, undefined, shared);
    const state = loginStateResultSchema.safeParse(reply.result);
    if (!reply.ok || reply.truncated?.length || !state.success) throw new LoginRequired();
    const profiles = state.data.profiles.filter(p => p.active);
    const profile = profiles[0];
    const label = state.data.identity?.label.trim();
    if (profiles.length !== 1 || !label || label.length >= 200 || /\[REDACTED|^(true|false|null|undefined|anonymous|guest)$/i.test(label) ||
        !profile.identity || new URL(profile.identity.url).origin !== origin) throw new LoginRequired();
    const probe = createHash("sha256").update(JSON.stringify(profile.identity)).digest("hex");
    return { profile: profile.id, name: profile.name, label, probe };
  }
  const identity = await inspect();
  const matches = (saved: Query["identity"]) => saved.label === identity.label && saved.profile === identity.profile && saved.probe === identity.probe;
  if (expected && !matches(expected)) throw new LoginRequired();
  await current();
  const r = await bridge.send(ctx, browserId, "fetch", { origin, method: "GET", path, query }, tab.tabId, deadline, undefined, "共享查询 · 只读", shared);
  const status = r.result?.status;
  if (status === 401 || status === 403) throw new LoginRequired();
  if (!r.ok || status !== 200 || r.truncated?.length || typeof r.result?.text !== "string" ||
      !/^application\/(?:[\w.-]+\+)?json\s*(?:;|$)/i.test(String(r.result.contentType)))
    throw new HttpError(409, "查询失败或未收到完整 JSON，已停止返回结果");
  if (!matches(await inspect())) throw new LoginRequired();
  await current();
  try { return { identity, body: JSON.parse(r.result.text) as unknown }; }
  catch { throw new HttpError(409, "没有读到有效的 JSON"); }
}
