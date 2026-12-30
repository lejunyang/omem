import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { HttpError, sha256, stableJson } from "../../../core/util.ts";
import { spaceHome } from "../../../kernel/identity/context-ownership.ts";
import { keptHere, sourceVisible } from "../../../kernel/identity/visibility.ts";
import { checkLibraryLanding } from "../../../kernel/proposals/library-target.ts";
import type { Proposal } from "../../../kernel/proposals/types.ts";
import { getSource, sourceText, type Source } from "../../sources/store.ts";
import { deletedWorkWrites, workGuard, workUri, type WorkMeta } from "../../sources/work.ts";
import { verifyIdentity } from "../identity.ts";
import { isDefinitionPath, identityMatches, parseDefinition } from "../definitions.ts";

const text = z.string().trim().min(1);
const range = z.object({ start: z.number().int().min(0), end: z.number().int().positive() }).strict();
const body = z.object({ path: text, text: z.string().min(1).max(400_000).transform(s => s.replace(/\r\n?/g, "\n").trimEnd()),
  sourceRefs: z.array(text).max(20).default([]) }).strict();
const guard = z.object({ id: text, hash: text, writes: z.number().int().min(0) }).strict();
export const metricPromotionSchema = z.object({ source: z.string().regex(/^src:[\w-]+$/),
  // A team space, or the library (space → library only: personal definitions go to a team space first).
  to: z.discriminatedUnion("level", [z.object({ level: z.literal("space"), spaceId: text }).strict(),
    z.object({ level: z.literal("library") }).strict()]),
  content: body.extend({ excerpt: range, draft: z.boolean().default(false) }).strict(), note: z.string().optional() }).strict();
export const metricPromotionChange = z.object({ body, sourceId: text, sourceVersion: text, targetSpaceId: text, excerpt: range, deletedWrites: z.number().int().nonnegative().optional(),
  target: guard.extend({ path: text, title: z.string(), text: z.string() }).nullable() }).strict();

/** Freeze the source's body revision and location; its metadata stays private. */
export function metricVersion(source: Source) {
  return sha256(stableJson({ id: source.id, spaceId: source.spaceId, uri: source.uri, kind: source.kind,
    hash: source.hash, writes: (source.meta as WorkMeta).writes ?? 0, deletedAt: source.deletedAt }));
}

export async function promotionSource(app: App, id: string, userId: string) {
  const row = await one<{ space_id: string }>(app.db, "select space_id from sources where id=?", id);
  const home = row ? await spaceHome(app, row.space_id) : null;
  if (home?.level !== "personal" || home.userId !== userId || await sourceVisible(app, userId, id) !== true)
    throw new HttpError(403, "只能提出自己个人空间里可读的口径定义");
  const source = await getSource(app, id);
  if (source.deletedAt) throw new HttpError(409, "源口径已删除，请重新提出晋升");
  if (source.kind !== "work" || !isDefinitionPath(source.uri)) throw new HttpError(400, "源须为工作文件中的口径定义");
  return source;
}

/**
 * For space → library: a definition in a team space the proposer may read in full. A restricted one, or
 * one under the Feishu check, stays where it is: its copy in the library would be open to every member.
 */
export async function spaceSource(app: App, id: string, userId: string) {
  const row = await one<{ space_id: string }>(app.db, "select space_id from sources where id=?", id);
  const home = row ? await spaceHome(app, row.space_id) : null;
  if (home?.level !== "space" || await sourceVisible(app, userId, id) !== true)
    throw new HttpError(403, "全库只接受你能读的团队空间里的口径定义；个人的口径请先提到团队空间");
  const source = await getSource(app, id);
  if (source.deletedAt) throw new HttpError(409, "源口径已删除，请重新提出晋升");
  if (source.kind !== "work" || !isDefinitionPath(source.uri)) throw new HttpError(400, "源须为工作文件中的口径定义");
  if (await keptHere(app, id)) throw new HttpError(422, "源口径受限或要按飞书权限读，不能提到全体成员都能读的全库");
  return source;
}

/** Use both the source's names and the confirmed team's names, so renaming cannot bypass a merge. */
export async function promotionTarget(app: App, spaceId: string, source: Source, body: { path: string; text: string }) {
  if ((await spaceHome(app, spaceId))?.level !== "space") throw new HttpError(400, "口径晋升的目标须为团队空间");
  const prior = parseDefinition(source.uri, await sourceText(app, source.id)), head = parseDefinition(body.path, body.text);
  verifyIdentity(head, prior);
  if (prior.table && !prior.table.name) throw new HttpError(409, "源表口径还没有唯一的完整表名，请先在原处核实");
  const targets = await identityMatches(app, spaceId, [{ path: source.uri, head: prior }, { path: body.path, head }]);
  if (targets.length > 1) throw new HttpError(409, "对象或别名撞上多份目标口径，请先在目标空间整理成一份");
  if (targets[0] && await keptHere(app, targets[0].id)) throw new HttpError(422, "目标口径受限，请先在目标空间确认公开范围再合入");
  return targets[0] ?? null;
}

