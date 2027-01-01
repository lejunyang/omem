/** 整理者按本轮编号交回判断。编号只在本轮有效，不能自行指定其他空间或页。 */
import { existsSync } from "node:fs";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";
import { fieldKinds } from "../outline/field-list.ts";
import { checkSectionWrite } from "../outline/inspection.ts";
import { sectionIdSchema } from "../outline/schema.ts";
import { evidenceText } from "../pages/links.ts";
import { needsCaseKind } from "../pages/kind.ts";
import { checkedPage } from "../pages/move-files.ts";
import { checkSlug, pageFile, shelvedFile } from "../pages/storage.ts";
import { batchKey, type Batch, ORGANIZE_BATCH } from "./batches.ts";
import { directoryClass, type Inspection, trimFolder } from "./inspect.ts";

const ids = z.array(z.int().min(1).max(ORGANIZE_BATCH)).min(1).max(ORGANIZE_BATCH);
const reason = z.string().trim().min(1).max(320);
const chunk = z.string().trim().min(1).max(160);
export const planSchema = z.strictObject({
  batch: z.string().describe("本轮清单上的批次码"),
  groups: z.array(z.strictObject({
    pages: ids, section: sectionIdSchema,
    folder: z.string().trim().max(300).optional().describe("栏目下的相对主题目录，省略则直接放在栏目下"),
    name: chunk.optional().describe("仅一页要改文件名或消除冲突时填，不含目录或扩展名"),
    reason,
  })).max(ORGANIZE_BATCH).default([]),
  keep: z.array(z.strictObject({ pages: ids, reason })).max(ORGANIZE_BATCH).default([])
    .describe("保留原位置的页，按原因分组。拿不准的说明缺什么"),
});
export type DirectoryPlan = z.output<typeof planSchema>;
export type Placement = { from: string; to: string; section: string; revision: string; guide?: boolean };
export function currentBatch(scan: Inspection, batch: Batch) {
  if (batch.outline !== scan.outline) throw new HttpError(409, "提纲已变化，请按最新提纲重新整理");
  const pages = new Map(scan.all.map(p => [p.slug, p]));
  return batch.pages.map(({ slug, hash }) => {
    const p = pages.get(slug);
    if (!p || p.hash !== hash) throw new HttpError(409, "本批页面已经改变或不可见，请重新检查");
    return p;
  });
}
const invalid = (text: string): never => { throw new HttpError(400, text); };
const path = (name: string, folder: boolean) => {
  if ((!folder && name.includes("/")) || name !== checkSlug(name) || name.split("/").some(p =>
    p === "index" || Buffer.byteLength(p + ".md") > 255))
    invalid(`不合适的${folder ? "目录" : "文件名"}：${name}`);
  return name;
};

export async function reservedForMerge(app: App, space: string) {
  const locked = new Set<string>();
  const rows = await all<{ change: string }>(app.db,
    "select change from proposals where kind='wiki.promote' and state in ('draft','pending','processing')");
  for (const row of rows) {
    const change = JSON.parse(row.change);
    if (change?.action !== "merge" || !change.combined || change.spaceId !== space) continue;
    locked.add(change.keep);
    locked.add(change.merge);
  }
  return locked;
}

