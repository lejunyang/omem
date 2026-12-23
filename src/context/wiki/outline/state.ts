/** 一个空间的提纲走到哪一步了：从页面、栏目文件、提议和规划运行里看出来，不另外记。 */
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";
import type { ProposalState } from "../../../kernel/proposals/types.ts";
import { OUTLINE_KIND, type OutlineChange } from "./schema.ts";
import { listSections } from "./sections.ts";

/** 既没有提纲也没有页面。 */
export const isNewWiki = (app: App, spaceId: string) => !one(app.db, "select 1 from pages where space_id = ? limit 1", spaceId) && !listSections(app, spaceId).length;

const OPEN = new Set<ProposalState>(["draft", "pending", "processing"]);

/** 这个空间最近的一份提纲提议。 */
function lastOutline(app: App, spaceId: string) {
  for (const r of all<{ state: ProposalState; change: string; decided_at: string | null }>(app.db, "select state, change, decided_at from proposals where kind = ? order by created_at desc", OUTLINE_KIND)) {
    const change = JSON.parse(r.change) as OutlineChange;
    if (change.spaceId === spaceId) return { state: r.state, change, decidedAt: r.decided_at };
  }
}

/** 一个空间同时只有一份待决定的提纲提议。 */
export function requireNoOpenOutline(app: App, spaceId: string) {
  const last = lastOutline(app, spaceId);
  if (last && OPEN.has(last.state)) throw new HttpError(409, "这个空间已经有一份收录提纲提议等着决定，先采纳或不采纳那一份");
}

/**
 * 自动规划这时不要动这个空间：新空间的提纲还没决定或者被拒绝了；或者提纲采纳了、样张写了，人还没让接着写。
 * 人主动点规划（包括在样张的提问里选继续）之后照常。
 */
export function outlineHeld(app: App, spaceId: string) {
  const last = lastOutline(app, spaceId);
  if (!last) return false;
  if (last.state === "applied") return last.change.sections.some(s => s.pages.length) && !all<{ input: string }>(app.db,
    "select input from runs where kind = 'wiki-plan' and space_id = ? and created_at > ?", spaceId, last.decidedAt).some(r => !JSON.parse(r.input).auto);
  return (OPEN.has(last.state) || last.state === "rejected" || last.state === "withdrawn") && isNewWiki(app, spaceId);
}
