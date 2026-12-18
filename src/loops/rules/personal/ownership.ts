import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";

export type RuleOwnership =
  | { kind: "legacy" }
  | { kind: "personal"; ownerId: string }
  | { kind: "unknown" };

const id = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v === v.trim();

/** Read an explicit storage projection, not an old Rule DTO, creator or space.
 * Only a selected SQL NULL is legacy. An omitted or malformed field stays unknown. */
export function storedRuleOwnership(row: unknown): RuleOwnership {
  if (!row || typeof row !== "object" || !Object.hasOwn(row, "personal_owner_id")) return { kind: "unknown" };
  const owner = (row as { personal_owner_id: unknown }).personal_owner_id;
  if (owner === null) return { kind: "legacy" };
  return id(owner) ? { kind: "personal", ownerId: owner } : { kind: "unknown" };
}

/** Supplied by an authenticated host after the capability check, never decoded from rule input.
 * No route, capability grant, migration or production runtime consumes this contract yet. */
export type TrustedPersonalRuleActor = Readonly<{ userId: string; manageOwnRules: "allowed" | "denied" | "unknown" }>;

type ExistingOperation = "read" | "update" | "delete";
type OwnerSelector = Readonly<{ ruleId: string; ownerId: string }>;
type OwnerRow = Readonly<{ id: string; personal_owner_id?: unknown }>;
type LookupOwnedRule = (selector: OwnerSelector) => OwnerRow | null | undefined;

export type PersonalRuleOwnershipCheck =
  | { outcome: "invalid" | "blocked" | "not-found" }
  | { outcome: "create"; ownership: { personal_owner_id: string } }
  | { outcome: ExistingOperation; selector: OwnerSelector };

/** Read-only boundary for a future personal store. Creation uses the authenticated user only;
 * edits get a composite selector, never a replacement owner. The store must use that selector
 * again for the actual read/update/delete and never write personal_owner_id on update.
 * These checks do not grant a lease; keep fresh authorization and the final write together. */
export function checkPersonalRuleOwnership(
  app: App,
  actor: TrustedPersonalRuleActor | null,
  request: unknown,
  findOwnedRule: LookupOwnedRule,
): PersonalRuleOwnershipCheck {
  if (!actor || actor.manageOwnRules !== "allowed" || !id(actor.userId)
    || !one(app.db, "select 1 from users where id=? and kind='person' and status='active' and disabled_at is null", actor.userId)) {
    return { outcome: "blocked" };
  }
  if (!request || typeof request !== "object" || Array.isArray(request)) return { outcome: "invalid" };
  const fields = Reflect.ownKeys(request);
  const data = request as { op?: unknown; ruleId?: unknown };
  if (data.op === "create") {
    if (fields.length !== 1 || fields[0] !== "op") return { outcome: "invalid" };
    return { outcome: "create", ownership: { personal_owner_id: actor.userId } };
  }
  const { op, ruleId } = data;
  if ((op !== "read" && op !== "update" && op !== "delete") || !id(ruleId)
    || fields.length !== 2 || !fields.includes("op") || !fields.includes("ruleId")) return { outcome: "invalid" };
  const selector = Object.freeze({ ruleId, ownerId: actor.userId });
  const row = findOwnedRule(selector);
  const ownership = storedRuleOwnership(row);
  // Treat a missing row, a different owner's row, a legacy row and an incomplete projection alike.
  if (row?.id !== selector.ruleId || ownership.kind !== "personal" || ownership.ownerId !== selector.ownerId)
    return { outcome: "not-found" };
  return { outcome: op, selector };
}
