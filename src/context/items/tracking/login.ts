import { seqFilter, seqMap, seqSome } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { one, run } from "../../../core/db.ts";
import { findSpace } from "../../../core/spaces.ts";
import { activeUser, findUser, listUsers, nameForOthers } from "../../../core/users.ts";
import { borrowedLogins, lentLogin } from "../../../kernel/agent/credentials/credential-access.ts";
import { credentialMethods } from "../../../kernel/agent/credentials/credential-registry.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { lentConnection } from "../../../kernel/identity/connections/connection-sharing.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { itemProviders } from "../../../kernel/modules/plugins/hooks/process-hooks.ts";
import type { CallContext } from "../../../kernel/modules/plugins/types.ts";

/**
 * 团队订阅用谁的登录读（docs/v2/loops/team-tracking.md 2.4）：订阅上写明一个人（`read_by`），他得把登录借给设置
 * 订阅的人（`user_id`），沿用凭据的出借设置和平台连接的共享设置。他停用、离开空间、登录失效或收回出借时就读不到，
 * 提醒设置的人，不换成别人的。
 */
export type TeamTarget = { id: string; provider: string; target: string; user_id: string; space_id: string; read_by: string; enabled: number; error: string | null };

export const pluginOf = (provider: string) => provider.split(":")[0];

/** 这件事项是这个插件的哪个团队订阅带来的，和它在外部系统里的键。 */
export async function teamTicketOf(app: App, itemId: string, plugin: string) {
  return one<TeamTarget & { external_key: string }>(app.db, `select t.*, l.external_key from external_item_links l join item_provider_targets t on t.id=l.target_id
    where l.item_id=? and t.scope='space' and substr(t.provider,1,?)=?`, itemId, plugin.length + 1, `${plugin}:`);
}

type Reading = Pick<TeamTarget, "provider" | "user_id" | "space_id" | "read_by">;
/** 现在为什么不能用这个人的登录读；能用时为 null。插件没有可出借的登录（用各人自己填的设置）时只能是设置来源的人自己。 */
export async function loginProblem(app: App, t: Reading): Promise<string | null> {
  const name = await nameForOthers(app, t.read_by), plugin = pluginOf(t.provider);
  if (!activeUser(await findUser(app, t.read_by))) return `${name}的账号停用了`;
  if (!await can(app, t.read_by, "space.read", t.space_id)) return `${name}已经不在这个空间里`;
  const kinds = credentialMethods().filter(m => m.plugin === plugin).map(m => m.kind);
  const providers = itemProviders.get(t.provider)?.connectors ?? [];
  if (!kinds.length && !providers.length) return t.read_by === t.user_id ? null : `${name}没有可以借给别人的登录`;
  if (await seqSome(kinds, k => lentLogin(app, t.user_id, t.read_by, k)) || await seqSome(providers, p => lentConnection(app, t.user_id, t.read_by, p))) return null;
  return `${name}的登录失效了，或者没有借给设置这个来源的人`;
}

/** 设置来源的人能选谁的登录：自己，和同意借给他的人。 */
export async function loginChoices(app: App, setBy: string, spaceId: string, provider: string) {
  return seqMap(await seqFilter(await listUsers(app), async u => u.kind === "person" && !await loginProblem(app, { provider, user_id: setBy, space_id: spaceId, read_by: u.id })), async u => ({ id: u.id, name: await nameForOthers(app, u.id) }));
}

/**
 * 一次团队读取的上下文：`base` 是设置来源的人的（他的插件设置和存储），只有登录换成借来的那几份；
 * `connect` 给出 `read_by` 自己的平台连接。`plugin` 是在读的那个插件：单子关联的可以是别的插件的，借的是它自己登记的登录。
 */
export async function withTeamLogin<T extends Pick<CallContext, "connection">>(app: App, t: TeamTarget, plugin: string, base: T, connect: CallContext["connection"]): Promise<T & Pick<CallContext, "connection" | "credential">> {
  return {
    ...base,
    connection: async provider => (await lentConnection(app, t.user_id, t.read_by, provider) ? connect(provider) : null),
    credential: await borrowedLogins(app, t.user_id, t.read_by, plugin),
  };
}

/** 记在来源上，并告诉设置它的人；同一个原因只说一次，读通以后再断才重新说。 */
export async function reportLogin(app: App, t: TeamTarget, problem: string) {
  if ((await one<{ error: string | null }>(app.db, "select error from item_provider_targets where id=?", t.id))?.error === problem) return;
  await run(app.db, "update item_provider_targets set error=? where id=?", problem, t.id);
  const label = itemProviders.get(t.provider)?.def.label ?? t.provider, space = (await findSpace(app, t.space_id))?.name ?? t.space_id;
  await notify(app, {
    userId: t.user_id, title: `「${space}」的${label}读不到了`,
    body: `${problem}。在换一个人的登录之前，「${t.target}」下的单子停在最后一次读到的样子，标着“读不到”，不会改用别人的登录。`,
    link: `#/tracking/${encodeURIComponent(t.space_id)}?tab=settings`,
  });
}
