import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { dbBackend, one, run, tx } from "../../../core/db.ts";
import { newId } from "../../../core/util.ts";
import { checkPersonalRuleOwnership, type TrustedPersonalRuleActor } from "./ownership.ts";

const draftInput = z.strictObject({
  name: z.string().trim().min(1).max(120),
  description: z.string().max(4000),
});
const ruleId = z.string().trim().min(1).max(160);
const revision = z.number().int().min(1).max(2147483646);
const intent = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("create"), draft: draftInput }),
  z.strictObject({ op: z.literal("read"), ruleId }),
  z.strictObject({ op: z.literal("update"), ruleId, revision, draft: draftInput }),
  z.strictObject({ op: z.literal("delete"), ruleId, revision }),
]);

export type PersonalRuleDraft = { id: string; name: string; description: string; revision: number };
export type PersonalRuleDraftResult =
  | { outcome: "ok"; draft: PersonalRuleDraft }
  | { outcome: "deleted" | "invalid" | "not-found" | "blocked" | "conflict" };

/** Only the authenticated host names the signed-in user. There is no implicit host account,
 * payload identity, cached allowed credential, or production grant/registration for this trial. */
export function personalRuleDraft(
  app: App, authenticated: Readonly<{ userId: string }> | null, request: unknown,
): PersonalRuleDraftResult {
  const userId = authenticated?.userId;
  if (typeof userId !== "string" || !userId || userId !== userId.trim()) return { outcome: "blocked" };
  const parsed = intent.safeParse(request);
  if (!parsed.success) return { outcome: "invalid" };
  const change = parsed.data;
  const postgres = dbBackend(app.db) === "postgres";
  return tx(app.db, () => {
    // SQLite's BEGIN IMMEDIATE serializes against writes. PostgreSQL locks both authorization rows
    // through commit, not just against other users of this store. Lock account before local grant.
    const active = postgres
      ? one(app.db, "select id from users where id=? and kind='person' and status='active' and disabled_at is null for share", userId)
      : one(app.db, "select id from users where id=? and kind='person' and status='active' and disabled_at is null", userId);
    if (!active) return { outcome: "blocked" };
    const allowed = postgres
      ? one(app.db, "select personal_owner_id from personal_rule_storage_grants where personal_owner_id=? and allowed=1 for share", userId)
      : one(app.db, "select personal_owner_id from personal_rule_storage_grants where personal_owner_id=? and allowed=1", userId);
    if (!allowed) return { outcome: "blocked" };
    const actor: TrustedPersonalRuleActor = { userId, manageOwnRules: "allowed" };
    const ownership = checkPersonalRuleOwnership(app, actor, change.op === "create"
      ? { op: change.op } : { op: change.op, ruleId: change.ruleId }, ({ ruleId, ownerId }) =>
      one<{ id: string; personal_owner_id: string }>(app.db,
        "select id,personal_owner_id from personal_rule_drafts where id=? and personal_owner_id=?", ruleId, ownerId));
    if (change.op === "create" && ownership.outcome === "create") {
      const draft = { id: newId("prule"), ...change.draft, revision: 1 };
      run(app.db, "insert into personal_rule_drafts(id,personal_owner_id,name,description,revision) values(?,?,?,?,?)",
        draft.id, ownership.ownership.personal_owner_id, draft.name, draft.description, draft.revision);
      return { outcome: "ok", draft };
    }
    if (ownership.outcome === "invalid" || ownership.outcome === "blocked" || ownership.outcome === "not-found")
      return { outcome: ownership.outcome };
    if (!("selector" in ownership)) return { outcome: "blocked" };
    const { ruleId, ownerId } = ownership.selector;
    if (change.op === "read") {
      const draft = one<PersonalRuleDraft>(app.db,
        "select id,name,description,revision from personal_rule_drafts where id=? and personal_owner_id=?", ruleId, ownerId);
      return draft ? { outcome: "ok", draft } : { outcome: "not-found" };
    }
    if (change.op === "update") {
      const modified = run(app.db,
        "update personal_rule_drafts set name=?,description=?,revision=revision+1 where id=? and personal_owner_id=? and revision=?",
        change.draft.name, change.draft.description, ruleId, ownerId, change.revision);
      if (Number(modified.changes) !== 1) return { outcome: "conflict" };
      return { outcome: "ok", draft: { id: ruleId, ...change.draft, revision: change.revision + 1 } };
    }
    if (change.op === "delete") {
      const gone = run(app.db, "delete from personal_rule_drafts where id=? and personal_owner_id=? and revision=?",
        ruleId, ownerId, change.revision);
      return Number(gone.changes) === 1 ? { outcome: "deleted" } : { outcome: "conflict" };
    }
    return { outcome: "blocked" };
  }, { mode: postgres ? "deferred" : "immediate" });
}