export async function resolvePlan(app: App, scan: Inspection, batch: Batch, plan: DirectoryPlan,
  userId: string, protectedPages: string[] = []) {
  const locked = await reservedForMerge(app, scan.space);
  if (plan.batch !== batchKey(batch)) throw new HttpError(409, "请使用本轮的批次码");
  const entries = currentBatch(scan, batch), taken = new Set<number>(), planned = new Map<string, number>();
  const pick = (n: number) => {
    const p = entries[n - 1];
    if (!p || taken.has(n)) invalid(`第 ${n} 页${p ? "列了两次" : "不在本轮清单里"}`);
    taken.add(n);
    return p;
  };
  const aliases = new Set((await all<{ alias: string }>(app.db, "select alias from page_aliases where space_id=?", scan.space)).map(r => r.alias));
  const live = new Set((await all<{ slug: string }>(app.db, "select slug from pages where space_id=?", scan.space)).map(p => p.slug));
  const parents = new Set<string>();
  const rememberParents = (slug: string, n?: number) => {
    const parts = slug.split("/");
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join("/");
      if (n && (live.has(parent) || planned.has(parent))) invalid(`第 ${n} 页的目标目录中已有同名页面，请换一个目录`);
      parents.add(parent);
    }
  };
  for (const slug of live) rememberParents(slug);
  const moves: Placement[] = [], targets = new Map<string, string>();
  for (const group of plan.groups) {
    const s = scan.byId.get(group.section);
    if (!s) throw new HttpError(400, `没有栏目 ${group.section}`);
    if (group.name && group.pages.length !== 1) invalid("同一组里有多页时不能指定单独的文件名");
    const root = trimFolder(s.folder), sub = group.folder?.trim() || "";
    const dir = sub ? root + "/" + path(sub, true) : root;
    if (sub && (sub === root || sub.startsWith(root + "/"))) invalid(`folder 只填 ${root}/ 后的部分`);
    if (!scan.under(dir)?.has(s.id)) invalid(`${dir}/ 有更具体的子栏目，改用对应子栏目`);
    for (const n of group.pages) {
      const p = pick(n);
      if (p.guide && (group.pages.length > 1 || group.name && p.kind !== "index")) invalid("导读单列一组，未标可独立命名的导读不写 name");
      const name = group.name ? path(group.name, false) : p.guide ? "index" : p.slug.slice(p.slug.lastIndexOf("/") + 1);
      const to = checkSlug(dir + "/" + name);
      if (to === p.slug && (p.guide || s.id === p.section)) { targets.set(p.slug, to); continue; }
      if (locked.has(p.slug) || protectedPages.includes(p.slug)) invalid(`第 ${n} 页已有整合稿，请放入 keep`);
      if (!p.guide && (p.example ? s.kind !== "case" : !fieldKinds.includes(s.kind)))
        invalid(`第 ${n} 页须归入${p.example ? "案例" : "普通知识"}栏目`);
      const kind = p.example && needsCaseKind(scan.space, p.slug, to, p.kind) ? "case" : p.kind;
      if (!p.guide && directoryClass(scan.space, to, kind) !== (p.example ? "case" : "article"))
        invalid(`第 ${n} 页改变了页面类别，请保留原类别`);
      if (to !== p.slug && (live.has(to) || aliases.has(to) || parents.has(to) ||
        existsSync(pageFile(app, scan.space, to)) || existsSync(shelvedFile(app, scan.space, to))))
        invalid(`第 ${n} 页的目标已占用，请保留主题子目录或给该页单独取名`);
      if (planned.has(to)) invalid(`第 ${n} 与 ${planned.get(to)} 页目标相同，请分别取名或分子目录`);
      rememberParents(to, n);
      planned.set(to, n);
      if (!p.guide && s.id !== p.section && s.mappings?.some(m => m.mode !== "hint")) {
        const file = checkedPage(app, scan.space, p.slug, p.hash);
        await checkSectionWrite(app, scan.space, p.slug, p.kind, s.id, await evidenceText(app, file.body), undefined, userId);
      }
      moves.push({ from: p.slug, to, section: s.id, revision: p.hash, ...(p.guide && { guide: true }) });
      targets.set(p.slug, to);
    }
  }
  for (const group of plan.keep) for (const n of group.pages) {
    const p = pick(n);
    targets.set(p.slug, p.slug);
  }
  const missing = entries.flatMap((_, i) => taken.has(i + 1) ? [] : [i + 1]);
  if (missing.length) invalid("这些编号还没有去向，请在同一份计划中补齐：" + missing.join("、"));
  return { moves, targets, locked };
}