export async function publishedExcerpt(app: App, source: Source, range: { start: number; end: number }) {
  const content = await sourceText(app, source.id);
  if (range.start >= range.end || range.end > content.length) throw new HttpError(400, "公开摘录范围须落在源口径正文内");
  const text = content.slice(range.start, range.end);
  if (!text.trim()) throw new HttpError(400, "公开摘录不能为空");
  return { ref: `src:${source.id}`, version: metricVersion(source), text };
}

/** Same destination evidence rule as memory promotion: space membership never widens a restricted original. */
async function checkEvidence(app: App, spaceId: string, refs: string[]) {
  for (const ref of new Set(refs)) {
    const match = /^(src|mem):([\w-]+)(?:#L\d+(?:-L\d+)?)?$/.exec(ref);
    if (!match) throw new HttpError(422, "团队版依据须为目标空间可读的 src: 或 mem: 引用");
    const [, kind, id] = match;
    if (kind === "src") {
      const source = await one<{ space_id: string; deleted_at: string | null }>(app.db,
        "select space_id,deleted_at from sources where id=?", id);
      if (source?.space_id === spaceId && !source.deleted_at && !await keptHere(app, id)) continue;
    } else {
      const memory = await one<{ space_id: string; user_id: string | null; agent: string | null }>(app.db,
        "select space_id,user_id,agent from memories where id=?", id);
      if (memory?.space_id === spaceId && memory.user_id === null && memory.agent === null) continue;
    }
    throw new HttpError(422, "团队版引用了目标空间读者不能读的依据，请改用目标空间公开材料");
  }
}

/** The record's source as it is now: personal → team space, or team space → library (the proposer must still read it). */
async function currentSource(app: App, p: Proposal, change: z.infer<typeof metricPromotionChange>) {
  if (p.from.level === "personal" && p.to?.level === "space" && p.to.spaceId === change.targetSpaceId)
    return promotionSource(app, change.sourceId, p.from.userId);
  if (p.from.level === "space" && p.to?.level === "library") {
    await checkLibraryLanding(app, change.targetSpaceId);
    if (!p.origin.userId) throw new HttpError(403, "提到全库的提议要有提议人");
    return spaceSource(app, change.sourceId, p.origin.userId);
  }
  throw new HttpError(400, "口径只支持个人到团队空间、团队空间到全库的晋升");
}

export async function checkedPromotion(app: App, p: Proposal) {
  const change = metricPromotionChange.parse(p.change);
  const source = await currentSource(app, p, change);
  if (p.from.level === "library" || source.spaceId !== p.from.spaceId || metricVersion(source) !== change.sourceVersion)
    throw new HttpError(409, "源口径正文或位置已变化，请重新提出晋升");
  const uri = workUri(change.body.path);
  if (!isDefinitionPath(uri)) throw new HttpError(400, "团队版须写到数据/口径下");
  const target = await promotionTarget(app, change.targetSpaceId, source, change.body);
  if (!target && await deletedWorkWrites(app, change.targetSpaceId, change.body.path) !== (change.deletedWrites ?? 0))
    throw new HttpError(409, "目标口径在提议后被删除，请重新核实");
  if (target?.id !== change.target?.id || (target && stableJson(await workGuard(app, target.id)) !== stableJson({
    id: change.target!.id, hash: change.target!.hash, writes: change.target!.writes })))
    throw new HttpError(409, "目标同对象口径正文已变化，请重新提出晋升");
  if (target && target.path !== change.body.path) throw new HttpError(409, `这个对象已有口径：${target.path}，请提交合入那一份的完整正文`);
  if (stableJson(p.evidence.published) !== stableJson([await publishedExcerpt(app, source, change.excerpt)]))
    throw new HttpError(409, "公开摘录与源口径版本不一致，请重新提出晋升");
  const inline = [...`${change.body.path}\n${change.body.text}`.matchAll(/(?:src|mem):[\w-]+(?:#L\d+(?:-L\d+)?)?|msg:[\w-]+|\[\[[^\]]+\]\]/g)].map(m => m[0]);
  await checkEvidence(app, change.targetSpaceId, [...change.body.sourceRefs, ...inline]);
  return { change, source, target };
}
