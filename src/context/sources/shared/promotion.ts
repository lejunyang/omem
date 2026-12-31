import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";
import { spaceHome } from "../../../kernel/identity/context-ownership.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { checkLibraryLanding } from "../../../kernel/proposals/library-target.ts";
import type { Proposal } from "../../../kernel/proposals/types.ts";
import { canonicalSourceId } from "../links/duplicates.ts";
import { passage, sharing } from "../filter/passage.ts";
import { getSource, type Source } from "../store.ts";
import { nothingOn } from "../../../kernel/identity/capture/filters.ts";
import { personalSpaceOwner } from "../../../kernel/identity/space-jobs.ts";
import { checkReshare, perReaderCopy } from "./access.ts";

/** What sharing a material means, said when the confirmation is missing. */
export const CONTINUOUS_REQUIRED = "分享材料要明确确认“持续共享整份原件”（content.continuous: true）：" +
  "条目指向同一份原件，不复制正文；原件之后追加或改动的内容也会跟着对目标空间可见，直到你收回分享。" +
  "只想分享其中一段，请改写成团队版的 Wiki 页或记忆再提。";

const text = z.string().trim().min(1);
export const sourceShareSchema = z.object({ source: z.string().regex(/^src:[\w-]+$/),
  // A team space for one's own personal material; the library for an entry in a team space (its original's owner must have allowed it).
  to: z.discriminatedUnion("level", [z.object({ level: z.literal("space"), spaceId: text }).strict(),
    z.object({ level: z.literal("library") }).strict()]),
  // A missing content still gets the confirmation's explanation.
  content: z.preprocess(v => v ?? {}, z.object({ continuous: z.literal(true, { error: CONTINUOUS_REQUIRED }),
    reshare: z.enum(["space", "library"]).default("space"), draft: z.boolean().default(false) }).strict()),
  note: z.string().optional() }).strict();
/**
 * The confirmed share: the whole original, kept current; `reshare` is how far the owner lets it go on.
 * A share to the library names the team-space entry it goes on from (`viaEntry`); it goes no further.
 */
export const sourceShareChange = z.object({ sourceId: text, targetSpaceId: text, continuous: z.literal(true),
  reshare: z.enum(["space", "library"]), title: z.string(), kind: z.string(), viaEntry: text.optional() }).strict();

/** Only the original's owner shares it: it is in their own personal space, and not a per-reader copy. */
export async function shareSource(app: App, id: string, userId: string): Promise<Source> {
  let s: Source;
  try { s = await getSource(app, await canonicalSourceId(app, id)); } catch { throw new HttpError(403, "只能分享自己个人空间里的材料"); }
  const home = await spaceHome(app, s.spaceId);
  if (home?.level !== "personal" || home.userId !== userId || !await can(app, userId, "sources.view", s.spaceId))
    throw new HttpError(403, "只能分享自己个人空间里的材料");
  if (s.deletedAt) throw new HttpError(409, "原件已删除，不能分享");
  if (perReaderCopy(s)) throw new HttpError(422, "这份材料带着你在飞书里看到的其他文件内容（按用户权限采集），不能分享给团队");
  return s;
}

/**
 * An entry gives the original as it is. Where something is covered or held back on the way to that space, it gets a
 * processed copy (../filter/share.ts), so no entry is made.
 */
async function givesOriginal(app: App, s: Source, spaceId: string) {
  const at = await nothingOn(app) ? null : passage(app, s, { moment: "share", userId: await personalSpaceOwner(app, s.spaceId), spaceId, team: true });
  if (at && (await sharing(app, at))?.splits) throw new HttpError(422, "往这个空间去的材料要先处理（打码等），分享条目给的是原文，不能这样分享。在材料页把它移到那个空间：那边拿到的是处理过的副本，原文还在你这里");
}

export async function shareTarget(app: App, userId: string, spaceId: string, source: Source) {
  if ((await spaceHome(app, spaceId))?.level !== "space") throw new HttpError(400, "材料分享的目标须为团队空间");
  if (!await can(app, userId, "sources.view", spaceId)) throw new HttpError(403, "请选择你能读的目标空间");
  await givesOriginal(app, source, spaceId);
}

/**
 * Sharing an entry onward to the library: the entry's space manager proposes it, and only when the
 * original's owner allowed the library when sharing (access.ts `checkReshare`). The library entry is the
 * owner's, as the space entry is: the owner can take it back on the entry itself.
 */
export async function reshareSource(app: App, entryId: string, userId: string) {
  const { originalId, entry } = await checkReshare(app, userId, entryId, { level: "library" });
  if ((await spaceHome(app, entry.spaceId))?.level !== "space") throw new HttpError(400, "全库只接受团队空间里的条目");
  return { source: await getSource(app, originalId), entry, ownerId: entry.createdBy };
}

/**
 * The record still describes a share that may be made: its owner's own material to a team space, or
 * (space → library) the same entry, still allowed onward by the owner, from a space its proposer still manages.
 */
export async function checkedShare(app: App, p: Proposal) {
  const change = sourceShareChange.parse(p.change);
  if (p.from.level === "space" && p.to?.level === "library") {
    await checkLibraryLanding(app, change.targetSpaceId);
    if (!change.viaEntry || !p.origin.userId) throw new HttpError(400, "提到全库的材料要经团队空间里的条目");
    const { source, entry, ownerId } = await reshareSource(app, change.viaEntry, p.origin.userId);
    if (entry.spaceId !== p.from.spaceId || source.id !== await canonicalSourceId(app, change.sourceId))
      throw new HttpError(409, "条目已经不在原来的空间或指向别的原件，请重新提出");
    return { change, source, ownerId };
  }
  if (p.from.level !== "personal" || p.to?.level !== "space" || p.to.spaceId !== change.targetSpaceId)
    throw new HttpError(400, "材料只支持从个人空间分享到团队空间、从团队空间的条目再分享到全库");
  const at = (await one<{ space_id: string }>(app.db, "select space_id from sources where id=?", await canonicalSourceId(app, change.sourceId)))?.space_id;
  if (at !== p.from.spaceId) throw new HttpError(409, "原件已挪出个人空间或已清除，请重新提出分享");
  const source = await shareSource(app, change.sourceId, p.from.userId);
  if ((await spaceHome(app, p.to.spaceId))?.level !== "space") throw new HttpError(409, "目标已不是团队空间，请重新提出分享");
  await givesOriginal(app, source, p.to.spaceId);
  return { change, source, ownerId: p.from.userId };
}
