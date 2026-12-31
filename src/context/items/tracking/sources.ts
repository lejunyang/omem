import { seqFilter, seqMap } from "../../../core/seq.ts";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all, one, run, tx } from "../../../core/db.ts";
import { nameForOthers } from "../../../core/users.ts";
import { HttpError, newId } from "../../../core/util.ts";
import { audit, can } from "../../../kernel/identity/permissions.ts";
import { itemProviders } from "../../../kernel/modules/plugins/hooks/process-hooks.ts";
import { accepted } from "./local.ts";
import { isSharedSpace } from "../members/people.ts";
import { loginChoices, loginProblem, type TeamTarget } from "./login.ts";

/** 团队的来源订阅（docs/v2/loops/team-tracking.md 2.4、第 7 节）：订阅哪些项目或查询、用谁的登录读。只读，不回写。 */
export const sourceInput = z.object({
  provider: z.string().min(1).max(128), target: z.string().trim().min(1).max(500),
  /** 用谁的登录读：自己，或同意把登录借给自己的人。 */
  readBy: z.string().min(1).max(200), enabled: z.boolean().default(true),
}).strict();

type Counted = TeamTarget & { items: number; synced_at: string | null };
export async function teamSources(app: App, spaceId: string) {
  return seqMap(await all<Counted>(app.db, `select t.*,
    (select count(*) from external_item_links l where l.target_id=t.id) items,
    (select max(l.synced_at) from external_item_links l where l.target_id=t.id) synced_at
    from item_provider_targets t where t.scope='space' and t.space_id=? order by t.id`, spaceId), async t => ({
    id: t.id, provider: t.provider, label: itemProviders.get(t.provider)?.def.label ?? t.provider, target: t.target, enabled: !!t.enabled,
    readBy: { id: t.read_by, name: await nameForOthers(app, t.read_by) }, setBy: { id: t.user_id, name: await nameForOthers(app, t.user_id) },
    /** 现在为什么读不了（登录断了，或上次同步出的错）。 */
    problem: t.enabled ? await loginProblem(app, t) ?? t.error : null, items: t.items, syncedAt: t.synced_at,
  }));
}

/** 这个空间能订阅哪些来源，每个能选谁的登录。 */
export async function availableProviders(app: App, spaceId: string, viewer: string) {
  return seqMap([...itemProviders].filter(([, e]) => !e.spaces.length || e.spaces.includes(spaceId)), async ([id, e]) => ({
    id, label: e.def.label, targetHint: e.def.targetHint ?? null, object: e.def.object ? `${e.plugin}:${e.def.object}` : null, readers: await loginChoices(app, viewer, spaceId, id),
  }));
}

/** 加一个来源，或改它用谁的登录、停用。改了登录就从头读一遍：换的人看得到的单子可能不一样。 */
export async function saveSource(app: App, spaceId: string, by: string, input: z.infer<typeof sourceInput>) {
  if (!await isSharedSpace(app, spaceId)) throw new HttpError(400, "个人空间用自己的事项同步，这里只给团队空间");
  const entry = itemProviders.get(input.provider);
  if (!entry) throw new HttpError(404, "没有这个来源，或者它的插件没有启用");
  if (entry.spaces.length && !entry.spaces.includes(spaceId)) throw new HttpError(403, "超出提供者的空间范围");
  const problem = input.enabled && await loginProblem(app, { provider: input.provider, user_id: by, space_id: spaceId, read_by: input.readBy });
  if (problem) throw new HttpError(400, `不能用这个人的登录读：${problem}`);
  return tx(app.db, async () => {
    const old = await one<TeamTarget>(app.db, "select * from item_provider_targets where scope='space' and space_id=? and provider=? and target=?", spaceId, input.provider, input.target);
    const id = old?.id ?? newId("pt");
    // 停用时留着原来设置的人：出借是借给他的，重新启用的人再接过去。
    const setBy = input.enabled || !old ? by : old.user_id;
    if (old) await run(app.db, `update item_provider_targets set user_id=?,read_by=?,enabled=?,error=null,cursor=case when read_by=? then cursor end where id=?`, setBy, input.readBy, Number(input.enabled), input.readBy, id);
    else await run(app.db, `insert into item_provider_targets(id,provider,target,user_id,space_id,scope,read_by,mode,import_mode,enabled) values(?,?,?,?,?,'space',?,'confirm','direct',?)`,
      id, input.provider, input.target, setBy, spaceId, input.readBy, Number(input.enabled));
    const shown = (t: { readBy: string; enabled: boolean }) => ({ provider: input.provider, target: input.target, ...t });
    await audit(app, by, "tracking.source", spaceId, { id, before: old ? shown({ readBy: old.read_by, enabled: !!old.enabled }) : null, after: shown({ readBy: input.readBy, enabled: input.enabled }) });
    return { id };
  });
}

/** 有可见本地需求或来源订阅的团队空间，供工作页和事项页显示入口。 */
export async function trackedSpaces(app: App, userId: string) {
  const result = new Map((await subscriptionSpaces(app, userId)).map(s => [s.id, s]));
  for (const r of await accepted(app, userId)) result.set(r.space_id, { id: r.space_id, name: r.space_name });
  return [...result.values()].sort((a, b) => a.name.localeCompare(b.name, "zh") || a.id.localeCompare(b.id));
}
export async function subscriptionSpaces(app: App, userId: string) {
  return seqFilter(await all<{ id: string; name: string }>(app.db, `select s.id, s.name from spaces s
    where exists(select 1 from item_provider_targets t where t.scope='space' and t.space_id=s.id) order by s.name, s.id`), s => can(app, userId, "space.read", s.id));
}

export async function requireSource(app: App, spaceId: string, id: string) {
  if (!await one(app.db, "select 1 from item_provider_targets where id=? and scope='space' and space_id=?", id, spaceId)) throw new HttpError(404, "找不到该来源");
}
