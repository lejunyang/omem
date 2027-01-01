import type { App } from "../../../core/app.ts";
import { capabilityAccess } from "../../../kernel/identity/capabilities.ts";
import { spacePredicate } from "../../../kernel/identity/permissions.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { DEF_DIR } from "../../metrics/definitions.ts";
import { publishedDefinition } from "../../wiki/records/indexed.ts";

/** 只在浏览材料时去重。原件继续供旧引用、工具查找、事项和规则使用。 */
export async function wikiDefinitions(app: App, user: string, space?: string, kind?: string) {
  if (kind && kind !== "work" || !contextActive("pages") || !contextActive("definitions") || !contextActive("sources")) return;
  const access = await capabilityAccess(app, user, space);
  const spaces = access.spaces.filter(s => s.kind !== "worktree" &&
    access.source("wiki.view", s.id) && access.source("metrics.view", s.id) && access.source("sources.view", s.id));
  if (!spaces.length) return;
  const scope = spacePredicate(spaces.map(s => s.id));
  // 与 sources_definitions 的部分索引条件保持一致。受限口径仍按原件权限列出。
  return { sql: `kind = 'work' and deleted_at is null and uri like 'work/${DEF_DIR}/%' and visibility = 'space' and ${scope.sql} and ${publishedDefinition}`, params: scope.params };
}
