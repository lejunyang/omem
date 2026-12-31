import { all, one, run } from "../../core/db.ts";
import { HttpError, newId, now, stableJson } from "../../core/util.ts";
import { audit } from "../../kernel/identity/permissions.ts";
import { check, type View } from "./access.ts";
import { definition, digest, meaningOf, type Audience, type Definition } from "./schema.ts";

export type Head = {
  id: string; scope: Audience; revision: string; enabled: boolean;
  draft: Definition; updatedAt: string;
};
type Row = { id: string; personal_by: string; revision: string; definition: string; enabled: number; updated_at: string };
const unpack = (r: Row): Head => ({
  id: r.id, scope: r.personal_by ? "personal" : "space", revision: r.revision,
  draft: definition.parse(JSON.parse(r.definition)), enabled: !!r.enabled, updatedAt: r.updated_at,
});
const personal = (ctx: View) => ctx.private && ctx.readers.length === 1 ? ctx.viewer : "";

export async function visible(ctx: View) {
  await check(ctx);
  const rows = await all<Row>(ctx.app.db, `select h.id,h.personal_by,h.revision,r.definition,h.enabled,h.updated_at from topic_heads h
    join topic_revisions r on r.id=h.revision and r.topic_id=h.id
    where h.space_id=? and h.personal_by in ('',?) order by h.id`, ctx.space, personal(ctx));
  return rows.map(unpack);
}

export async function current(ctx: View, id: string) {
  await check(ctx);
  const row = await one<Row>(ctx.app.db, `select h.id,h.personal_by,h.revision,r.definition,h.enabled,h.updated_at from topic_heads h
    join topic_revisions r on r.id=h.revision and r.topic_id=h.id
    where h.id=? and h.space_id=? and h.personal_by in ('',?)`, id, ctx.space, personal(ctx));
  if (!row) throw new HttpError(404, "没有这个专题");
  return unpack(row);
}

export async function version(ctx: View, topic: string, revision: string) {
  await current(ctx, topic);
  const row = await one<{ definition: string }>(ctx.app.db, "select definition from topic_revisions where topic_id=? and id=?", topic, revision);
  if (!row) throw new HttpError(409, "请从这个专题的修订记录里选一版");
  return definition.parse(JSON.parse(row.definition));
}

export async function history(ctx: View, id: string) {
  const head = await current(ctx, id);
  const revisions = await all<{ id: string; previous_id: string | null; enabled: number; actor_id: string; recorded_at: string; definition: string }>(
    ctx.app.db, "select id,previous_id,enabled,actor_id,recorded_at,definition from topic_revisions where topic_id=? order by recorded_at desc,id desc limit 100", id);
  return { head, revisions: revisions.map(r => ({ revision: r.id, base: r.previous_id, enabled: !!r.enabled,
    actor: r.actor_id, at: r.recorded_at, draft: definition.parse(JSON.parse(r.definition)) })) };
}

export type Plan = {
  space: string; scope: Audience; topic?: string; base?: string; draft: Definition; enabled: boolean;
  seal: string; restored?: string; lost: string[]; added: string[];
};

/** Called only in the transaction that settles the original proposal. No materialized copies of rows. */
export async function publish(ctx: View, p: Plan, proposalId: string) {
  await check(ctx, p.scope, true);
  const db = ctx.app.db, at = now(), revision = newId("tr"), id = p.topic ?? newId("tp");
  const owner = p.scope === "personal" ? ctx.viewer : "";
  const meaning = meaningOf(p.draft);
  const conflict = await one(db, "select id from topic_heads where space_id=? and personal_by=? and meaning=? and id<>?",
    ctx.space, owner, meaning, id);
  if (conflict) throw new HttpError(409, "相同范围已经保存了这组字段和条件，请修改原专题");
  if (p.topic && p.base) {
    const prior = await current(ctx, p.topic);
    const keep = p.enabled && prior.enabled && meaningOf(prior.draft) === meaning && prior.draft.question === p.draft.question;
    const updated = await run(db, `update topic_heads set revision=?,meaning=?,enabled=?,updated_at=?
      where id=? and revision=? and space_id=? and personal_by=?`, revision, meaning, +p.enabled, at, id, p.base, ctx.space, owner);
    if (!updated.changes) throw new HttpError(409, "专题已有新修订，请重看差异");
    if (keep) await run(db, "update topic_watches set topic_revision=? where topic_id=? and topic_revision=? and enabled=1", revision, id, p.base);
    else await run(db, "update topic_watches set enabled=0,issue='revision',next_scan=null,updated_at=? where topic_id=? and enabled=1", at, id);
  } else if (!p.topic && !p.base) {
    await run(db, `insert into topic_heads(id,space_id,personal_by,revision,meaning,enabled,updated_at) values(?,?,?,?,?,?,?)`,
      id, ctx.space, owner, revision, meaning, +p.enabled, at);
  } else throw new HttpError(409, "缺少当前修订");
  await run(db, `insert into topic_revisions(id,topic_id,previous_id,definition,enabled,stamp,proposal_id,actor_id,recorded_at) values(?,?,?,?,?,?,?,?,?)`,
    revision, id, p.base ?? null, stableJson(p.draft), +p.enabled, p.seal, proposalId, ctx.viewer, at);
  await audit(ctx.app, ctx.viewer, p.enabled ? "topic.adopt" : "topic.pause", id,
    { revision, previous: p.base, proposal: proposalId, restored: p.restored, space: ctx.space, fields: digest(p.draft.columns) });
  return { id, revision };
}
