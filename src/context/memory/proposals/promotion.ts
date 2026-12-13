import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { HttpError, sha256, stableJson } from "../../../core/util.ts";
import { spaceHome } from "../../../kernel/identity/context-ownership.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { keptHere } from "../../../kernel/identity/visibility.ts";
import type { Proposal } from "../../../kernel/proposals/types.ts";
import { checkMemory, formatProblems } from "../quality.ts";
import { getMemory, type Memory } from "../store.ts";

const text = z.string().trim().min(1);
const body = z.object({ kind: z.enum(["fact", "agreement", "experience", "person", "decision"]),
  subject: text, content: text, sourceRefs: z.array(text).max(20).default([]) }).strict();
export const memoryPromotionSchema = z.object({ source: z.string().regex(/^mem:[\w-]+$/),
  to: z.object({ level: z.literal("space"), spaceId: text }).strict(),
  content: body.extend({ excerpt: z.object({ start: z.number().int().min(0), end: z.number().int().positive() }).strict(),
    draft: z.boolean().default(false) }).strict(), note: z.string().optional() }).strict();
export const memoryPromotionChange = z.object({ body, sourceId: text, sourceVersion: text, targetSpaceId: text,
  target: z.object({ id: text, version: text, content: z.string() }).nullable(),
  excerpt: z.object({ start: z.number().int().min(0), end: z.number().int().positive() }) }).strict();

/** Content and lifecycle form the version; review bookkeeping does not change the agreed text. */
export function memoryVersion(m: Memory) {
  return sha256(stableJson({ id: m.id, spaceId: m.spaceId, kind: m.kind, subject: m.subject, content: m.content,
    status: m.status, validFrom: m.validFrom, validTo: m.validTo, supersededBy: m.supersededBy, updatedAt: m.updatedAt }));
}

export function promotionSource(app: App, id: string, userId: string) {
  const spaceId = one<{ space_id: string }>(app.db, "select space_id from memories where id=?", id)?.space_id;
  const home = spaceId ? spaceHome(app, spaceId) : null;
  if (!spaceId || home?.level !== "personal" || home.userId !== userId || !can(app, userId, "memories.view", spaceId))
    throw new HttpError(403, "只能提出自己个人空间里的记忆");
  const source = getMemory(app, id);
  if (source.status !== "active") throw new HttpError(409, "源记忆已被更正或撤回，请重新提出晋升");
  return source;
}

export function promotionTarget(app: App, spaceId: string, subject: string) {
  if (spaceHome(app, spaceId)?.level !== "space") throw new HttpError(400, "记忆晋升的目标须为团队空间");
  // The existing space/status index bounds the query; two rows suffice to detect an ambiguous topic.
  const rows = all<{ id: string }>(app.db, `select id from memories where space_id=? and status='active'
    and subject=? and user_id is null and agent is null order by id limit 2`, spaceId, subject);
  if (rows.length > 1) throw new HttpError(409, "目标空间有多条同主题记忆，请先在空间内整理再提出晋升");
  return rows.length ? getMemory(app, rows[0].id) : null;
}

export function publishedExcerpt(source: Memory, range: { start: number; end: number }) {
  if (range.start >= range.end || range.end > source.content.length) throw new HttpError(400, "公开摘录范围须落在源记忆正文内");
  const text = source.content.slice(range.start, range.end);
  if (!text.trim()) throw new HttpError(400, "公开摘录不能为空");
  return { ref: `mem:${source.id}`, version: memoryVersion(source), text };
}

/** Every other reference must be ordinary shared evidence in the destination, readable by its readers. */
function checkEvidence(app: App, spaceId: string, refs: string[]) {
  for (const ref of new Set(refs)) {
    const match = /^(src|mem):([\w-]+)(?:#L\d+(?:-L\d+)?)?$/.exec(ref);
    if (!match) throw new HttpError(422, "团队版依据须为目标空间可读的 src: 或 mem: 引用");
    const [, kind, id] = match;
    if (kind === "src") {
      const source = one<{ space_id: string; deleted_at: string | null }>(app.db,
        "select space_id,deleted_at from sources where id=?", id);
      if (source?.space_id === spaceId && !source.deleted_at && !keptHere(app, id)) continue;
    } else {
      const memory = one<{ space_id: string; user_id: string | null; agent: string | null }>(app.db,
        "select space_id,user_id,agent from memories where id=?", id);
      if (memory?.space_id === spaceId && memory.user_id === null && memory.agent === null) continue;
    }
    throw new HttpError(422, "团队版引用了目标空间读者不能读的依据，请改用目标空间公开材料");
  }
}

export function checkedPromotion(app: App, p: Proposal) {
  const change = memoryPromotionChange.parse(p.change);
  if (p.from.level !== "personal" || p.to?.level !== "space" || p.to.spaceId !== change.targetSpaceId)
    throw new HttpError(400, "记忆只支持个人到已确认团队空间的晋升");
  const source = promotionSource(app, change.sourceId, p.from.userId);
  if (source.spaceId !== p.from.spaceId || memoryVersion(source) !== change.sourceVersion)
    throw new HttpError(409, "源记忆版本已变化，请重新提出晋升");
  if (source.kind === "preference" && change.body.kind !== "agreement" && change.body.kind !== "experience")
    throw new HttpError(422, "个人偏好须改写为团队约定或经验（agreement/experience）");
  if (source.kind !== "preference" && change.body.kind !== source.kind)
    throw new HttpError(422, `团队版须保持源记忆种类（${source.kind}）`);
  const target = promotionTarget(app, p.to.spaceId, change.body.subject);
  if (target?.id !== change.target?.id || (target && memoryVersion(target) !== change.target?.version))
    throw new HttpError(409, "目标同主题记忆已变化，请重新提出晋升");
  if (stableJson(p.evidence.published) !== stableJson([publishedExcerpt(source, change.excerpt)]))
    throw new HttpError(409, "公开摘录与源记忆版本不一致，请重新提出晋升");
  const inline = [...`${change.body.subject}\n${change.body.content}`.matchAll(/(?:src|mem):[\w-]+(?:#L\d+(?:-L\d+)?)?/g)].map(m => m[0]);
  const links = [...`${change.body.subject}\n${change.body.content}`.matchAll(/msg:[\w-]+|\[\[[^\]]+\]\]/g)].map(m => m[0]);
  checkEvidence(app, p.to.spaceId, [...change.body.sourceRefs, ...inline, ...links]);
  const sourceRefs = [...new Set([`mem:${source.id}`, ...change.body.sourceRefs])];
  const problems = checkMemory(app, { ...change.body, spaceId: p.to.spaceId, sourceRefs, replacing: target?.id, requireSource: true });
  if (problems.length) throw new HttpError(422, formatProblems(problems));
  return { change, sourceRefs, target };
}
