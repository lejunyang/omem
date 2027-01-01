/** 一个空间的提纲走到哪一步了：从页面、栏目文件、提议和规划、写作运行里看出来，不另外记。 */
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { findSpace } from "../../../core/spaces.ts";
import { HttpError } from "../../../core/util.ts";
import type { ProposalState } from "../../../kernel/proposals/types.ts";
import { OUTLINE_KIND, type OutlineChange } from "./schema.ts";
import { listSections } from "./sections.ts";

/** 既没有提纲也没有页面。 */
export const isNewWiki = async (app: App, spaceId: string) => !await one(app.db, "select 1 from pages where space_id = ? limit 1", spaceId) && !listSections(app, spaceId).length;

export const OPEN = new Set<ProposalState>(["draft", "pending", "processing"]);
const TURNED_DOWN = new Set<ProposalState>(["rejected", "withdrawn"]);

/** 这个空间最近的一份提纲提议。 */
export const lastOutline = async (app: App, spaceId: string) => (await all<{ id: string; state: ProposalState; change: string; created_at: string }>(app.db,
  "select id, state, change, created_at from proposals where kind = ? order by created_at desc", OUTLINE_KIND)).find(r => (JSON.parse(r.change) as OutlineChange).spaceId === spaceId);

/** 一个空间同时只有一份待决定的提纲提议。 */
export async function requireNoOpenOutline(app: App, spaceId: string) {
  const last = await lastOutline(app, spaceId);
  if (last && OPEN.has(last.state)) throw new HttpError(409, "这个空间已经有一份目录提纲提议等着决定，先采纳或不采纳那一份");
}

/** 写样张的运行，新的在前。 */
export const sampleWrites = async (app: App, spaceId: string) => (await all<{ created_at: string; status: string; input: string }>(app.db,
  "select created_at, status, input from runs where kind = 'wiki-write' and space_id = ? and input like ? order by created_at desc", spaceId, '%"sample"%')).filter(r => JSON.parse(r.input).sample);

/**
 * 有提纲、一页都没有、也没有栏目定了样张（套用了现成模板的空间）：第一次规划每个栏目先只写一页。
 * 目录说明页不算页，规划角色会在规划时直接写它；样张正在写时不用再写。
 */
export async function needsSamples(app: App, spaceId: string) {
  const sections = listSections(app, spaceId);
  return sections.length > 0 && !sections.some(s => s.sample)
    && !await one(app.db, "select 1 from pages where space_id = ? and kind <> 'index' and slug <> 'index' and slug not like '%/index' limit 1", spaceId)
    && !(await sampleWrites(app, spaceId)).some(r => r.status === "queued" || r.status === "running");
}

/** 样张排上了，人还没让照着写其余的。人主动点规划（包括在样张的提问里选继续）之后就不算了。 */
export async function samplesPending(app: App, spaceId: string) {
  const sections = listSections(app, spaceId);
  if (!sections.length || sections.some(s => s.sample)) return false;
  const last = (await sampleWrites(app, spaceId))[0];
  return !!last && !(await all<{ input: string }>(app.db, "select input from runs where kind = 'wiki-plan' and space_id = ? and created_at > ?", spaceId, last.created_at)).some(r => {
    const input = JSON.parse(r.input);
    return !input.auto && input.autoWrite !== false;
  });
}

/** 自动规划这时不要动这个空间：样张还没写或者还没得到确认；新空间的提纲还没决定，或者被拒绝了。 */
export async function outlineHeld(app: App, spaceId: string) {
  if (await needsSamples(app, spaceId) || await samplesPending(app, spaceId)) return true;
  if (!await isNewWiki(app, spaceId)) return false;
  const last = await lastOutline(app, spaceId);
  return !!last && (OPEN.has(last.state) || TURNED_DOWN.has(last.state));
}

/** 沉淀的页面提名在等什么。 */
export const PAGE_WAITS = { draft: "等这个空间的目录提纲", decide: "等目录提纲定下来", samples: "等样张写好、看过" };

/** 沉淀的页面提名要不要先等着；空的就是照常写。关了自动整理的空间不起提纲，人拒绝了提纲的也照常写。 */
export async function pagesWait(app: App, spaceId: string): Promise<keyof typeof PAGE_WAITS | null> {
  if ((await findSpace(app, spaceId))?.settings.autoOrganize === false) return null;
  if (await needsSamples(app, spaceId) || await samplesPending(app, spaceId)) return "samples";
  if (!await isNewWiki(app, spaceId)) return null;
  const last = await lastOutline(app, spaceId);
  return last && TURNED_DOWN.has(last.state) ? null : last && OPEN.has(last.state) ? "decide" : "draft";
}
