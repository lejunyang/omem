import type { App } from "../../../core/app.ts";
import { dbBackend, one } from "../../../core/db.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import type { DraftSession } from "./project-access.ts";

export type Principal = { userId: string; userBorn: string };
export type Project = { spaceId: string; spaceBorn: string };
export type Scope = Principal & Project;
export type OwnedItem = { id: string; created_at: string; updated_at: string; status: string };

export function projectPrincipal(app: App, userId: string, auth?: DraftSession | null): Principal | null {
  const pg = dbBackend(app.db) === "postgres";
  const row = pg
    ? one<{ created_at: string }>(app.db, "select created_at from users where id=? and kind='person' and status='active' and disabled_at is null and role in ('owner','admin','member') for share", userId)
    : one<{ created_at: string }>(app.db, "select created_at from users where id=? and kind='person' and status='active' and disabled_at is null and role in ('owner','admin','member')", userId);
  if (!row) return null;
  if (auth !== undefined) {
    if (!auth || auth.userId !== userId || auth.via !== "session" || auth.restricted !== false || !auth.sessionHash) return null;
    const session = pg
      ? one<{ expires_at: string }>(app.db, "select expires_at from auth_sessions where id_hash=? and user_id=? and restricted=0 for share", auth.sessionHash, userId)
      : one<{ expires_at: string }>(app.db, "select expires_at from auth_sessions where id_hash=? and user_id=? and restricted=0", auth.sessionHash, userId);
    if (!session || !(Date.parse(session.expires_at) > Date.now())) return null;
  }
  return { userId, userBorn: row.created_at };
}

export function liveProject(app: App, userId: string, spaceId: string, manager = false): Project | null {
  const pg = dbBackend(app.db) === "postgres";
  const seat = pg
    ? one<{ role: string; created_at: string }>(app.db, "select m.role,s.created_at from space_members m join spaces s on s.id=m.space_id where m.user_id=? and m.space_id=? and s.kind='project' and m.role in ('manager','editor','contributor','reader') for share", userId, spaceId)
    : one<{ role: string; created_at: string }>(app.db, "select m.role,s.created_at from space_members m join spaces s on s.id=m.space_id where m.user_id=? and m.space_id=? and s.kind='project' and m.role in ('manager','editor','contributor','reader')", userId, spaceId);
  if (!seat || (manager && seat.role !== "manager") || !can(app, userId, manager ? "space.manage" : "space.read", spaceId)) return null;
  return { spaceId, spaceBorn: seat.created_at };
}

/** Exact owner/space and visible non-candidate. No fallback to project collaborator or administrator. */
export function lockedOwnedItem(app: App, scope: Scope, itemId: string): OwnedItem | undefined {
  const item = dbBackend(app.db) === "postgres"
    ? one<OwnedItem>(app.db, "select id,created_at,updated_at,status from items where id=? and space_id=? and user_id=? and status<>'candidate' for share", itemId, scope.spaceId, scope.userId)
    : one<OwnedItem>(app.db, "select id,created_at,updated_at,status from items where id=? and space_id=? and user_id=? and status<>'candidate'", itemId, scope.spaceId, scope.userId);
  return item && can(app, scope.userId, "items.view", { spaceId: scope.spaceId, userId: scope.userId, status: item.status }) ? item : undefined;
}
