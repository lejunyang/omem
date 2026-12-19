import type { App } from "../../../core/app.ts";
import { dbBackend, one } from "../../../core/db.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import type { RequestAuth } from "../../../kernel/identity/http.ts";

export type DraftSession = Readonly<Pick<RequestAuth, "via" | "userId" | "restricted" | "sessionHash">>;

/** Called only inside the store's write transaction, after locking the active account & trial grant.
 * Trial accepts only built-in member accounts, directly seated on the project with an immutable
 * built-in read role. No inherited, guest, wildcard, anonymous local or borrowed credential grant.
 * Deleting/restricting the session or removing/changing the seat must serialize with this operation. */
export function projectDraftAccess(app: App, userId: string, spaceId: string, sessionHash: string): boolean {
  const pg = dbBackend(app.db) === "postgres";
  const session = pg
    ? one<{ expires_at: string }>(app.db, "select expires_at from auth_sessions where id_hash=? and user_id=? and restricted=0 for share", sessionHash, userId)
    : one<{ expires_at: string }>(app.db, "select expires_at from auth_sessions where id_hash=? and user_id=? and restricted=0", sessionHash, userId);
  if (!session) return false;
  // The outer transaction already locked this user's row. An explicit grant cannot promote a guest.
  if (!one(app.db, "select id from users where id=? and role in ('owner','admin','member')", userId)) return false;
  const seat = pg
    ? one(app.db, "select m.user_id from space_members m join spaces s on s.id=m.space_id where m.user_id=? and m.space_id=? and s.kind='project' and m.role in ('manager','editor','contributor','reader') for share", userId, spaceId)
    : one(app.db, "select m.user_id from space_members m join spaces s on s.id=m.space_id where m.user_id=? and m.space_id=? and s.kind='project' and m.role in ('manager','editor','contributor','reader')", userId, spaceId);
  return !!seat && can(app, userId, "space.read", spaceId) && Date.parse(session.expires_at) > Date.now();
}
