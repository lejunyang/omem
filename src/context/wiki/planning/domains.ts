/** 业务名和边界由规划者从材料中归纳。已有归属、可读对象和调查计数以本次权限为准。 */
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { getSpace, relatedSpaces } from "../../../core/spaces.ts";
import { HttpError, json, truncate } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { planningBranchDetails, planningBranches, type PlanningBranch } from "./branches.ts";

export const branchId = z.string().regex(/^[a-f0-9]{12}$/, "使用材料目录返回的 under");
export const branchSelection = z.array(branchId).max(12, "一次至多调查 12 个分支");
const name = z.string().trim().min(1).max(90);
export const domainSchema = z.object({
  name: name.describe("从用户任务归纳的业务或专题，同一业务跨多个材料分支只交一项"),
  aliases: z.array(name).max(16).default([]).describe("简称、旧名和常用说法"),
  scope: z.string().trim().min(1).max(600).describe("服务对象、核心流程、收录和排除范围，及判断依据"),
  owner: z.string().trim().min(1).max(200).optional().describe("维护主文的现有空间编号。默认本空间，有负责的下级时优先下级"),
  branches: branchSelection.default([]).describe("本空间的来源目录 under，可跨团队。散页没有目录时留空"),
  status: z.enum(["sampled", "deferred", "excluded"]).describe("抽查过、待继续、不收录。抽查不代表看完"),
  next: z.string().trim().min(1).max(600).describe("还要查什么、原件入口或不单列的理由"),
});
export type Domain = z.output<typeof domainSchema>;

export async function planningSpaces(app: App, userId: string, spaceId: string, allowed?: readonly string[]) {
  const result: { id: string; name: string; description: string; relation: "parent" | "child" | "related" }[] = [];
  for (const rel of await relatedSpaces(app, spaceId)) {
    if (rel.kind === "personal" || rel.kind === "worktree" || (allowed && !allowed.includes(rel.space)) ||
        !await can(app, userId, "space.read", rel.space) || !await can(app, userId, "wiki.view", rel.space)) continue;
    const target = await getSpace(app, rel.space);
    result.push({ id: target.id, name: target.name, description: truncate(target.description, 360),
      relation: rel.via === "ancestor" || rel.via === "parent" ? "parent" : rel.via ? "child" : "related" });
  }
  return result;
}

/** 建议的负责人只能是当前可见的相关空间。不会改变来源归属，也不会对其他空间排写作。 */
export async function checkDomains(app: App, userId: string, space: string, sources: string[], domains: Domain[],
  pages: { domain?: string; title: string; kind?: string }[]) {
  if (!domains.length && !pages.some(p => p.domain)) return;
  const known = new Map<string, Domain>();
  const destinations = new Set((await planningSpaces(app, userId, space, sources)).map(s => s.id));
  const keys = domains.flatMap(d => d.branches);
  const branches = await planningBranchDetails(app, userId, space, space, keys);
  if (keys.some(k => !branches.has(k))) throw new HttpError(409, "来源分支不在本次目录里，请重查本空间的材料分支");
  for (const d of domains) {
    if (known.has(d.name)) throw new HttpError(400, "请合并同名业务的来源分支和别名");
    if (d.owner && d.owner !== space && !destinations.has(d.owner))
      throw new HttpError(400, "主文归属只能选本空间和本次可见的相关空间。未拆出的业务先作为本空间目录");
    known.set(d.name, d);
  }
  for (const page of pages) {
    if (domains.length && !page.domain && page.kind !== "index")
      throw new HttpError(400, `「${page.title}」需要用 domain 标明本次调查中的业务。跨业务内容可单列本空间的主题。`);
    if (!page.domain) continue;
    const d = known.get(page.domain);
    if (!d) throw new HttpError(400, `「${page.title}」的 domain 应填写本次业务清单中的名称`);
    if (d.owner && d.owner !== space)
      throw new HttpError(400, `「${page.title}」归其他空间维护。有现成页面请放入 reuse，需要补写请记入业务的 next。跨业务流程另列本空间的主题。`);
    if (d.status !== "sampled") throw new HttpError(400, "待调查或不收录的业务不能在本轮安排写作");
  }
}

/** 最近几轮只作选题线索。删掉已无权访问的来源，既不扩大本次范围也不重放原文。 */
async function lastTopics(app: App, user: string, space: string, sources: string[]) {
  const items = await all<{ input: string; output: string }>(app.db,
    "select input,output from runs where kind='wiki-plan' and space_id=? and user_id=? and status='done' order by created_at desc limit 12", space, user);
  const saved = new Map<string, Domain>();
  for (const item of items) {
    const { readSpaces } = json<{ readSpaces?: string[] }>(item.input, {});
    if (!readSpaces?.every(s => sources.includes(s))) continue;
    const { domains } = json<{ domains?: Domain[] }>(item.output, {});
    for (const d of domains ?? []) if ((!d.owner || sources.includes(d.owner)) && !saved.has(d.name)) saved.set(d.name, d);
  }
  const branches = await planningBranchDetails(app, user, space, space, [...saved.values()].flatMap(d => d.branches));
  return [...saved.values()].filter(d => d.branches.every(k => branches.has(k)));
}

const line = (b: PlanningBranch) =>
  `- ${b.title}（under=${b.under}，${b.total} 份，当前版已打开 ${b.opened}，未读 ${b.unread}，已变 ${b.changed}）`;

export async function investigation(app: App, userId: string, space: string, sources: string[], selected: string[] = [], drafting = false) {
  const linked = await planningSpaces(app, userId, space, sources);
  const lines: string[] = [];
  if (linked.length) lines.push("## 现有业务分工（空间说明仅作线索）", ...linked.map(x =>
    `- ${x.relation === "parent" ? "上级" : x.relation === "child" ? "下级" : "相关"} ${x.name}（${x.id}） ${x.description}`));
  if (!await can(app, userId, "sources.view", space)) {
    if (selected.length) throw new HttpError(403, "本次不能查看所选材料目录");
    return lines.join("\n");
  }
  if (selected.length) {
    const chosen = await planningBranchDetails(app, userId, space, space, selected);
    if (chosen.size !== selected.length) throw new HttpError(409, "所选材料目录已变化，请重新选择");
    lines.push("## 这次只调查下列分支的增量，其他分支只用于核对和去重", ...selected.map(k => line(chosen.get(k)!)));
  } else {
    const tree = await planningBranches(app, userId, space, space);
    if (tree.branches.length) lines.push("## 本空间各分支的实际阅读进度（打开过一段也计入）", ...tree.branches.map(line),
      ...(tree.after ? ["其余分支请用 list_wiki_sections(coverage=branches) 从根逐层查看。"] : []));
  }
  const previous = await lastTopics(app, userId, space, sources);
  if (previous.length) lines.push("上轮调查线索。复核后再沿用", ...previous.slice(0, 32).map(d =>
    `- ${d.name}（${d.owner || space}）${d.branches.join("、")} ${truncate(d.next, 160)}`));
  if (!drafting && (lines.length || previous.length)) lines.push("用 submit_plan 的 domains 交业务和来源分支，未查的也列出去向。原文和精读进度用 list_wiki_sections 核对。");
  return lines.join("\n");
}
