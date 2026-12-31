import { all, one } from "../../../core/db.ts";
import { HttpError, json, now } from "../../../core/util.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { missingObject, type FieldValue, type ObjectInput, type ObjectReader, type ObjectRecord, type ObjectResult } from "../../../kernel/modules/context-objects.ts";
import { check, type View } from "../access.ts";
import { identityOf, valueType, type Spec } from "./types.ts";
import { mark, reread, sourceOf, type Proof, type Value } from "./evidence.ts";

export type Subject = {
  id: string; space_id: string; personal_by: string; family: string; identity_hash: string; identity_key: string;
  revision: string; enabled: number; created_at: string; updated_at: string;
};
export type Fact = {
  id: string; subject_id: string; field_id: string; semantic: string; value_type: Spec["type"]; multiple: number;
  source_id: string | null; proof: string | null; value_hash: string | null; from_at: string; until_at: string | null;
  replaces: string; recorded_at: string; actor_id: string; proposal_id: string; undone_at: string | null;
};

export async function subject(ctx: View, id: string, family: string, personal: boolean) {
  await check(ctx, personal ? "personal" : "space");
  const row = await one<Subject>(ctx.app.db, `select * from topic_subjects where id=? and space_id=? and personal_by=? and family=? and enabled=1`,
    id, ctx.space, personal ? ctx.viewer : "", family);
  if (!row) throw new HttpError(404, "没有可读的补充记录");
  return row;
}

type Clock = { effectiveAt?: string; knownAt?: string };
const iso = (s: string) => new Date(s).toISOString();
export async function asOf(ctx: View, s: Subject, when: Clock = {}) {
  const current = now();
  const known = when.knownAt ? iso(when.knownAt) : current;
  const effective = when.effectiveAt ? iso(when.effectiveAt) : current;
  if (known > current) throw new HttpError(400, "无法预知将来收到的记录");
  const facts = await all<Fact>(ctx.app.db,
    `select * from topic_facts where subject_id=? and recorded_at<=? and (undone_at is null or undone_at>?)
      and from_at<=? and (until_at is null or until_at>?) order by recorded_at,id`, s.id, known, known, effective, effective);
  // Even if a later receipt becomes unreadable, it cannot make a superseded conclusion true again.
  const displaced = new Set(facts.flatMap(f => json<string[]>(f.replaces, [])));
  const rows = facts.filter(f => f.proof && !displaced.has(f.id));
  const visible: { f: Fact; evidence: string; value: Value }[] = [];
  const unavailable = new Set<string>();
  for (const f of rows) {
    const proof = json<Proof | null>(f.proof!, null);
    if (!proof || !f.source_id || f.source_id !== sourceOf(proof.ref)) { unavailable.add(f.semantic); continue; }
    const value = await reread(ctx, proof, f.value_type, !!s.personal_by);
    if (value === undefined || mark(value) !== f.value_hash) { unavailable.add(f.semantic); continue; }
    visible.push({ f, value, evidence: proof.ref });
  }
  if (!visible.some(v => v.f.semantic === s.identity_key && typeof v.value === "string" && identityOf(v.value) === s.identity_hash)) return;
  const values: FieldValue[] = [], ref = "record:" + s.id;
  for (const { f, value, evidence } of visible) {
    const conflicts = !f.multiple && visible.some(x => x.f.semantic === f.semantic && x.value !== value);
    values.push({ field: valueType(f.value_type), value, evidence, key: f.semantic + ":" + f.id,
      state: conflicts ? "conflict" : "recorded", asOf: f.from_at, until: f.until_at ?? undefined, confirmedBy: f.actor_id,
      recordedAt: f.recorded_at });
  }
  const record: ObjectRecord = {
    ref, spaceId: s.space_id, updatedAt: facts.at(-1)?.recorded_at ?? s.created_at,
    revision: mark([s.revision, values]), values, partial: unavailable.size > 0,
  };
  return { record, visible, unavailable };
}

async function read(input: ObjectInput): Promise<ObjectResult> {
  const { app, readers, spaces, query, personal } = input;
  if (!query.where.ref?.startsWith("record:") || !query.key || !contextActive("sources") || spaces?.length !== 1) return missingObject();
  const ctx: View = { app, space: spaces[0], viewer: readers[0], readers, private: !!personal };
  const s = await subject(ctx, query.where.ref.slice(7), query.key, !!personal).catch(e => {
    if (!(e instanceof HttpError && [403, 404].includes(e.status))) throw e;
  });
  if (!s) return missingObject();
  const result = await asOf(ctx, s, query);
  return result ? { status: "found", records: [result.record] } : missingObject();
}

export const recordReader: ObjectReader = { read, history: read };

/** An identifier must still be readable before an entity can affect a list or its continuation. */
export async function recordRefs(ctx: View, family: string, personal: boolean, requested?: string[]) {
  if (!contextActive("sources")) return [];
  const rows = await all<{ id: string; source_id: string; identity_hash: string; proof: string }>(ctx.app.db,
    `select s.id,f.source_id,s.identity_hash,f.proof from topic_subjects s join topic_facts f
      on f.subject_id=s.id and f.semantic=s.identity_key
      where s.enabled=1 and s.space_id=? and s.personal_by=? and s.family=? and f.proof is not null and f.undone_at is null
      order by s.id,f.id`, ctx.space, personal ? ctx.viewer : "", family);
  const ids = new Set<string>();
  for (const r of rows) {
    const ref = "record:" + r.id;
    if (ids.has(ref) || requested && !requested.includes(ref)) continue;
    const proof = json<Proof | null>(r.proof, null);
    if (!proof || sourceOf(proof.ref) !== r.source_id) continue;
    const identity = await reread(ctx, proof, "text", personal);
    if (typeof identity === "string" && identityOf(identity) === r.identity_hash) ids.add(ref);
    if (!requested && ids.size > 500) break;
  }
  return [...ids];
}
