import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { scopeFor } from "../../core/users.ts";
import type { SpaceKind } from "../../core/spaces.ts";

export type ContextLevel = "personal" | "space" | "library";
const inSpace = ["personal", "space"] as const;
const allLevels = ["personal", "space", "library"] as const;

/** Where a copy lives. Being the author, the subject, or the account used
 * for a run does not confer ownership of the context it reads or produces. */
export const contextLevels = {
  source: inSpace,
  chat: inSpace,
  page: inSpace,
  metric: inSpace,
  profileFact: inSpace, // all cited sources must be readable
  memory: inSpace,
  item: inSpace,
  workLine: inSpace,
  ask: allLevels,
  flowStage: inSpace,
  requirement: inSpace,
  skill: allLevels,
  agentSpec: ["library"], // the default working space is not a separate copy
  rule: allLevels, // a person's own: rules.user_id, outside any space (loops/rules/members/personal.ts)
  case: inSpace,
  codeLesson: ["space"],
} as const satisfies Record<string, readonly ContextLevel[]>;

export type ContextKind = keyof typeof contextLevels;

type Home = {
  personal: { level: "personal"; userId: string };
  space: { level: "space"; spaceId: string };
  library: { level: "library" };
};
export type ContextHome<K extends ContextKind> = Home[typeof contextLevels[K][number]];

/** A space id, including one that looks like a personal id, is never a user id.
 * The stored owner is authoritative. A worktree is a checkout, not a team. */
export async function spaceHome(app: App, id: string) {
  const s = await one<{ kind: SpaceKind; owner_id: string; parent_id: string | null }>(
    app.db, "select kind,owner_id,parent_id from spaces where id=?", id);
  if (!s || s.kind === "worktree") return null;
  if (s.kind === "personal") return { level: "personal", userId: s.owner_id } as const;
  return { level: "space", spaceId: id, parentId: s.parent_id } as const;
}

/** Only a declared level can be the home of a new copy. A missing or
 * unsupported location must never silently promote the copy to the library. */
export async function spaceContext<K extends ContextKind>(app: App, kind: K, spaceId: string) {
  const home = await spaceHome(app, spaceId);
  const allowed: readonly ContextLevel[] = contextLevels[kind];
  if (!home || !allowed.includes(home.level)) return null;
  return home as ContextHome<K> & typeof home;
}

/** A personal summary uses the user's own space and shared work, even on a single-admin
 * installation where that person can open other people's personal spaces for maintenance. */
export async function personalContextSpaces(app: App, userId: string) {
  const ids = (await all<{ id: string }>(app.db, "select id from spaces where kind <> 'personal' or owner_id = ?", userId)).map(s => s.id);
  return await scopeFor(app, userId, ids) ?? ids;
}

/** Same attribution as ownerMoves: synthetic instructions, wakes and other speakers are not
 * the conversation owner's words. Used with aliases m (messages) and c (conversations). */
export const OWNER_WORDS = `m.role='user' and coalesce(json_extract(m.meta,'$.userId'),'owner')=c.user_id
  and json_extract(m.meta,'$.speaker') is null and json_extract(m.meta,'$.asker') is null and json_extract(m.meta,'$.wake') is null
  and json_extract(m.meta,'$.command') is null and json_extract(m.meta,'$.agentReport') is null and json_extract(m.meta,'$.codeResult') is null and json_extract(m.meta,'$.itemStepApproval') is null
  and json_extract(m.meta,'$.fromAsk') is null and json_extract(m.meta,'$.submission') is null`;

/** Only the speaker's own words may authorize an edit or count as their correction. */
export async function conversationUserMessages(app: App, userId: string, conversationId: string,
  pick: { id: string } | { since: string; before: string; limit: number },
) {
  const at = "id" in pick ? "m.id=?" : "m.created_at>=? and m.created_at<?";
  const args = "id" in pick ? [pick.id, 1] : [pick.since, pick.before, pick.limit];
  return all<{ id: string; text: string; created_at: string }>(app.db,
    `select m.id, m.text, m.created_at from messages m join conversations c on c.id=m.conversation_id
      where c.user_id=? and m.conversation_id=? and ${at} and ${OWNER_WORDS} order by m.created_at limit ?`,
    userId, conversationId, ...args);
}

export async function recentUserMessages(app: App, userId: string, since: string, limit: number) {
  return all<{ id: string; conversation_id: string; text: string; created_at: string }>(
    app.db,
    `select m.id, m.conversation_id, m.text, m.created_at from messages m join conversations c on c.id=m.conversation_id
       where c.user_id=? and ${OWNER_WORDS} and m.created_at > ? order by m.created_at desc limit ?`,
    userId, since, limit,
  );
}
