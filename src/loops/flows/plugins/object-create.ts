import { seqSome } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { HttpError, sha256, webLink } from "../../../core/util.ts";
import { credentialMethods } from "../../../kernel/agent/credentials/credential-registry.ts";
import { pluginLogins } from "../../../kernel/agent/credentials/credential-hooks.ts";
import { credentialHold, credentialRefreshPending, loginLink, usableCredential } from "../../../kernel/agent/credentials/credentials.ts";
import { connectLink } from "../../../kernel/identity/connections/connect-wait.ts";
import { pluginConnection } from "../../../kernel/identity/connections/connections.ts";
import { loginProvider } from "../../../kernel/identity/connections/providers.ts";
import { toolAllowed } from "../../../kernel/identity/tools.ts";
import { findConnection } from "../../../kernel/identity/vault.ts";
import { pluginContext } from "../../../kernel/modules/plugins/catalog/blocks.ts";
import { pluginObjectKind, type RegisteredObject } from "../../../kernel/modules/plugins/catalog/objects.ts";
import type { PluginObjectCreate } from "../../../kernel/modules/plugins/types.ts";
import { timed } from "./object-read.ts";

/**
 * 替一个人在外部系统里建一张单子（docs/v2/loops/team-tracking.md 5.4）。只用他自己的登录：别人共享的连接、借给团队的
 * 只读登录、宿主机上的登录都不算，没有就说清楚去哪里连。要不要建、建过没有由 requests/tickets.ts 管。
 */
export type Creatable = RegisteredObject & { create: PluginObjectCreate };
export const creatable = (kind: string): Creatable | null => { const def = pluginObjectKind(kind); return def?.create ? def as Creatable : null; };
/** 同一件事项、同一种单子每次都是这一个，重试、重启和别的设备上都一样。 */
export const ticketKey = (itemId: string, kind: string) => `omem-${sha256(JSON.stringify([itemId, kind])).slice(0, 32)}`;

export type LoginGap = { text: string; link?: { text: string; url: string } };
/** 没登录就点了头：拦下来，带上去哪里连。 */
export const needLogin = (gap: LoginGap) => new HttpError(409, [gap.text, gap.link?.url].filter(Boolean).join(" "));
/** 他现在为什么不能在这个系统里建单；能建是 null。 */
export async function loginGap(app: App, def: Creatable, userId: string): Promise<LoginGap | null> {
  if (!await toolAllowed(app, userId, def.create.tool)) return { text: `建${def.label}的工具没有开放给你，请 omem 的主人在插件里开放给成员。` };
  const methods = credentialMethods().filter((m) => m.plugin === def.plugin);
  const { getPlugin } = await import("../../../kernel/modules/plugins/registry.ts"), p = getPlugin(def.plugin);
  const providers = [...new Set([...p.providers, ...p.platforms, ...p.manifest.connectors.map((c) => c.provider)])];
  // 两样都没有的插件用各人自己填的设置，能不能用只有它知道。
  if (!methods.length && !providers.length) return null;
  if (await seqSome(methods, (m) => usableCredential(app, userId, m.kind)) || await seqSome(providers, async (x) => (await findConnection(app, userId, x))?.status === "active")) return null;
  const [m] = methods;
  if (m && credentialRefreshPending(userId, m, await credentialHold(app, userId, m.kind))) return { text: `你的「${m.name}」登录正在自动续签，稍后再点一次。` };
  const name = m?.name ?? loginProvider(providers[0])?.label ?? providers[0];
  return { text: `建单要用你自己的「${name}」登录，你还没有连接。先连上，再回来点一次。`, link: { text: `连接「${name}」`, url: m ? webLink(app, loginLink(m.kind)) : connectLink(app, [], [], providers[0]) } };
}

export type Made = { key: string; link: string };
/** 一段话里第一个这种对象认得的链接。 */
async function linkIn(def: Creatable, text: string): Promise<Made | null> {
  for (const link of text.match(/https?:\/\/[^\s<>"'`，。；、）)\]}]+/g) ?? []) {
    const key = await timed(() => def.match(link));
    if (typeof key === "string" && key) return { key, link };
  }
  return null;
}

type Who = { userId: string; spaceId: string; runId: string };
/** 按幂等键查有没有建过；插件没写 `find` 时是 undefined（查不了）。 */
export async function findMade(app: App, def: Creatable, who: Who, key: string): Promise<Made | null | undefined> {
  if (!def.create.find) return undefined;
  const { getPlugin } = await import("../../../kernel/modules/plugins/registry.ts");
  const ctx = {
    ...await pluginContext(app, getPlugin(def.plugin).env, { ...who, actor: "user" }),
    connection: async (provider: string) => pluginConnection(app, who.userId, provider),
    credential: await pluginLogins(app, who.userId, def.plugin),
  };
  const link = await timed(() => def.create.find!(ctx, key));
  return link ? linkIn(def, link) : null;
}

const CREATE_MS = 120_000;
/** 调一次建单的工具。`made` 为空是工具说建好了、但没给出认得的链接；失败抛出原因。 */
export async function callCreate(app: App, def: Creatable, who: Who, key: string, values: Record<string, string | number>): Promise<{ made: Made | null }> {
  const { callTool } = await import("../../../agents/tools.ts");
  const out = await timed(() => callTool({ app, ...who, spaces: [who.spaceId], writable: [who.spaceId], tools: null, actor: "user", ownLogin: true }, def.create.tool, { ...values, idempotency_key: key }), CREATE_MS, `建${def.label}`);
  if (out.isError) throw new Error(out.text);
  return { made: await linkIn(def, out.text) };
}
