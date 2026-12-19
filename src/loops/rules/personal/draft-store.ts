import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all, dbBackend, one, run, tx } from "../../../core/db.ts";
import { newId } from "../../../core/util.ts";
import { projectDraftAccess, type DraftSession } from "./project-access.ts";
import { checkPersonalRuleOwnership, type TrustedPersonalRuleActor } from "./ownership.ts";

const draftInput = z.strictObject({
  name: z.string().trim().min(1).max(120),
  description: z.string().max(4000),
});
const ruleId = z.string().trim().min(1).max(160);
const revision = z.number().int().min(1).max(2147483646);
const intent = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("list"), after: ruleId.optional(), limit: z.number().int().min(1).max(50).default(25) }),
  z.strictObject({ op: z.literal("create"), draft: draftInput }),
  z.strictObject({ op: z.literal("read"), ruleId }),
  z.strictObject({ op: z.literal("update"), ruleId, revision, draft: draftInput }),
  z.strictObject({ op: z.literal("delete"), ruleId, revision }),
]);

export type PersonalRuleDraft = { id: string; name: string; description: string; revision: number };
export type PersonalRuleDraftResult =
  | { outcome: "ok"; draft: PersonalRuleDraft }
  | { outcome: "listed"; drafts: PersonalRuleDraft[]; next: string | null }
  | { outcome: "deleted" | "invalid" | "not-found" | "blocked" | "conflict" };

/** Only the authenticated host names the signed-in user. There is no implicit host account,
 * payload identity, cached allowed credential, or production grant/registration for this trial. */
export function personalRuleDraft(
  app: App, authenticated: Readonly<{ userId: string }> | null, request: unknown,
): PersonalRuleDraftResult {
  return store(app, authenticated?.userId, null, request);
}

/** Unregistered B2 management seam. Feed the server-resolved auth, never JSON/body/headers.
 * Project is a requested scope, not a permission; there is no implicit/local principal or account. */
export function personalProjectDraft(
  app: App, auth: DraftSession | null, projectId: string, request: unknown,
): PersonalRuleDraftResult {
  if (auth?.via !== "session" || auth.restricted !== false || typeof auth.sessionHash !== "string"
    || !/^[a-f0-9]{64}$/.test(auth.sessionHash) || typeof projectId !== "string" || !projectId
    || projectId.length > 160 || projectId.trim() !== projectId) return { outcome: "blocked" };
  return store(app, auth.userId, { id: projectId, sessionHash: auth.sessionHash }, request);
}

function store(app: App, userId: string | undefined, project: { id: string; sessionHash: string } | null,
  request: unknown): PersonalRuleDraftResult {
  const scope = project?.id ?? ""; // The earlier unscoped trial can never see project drafts.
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
    if (project && !projectDraftAccess(app, userId, project.id, project.sessionHash)) return { outcome: "blocked" };
    if (change.op === "list") {
      if (!project) return { outcome: "blocked" };
      const rows = all<PersonalRuleDraft>(app.db,
        "select id,name,description,revision from personal_rule_drafts where personal_owner_id=? and scope_space_id=? and id>? order by id limit ?",
        userId, scope, change.after ?? "", change.limit + 1);
      const drafts = rows.slice(0, change.limit);
      return { outcome: "listed", drafts, next: rows.length > change.limit ? drafts[drafts.length - 1].id : null };
    }
    const actor: TrustedPersonalRuleActor = { userId, manageOwnRules: "allowed" };
    const ownership = checkPersonalRuleOwnership(app, actor, change.op === "create"
      ? { op: change.op } : { op: change.op, ruleId: change.ruleId }, ({ ruleId, ownerId }) =>
      one<{ id: string; personal_owner_id: string }>(app.db,
        "select id,personal_owner_id from personal_rule_drafts where id=? and personal_owner_id=? and scope_space_id=?", ruleId, ownerId, scope));
    if (change.op === "create" && ownership.outcome === "create") {
      const draft = { id: newId("prule"), ...change.draft, revision: 1 };
      run(app.db, "insert into personal_rule_drafts(id,personal_owner_id,scope_space_id,name,description,revision) values(?,?,?,?,?,?)",
        draft.id, ownership.ownership.personal_owner_id, scope, draft.name, draft.description, draft.revision);
      return { outcome: "ok", draft };
    }
    if (ownership.outcome === "invalid" || ownership.outcome === "blocked" || ownership.outcome === "not-found")
      return { outcome: ownership.outcome };
    if (!("selector" in ownership)) return { outcome: "blocked" };
    const { ruleId, ownerId } = ownership.selector;
    if (change.op === "read") {
      const draft = one<PersonalRuleDraft>(app.db,
        "select id,name,description,revision from personal_rule_drafts where id=? and personal_owner_id=? and scope_space_id=?", ruleId, ownerId, scope);
      return draft ? { outcome: "ok", draft } : { outcome: "not-found" };
    }
    if (change.op === "update") {
      const modified = run(app.db,
        "update personal_rule_drafts set name=?,description=?,revision=revision+1 where id=? and personal_owner_id=? and scope_space_id=? and revision=?",
        change.draft.name, change.draft.description, ruleId, ownerId, scope, change.revision);
      if (Number(modified.changes) !== 1) return { outcome: "conflict" };
      return { outcome: "ok", draft: { id: ruleId, ...change.draft, revision: change.revision + 1 } };
    }
    if (change.op === "delete") {
      const gone = run(app.db, "delete from personal_rule_drafts where id=? and personal_owner_id=? and scope_space_id=? and revision=?",
        ruleId, ownerId, scope, change.revision);
      return Number(gone.changes) === 1 ? { outcome: "deleted" } : { outcome: "conflict" };
    }
    return { outcome: "blocked" };
  }, { mode: postgres ? "deferred" : "immediate" });
}
