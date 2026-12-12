import type { MemberAction } from "../../../auth/member-management.ts";
import type { Capability } from "../../../auth/capabilities.ts";
import type { GlobalPerm, SpacePerm } from "../../../auth/permissions.ts";

/**
 * What each API route needs (docs/v2/multi-user.md, “在哪里检查”), checked in one place after the
 * body is parsed. Keyed by the route as registered (`GET /api/wiki/:space`). `test/route-perms.test.ts`
 * requires every /api route to be listed; one that is not is the owner's only.
 *
 * - `public`: no login (logging in itself, a share link, tool routes with a run's own token).
 * - `self`: anyone logged in and approved; the handler keeps to their own data and readable spaces.
 * - `owner`: the owner only (the owner's own learning, the start page).
 * - `{ g }`: a global permission.
 * - `{ member }`: a member-management action, optionally against the account or invite in :id.
 * - `{ s, at }`: a permission in the space found at `at`: `p.id` / `q.space` / `b.space` (route
 *   param, query, body) or through what the id names: `src:p.id` (a source), `mem:p.id` (a memory),
 *   `note:p.id` (a note on a source).
 * - `{ run }`: the run in `:id` must be one the user may read (permissions.ts canReadRun).
 */
export type RouteRule = "handler" | "public" | "self" | "owner" | { cap: Capability; at: string; assignee?: true } | { member: MemberAction; target?: boolean } | { g: GlobalPerm } | { s: SpacePerm; at: string; visible?: Capability } | { run: "read" };

export const g = (perm: GlobalPerm): RouteRule => ({ g: perm });
export const s = (perm: SpacePerm, at: string): RouteRule => ({ s: perm, at });
export const cap = (cap: Capability, at = "global"): RouteRule => ({ cap, at });
/** A flow stage route the person the stage is handed to may also call (loops/flows/people.ts holdsStage). */
export const STAGE_HOLDER: RouteRule = { cap: "flows.operate", at: "item:p.id", assignee: true };
export const RUN: RouteRule = { run: "read" };
export const AGENTS = g("agents.manage");
export const SETTINGS = g("settings.manage");
export const CODE = g("code.delegate");
export const USERS = g("users.manage");
