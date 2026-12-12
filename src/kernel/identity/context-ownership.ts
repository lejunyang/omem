import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import type { SpaceKind } from "../../core/spaces.ts";

export type ContextLevel = "personal" | "space" | "library";
const inSpace = ["personal", "space"] as const;
const all = ["personal", "space", "library"] as const;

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
  ask: all,
  flowStage: inSpace,
  requirement: inSpace,
  skill: all,
  agentSpec: ["library"], // the default working space is not a separate copy
  rule: ["space", "library"], // running for a member does not give them a personal rule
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
export function spaceHome(app: App, id: string) {
  const s = one<{ kind: SpaceKind; owner_id: string; parent_id: string | null }>(
    app.db, "select kind,owner_id,parent_id from spaces where id=?", id);
  if (!s || s.kind === "worktree") return null;
  if (s.kind === "personal") return { level: "personal", userId: s.owner_id } as const;
  return { level: "space", spaceId: id, parentId: s.parent_id } as const;
}

/** Only a declared level can be the home of a new copy. A missing or
 * unsupported location must never silently promote the copy to the library. */
export function spaceContext<K extends ContextKind>(app: App, kind: K, spaceId: string) {
  const home = spaceHome(app, spaceId);
  const allowed: readonly ContextLevel[] = contextLevels[kind];
  if (!home || !allowed.includes(home.level)) return null;
  return home as ContextHome<K> & typeof home;
}
