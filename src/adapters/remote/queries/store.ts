import { seqFilter, seqMap, seqSome } from "../../../core/seq.ts";
import { randomUUID } from "node:crypto";
import type { App } from "../../../core/app.ts";
import { all, one, run, setKv, tx } from "../../../core/db.ts";
import { activeUser, findUser, listUsers } from "../../../core/users.ts";
import { HttpError, json } from "../../../core/util.ts";
import { audit, can } from "../../../kernel/identity/permissions.ts";
import { requireHostAccount } from "../../../kernel/identity/space-jobs.ts";
import { extensions } from "../../../kernel/modules/extension-points.ts";
import type { Grant, Query, grantSchema } from "./contract.ts";
import type { z } from "zod";

const prefix = "queries:definition:";
export async function definitions(app: App) {
  return (await all<{ value: string }>(app.db, "select value from kv where key like ?", prefix + "%")).map(r => JSON.parse(r.value) as Query);
}
export async function definition(app: App, id: string) {
  const row = await one<{ value: string }>(app.db, "select value from kv where key=?", prefix + id);
  if (!row) throw new HttpError(404, "查询不存在或已收回");
  return JSON.parse(row.value) as Query;
}
export async function eligible(app: App, id: string) {
  return activeUser(await findUser(app, id)) && await can(app, id, "ask.send");
}
export function active(grant: Grant) {
  return !grant.paused && grant.expires > Date.now();
}
export async function groups(app: App) {
  const channel = extensions("watchChannels").find(c => c.id === "lark");
  const groups = new Map((await channel?.capturedGroups?.(app) ?? []).map(g => [g.id, g.name]));
  for (const row of await all<{ external_id: string; settings: string }>(app.db, "select external_id,settings from conversations where channel='lark' and external_id like 'oc_%' order by updated_at desc limit 1000")) {
    if (!json<{group?:boolean}>(row.settings, {}).group) continue;
    const id = row.external_id.split("#")[0];
    if (!groups.has(id)) groups.set(id, await channel?.groupName(app, id) || id);
  }
  return [...groups].map(([id, name]) => ({ id, name: name || id }));
}
export async function members(app: App, owner: string) {
  return (await seqFilter(await listUsers(app), async u => u.id !== owner && activeUser(u) && await can(app, u.id, "ask.send"))).map(({ id, name }) => ({ id, name }));
}

type NewGrant = z.infer<typeof grantSchema>;
export async function addGrant(app: App, query: Query, input: NewGrant) {
  if (app.config.credentials.lending === "off") throw new HttpError(403, "管理员已关闭凭据出借");
  const { days, ...grant } = input;
  if (!(await groups(app)).some(c => c.id === grant.chat) || await seqSome(grant.members, async id => id === query.owner || !await eligible(app, id)))
    throw new HttpError(400, "请选择有效成员和群");
  if (query.grants.some(g => g.expires > Date.now() && g.chat === grant.chat && g.members.some(id => grant.members.includes(id))))
    throw new HttpError(409, "同一成员在这个群已有授权，请先收回原授权");
  const since = Date.now();
  query.grants.push({ ...grant, id: randomUUID(), since, expires: since + days * 86400000, paused: false });
}
export type Change = { action: "add"; grant: NewGrant } | { action: "pause" | "resume" | "revoke"; grantId: string }
  | { action: "mode"; grantId: string; since: number; mode: Grant["mode"] }
  | { action: "audience"; grantId: string; since: number; audience: Grant["audience"] };
export async function changeGrant(app: App, userId: string, id: string, change: Change) {
  await requireHostAccount(app, userId);
  await tx(app.db, async () => {
    const query = await definition(app, id);
    if (query.owner !== userId) throw new HttpError(403, "只能修改自己的授权");
    if (change.action === "add") await addGrant(app, query, change.grant);
    else {
      const grant = query.grants.find(g => g.id === change.grantId);
      if (!grant) throw new HttpError(409, "授权已经改变，请刷新");
      if (change.action === "revoke") query.grants = query.grants.filter(g => g !== grant);
      else if (change.action === "mode" || change.action === "audience") {
        if (!active(grant) || grant.since !== change.since) throw new HttpError(409, "授权已经改变，请刷新");
        if (change.action === "audience") grant.audience = change.audience;
        else {
          if (change.mode === "auto" && app.config.credentials.lending !== "auto")
            throw new HttpError(403, "当前的凭据出借设置不允许直接查询");
          grant.mode = change.mode;
        }
      } else grant.paused = change.action === "pause";
      if (change.action !== "revoke") grant.since = Math.max(Date.now(), grant.since + 1);
    }
    await setKv(app.db, prefix + id, JSON.stringify(query));
    await audit(app, userId, "queries." + change.action, id, change);
  }, { mode: "immediate" });
}
export async function saveQueries(app: App, userId: string, templates: Pick<Query, "name" | "identity" | "request" | "fields">[], grant?: NewGrant) {
  await requireHostAccount(app, userId);
  return tx(app.db, () => seqMap(templates, async template => {
    const query: Query = { ...template, id: randomUUID(), owner: userId, grants: [] };
    if (grant) await addGrant(app, query, grant);
    await setKv(app.db, prefix + query.id, JSON.stringify(query));
    await audit(app, userId, "queries.create", query.id, { name: query.name, fields: query.fields, grants: query.grants });
    return query.id;
  }));
}
export async function removeQuery(app: App, userId: string, id: string) {
  await requireHostAccount(app, userId);
  if ((await definition(app, id)).owner !== userId) throw new HttpError(403, "只能删除自己的查询");
  await tx(app.db, async () => {
    await run(app.db, "delete from kv where key=?", prefix + id);
    await audit(app, userId, "queries.delete", id);
  });
}

export async function usage(app: App, userId: string, manage: boolean) {
  return (await all<{ at: string; actor: string; action: string; detail: string }>(app.db,
    "select at,actor,action,detail from audit_events where (?=1 or actor=?) and action in ('queries.start','queries.done','queries.failed') order by id desc limit 100",
    Number(manage), userId))
    .map(({ at, actor, action, detail }) => ({ at, actor, action, ...json(detail, {} as { name: string; chat: string; runId: string }) }));
}
