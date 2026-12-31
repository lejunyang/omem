import { one, run } from "../../../core/db.ts";
import { HttpError, newId, now, stableJson } from "../../../core/util.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import type { View } from "../access.ts";
import { review, type Plan } from "./change.ts";
import { sourceOf } from "./evidence.ts";
import { subject } from "./reader.ts";
import { semantic } from "./types.ts";

/** The proposal and all affected fields commit in the same transaction. */
export async function apply(ctx: View, p: Plan, proposal: string) {
  const check = await review(ctx, p);
  const db = ctx.app.db, at = now(), revision = newId("tv"), id = p.record?.slice(7) ?? newId("te");
  if (p.record) {
    const changed = await run(db, "update topic_subjects set revision=?,updated_at=? where id=? and revision=? and enabled=1",
      revision, at, id, check.subjectVersion!);
    if (!changed.changes) throw new HttpError(409, "另一份提议已经生效，请重新核对");
  } else {
    await run(db, `insert into topic_subjects(id,space_id,personal_by,family,identity_hash,identity_key,revision,enabled,created_at,updated_at)
      values(?,?,?,?,?,?,?,1,?,?)`, id, p.space, p.scope === "personal" ? ctx.viewer : "", p.family, check.identityHash,
      check.identityKey, revision, at, at);
  }
  for (const [i, c] of p.changes.entries()) {
    const f = check.proposed[i].field;
    await run(db, `insert into topic_facts(id,subject_id,field_id,semantic,value_type,multiple,source_id,proof,value_hash,
        from_at,until_at,replaces,recorded_at,actor_id,proposal_id) values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      newId("tf"), id, f.id, semantic(f), f.type, f.many ? 1 : 0, c.proof ? sourceOf(c.proof.ref)! : null,
      c.proof ? stableJson(c.proof) : null, c.hash ?? null, p.from, p.until ?? null, stableJson(c.replaces), at, ctx.viewer, proposal);
  }
  await audit(ctx.app, ctx.viewer, "topic.record", id, { proposal, revision, topic: p.topic, space: p.space, fields: p.changes.map(c => c.field) });
  return "record:" + id + "@" + revision;
}

export async function undo(ctx: View, p: Plan, proposal: string, ref: string) {
  const [id, base] = ref.slice(7).split("@");
  const row = await subject(ctx, id, p.family, p.scope === "personal");
  const db = ctx.app.db, at = now(), revision = newId("tv");
  if (row.revision !== base || !await one(db, "select id from topic_facts where subject_id=? and proposal_id=? and undone_at is null", id, proposal))
    throw new HttpError(409, "这件物品或关系已有新记录，请按当前版本单独更正");
  const changed = await run(db,
    `update topic_subjects set revision=?,updated_at=?,enabled=?,identity_hash=? where id=? and revision=? and enabled=1`,
    revision, at, p.record ? 1 : 0, p.record ? row.identity_hash : row.id, id, base);
  if (!changed.changes) throw new HttpError(409, "记录已变化，请重新核对");
  await run(db, "update topic_facts set undone_at=?,undone_by=? where proposal_id=? and subject_id=? and undone_at is null",
    at, ctx.viewer, proposal, id);
  await audit(ctx.app, ctx.viewer, "topic.record.undo", id, { proposal, revision, topic: p.topic, space: p.space });
}
