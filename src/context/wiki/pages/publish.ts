import type { App } from "../../../core/app.ts";
import { findSpace } from "../../../core/spaces.ts";
import { HttpError } from "../../../core/util.ts";
import { requirePerm } from "../../../kernel/identity/permissions.ts";
import { runReadScope, runUser } from "../../../kernel/identity/run-subjects.ts";
import { refsVisible } from "../../sources/findings.ts";
import { isRestricted } from "../../../kernel/identity/visibility.ts";
import { requireOpenClass } from "../../../kernel/modules/context-classes.ts";
import { entryCite } from "../../sources/shared/cites.ts";
import { liveId } from "../../../kernel/peers/live-citations.ts";
import { oldLinks } from "../planning/old-evidence.ts";
import { oldKey } from "../planning/old-links.ts";
import { citeIssues } from "../checks.ts";
import { sectionOf } from "../outline/planning.ts";
import type { Draft } from "../verify.ts";
import { pageConflict } from "./revision.ts";
import { checkNewPageLinks } from "./links.ts";
import { extractCites, readPage, resolveSourceRef, writePage } from "./storage.ts";

/** Nothing from the writer or checker grants the right to publish several turns later. */
export async function publishDraft(app: App, input: {
  userId: string; runId: string; spaceId: string; slug: string; readSpaces: string[]; draft: Draft; rounds: number; open: number;
}) {
  const { userId, runId, spaceId, slug, draft, rounds, open } = input;
  if (draft.slug !== slug || draft.base === undefined) throw pageConflict();
  if (await runUser(app, runId) !== userId) throw new HttpError(403, "草稿的写入身份已变化");
  await requirePerm(app, userId, "wiki.write", spaceId);
  requireOpenClass("pages", { slug, kind: draft.kind }, "发布草稿");
  const spaces = await runReadScope(app, runId, input.readSpaces);
  const shared = (await findSpace(app, spaceId))?.kind !== "personal";
  const existed = draft.base !== null;
  const prior = existed ? await readPage(app, spaceId, slug) : undefined;
  await checkNewPageLinks(app, { space: spaceId, slug }, draft.body, prior?.body, userId, spaces);
  const old = prior && await oldLinks(app, runId, userId, prior, [userId], spaces);
  const issues = await citeIssues(app, spaceId, draft.body, { userId, spaces, old, strictScope: true });
  if (issues.length) throw new HttpError(409, "草稿的引用已失效或无法核对，请重新核对材料后提交");
  for (const ref of new Set(extractCites(draft.body).filter(c => !old?.has(oldKey(c))).map(c => c.ref))) {
    if (liveId(ref) || await entryCite(app, ref)) continue;
    const source = await resolveSourceRef(app, spaceId, ref);
    if (!source || !await refsVisible(app, userId, [`src:${source.id}`], spaces) || (shared && await isRestricted(app, source.id)))
      throw new HttpError(409, "草稿的依据已不可读或不能在这个空间共享，请重读材料");
  }
  const previous = prior?.meta;
  sectionOf(app, { spaceId, slug, kind: draft.kind, asked: draft.section, before: previous?.section, beforeKind: previous?.kind, existed, run: null });
  const page = await writePage(app, spaceId, slug, {
    meta: { title: draft.title, summary: draft.summary, kind: draft.kind, section: draft.section, asks: draft.asks }, body: draft.body,
  }, {
    base: draft.base, userId, spaces, old, edited: draft.edited, replaceAsks: draft.replaceAsks, actor: "agent", runId,
    message: `agent: ${existed ? "update" : "create"} ${spaceId}/${slug}${draft.reason ? " — " + draft.reason : ""} (run ${runId}, 核对 ${rounds} 轮${open ? `，${open} 条未解决` : ""})`,
  });
  return { page, existed };
}
