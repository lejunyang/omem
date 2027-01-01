import type { App } from "../../../core/app.ts";
import { seqFilter } from "../../../core/seq.ts";
import { relatedSpaces } from "../../../core/spaces.ts";
import { activeUser, listUsers } from "../../../core/users.ts";
import { spaceHome } from "../../../kernel/identity/context-ownership.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { keptHere } from "../../../kernel/identity/visibility.ts";
import { sourceForReaders } from "../../shared/addresses/resolve.ts";

/** 关联关系只限候选。目标和原件都要在本次允许的范围内，授权仍按原件逐人检查。 */
export async function definitionSpaces(app: App, home: string, limit?: readonly string[] | null) {
  if (limit && !limit.includes(home)) return [];
  if (limit?.length === 1 || (await spaceHome(app, home))?.level !== "space") return [home];
  const others = (await relatedSpaces(app, home)).filter(s =>
    s.kind !== "personal" && s.kind !== "worktree" && (!limit || limit.includes(s.space)));
  return [home, ...others.map(s => s.space)];
}

/** 旧材料入口仍能读到口径，所以授权要覆盖 Wiki 和材料两边的用户。 */
export async function definitionAudience(app: App, home: string, readers: readonly string[]) {
  const users = await seqFilter(await listUsers(app), async u => activeUser(u) &&
    (await can(app, u.id, "wiki.view", home) || await can(app, u.id, "sources.view", home)));
  return [...new Set([...readers, ...users.map(u => u.id)])];
}

/** 一次写入或读取内复用受众和范围，不跨轮缓存关联、授权或材料状态。 */
export function relatedEvidence(app: App, home: string, readers: readonly string[], limit: readonly string[] | null | undefined, writing: boolean) {
  let spaces: string[] | undefined, audience: readonly string[] | undefined;
  return async (id: string, space: string) => {
    if (!readers.length || space === home) return false;
    spaces ??= await definitionSpaces(app, home, limit);
    if (!spaces.includes(space) || await keptHere(app, id)) return false;
    audience ??= writing ? await definitionAudience(app, home, readers) : readers;
    const found = await sourceForReaders(app, id, audience, [space]);
    return found?.original.id === id && found.original.visibility === "space";
  };
}
