/** 预览留在发起人的规划运行。只接受本次展示的路径，不接受客户端送回的正文、账号或读写范围。 */
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all, dbTurn, one, withinTx } from "../../../core/db.ts";
import { seqMap } from "../../../core/seq.ts";
import { HttpError, sha256 } from "../../../core/util.ts";
import type { Execution } from "../../../kernel/agent/execution.ts";
import { getRun, setRunOutput, type Run } from "../../../kernel/agent/run/runs.ts";
import { audit, requirePerm } from "../../../kernel/identity/permissions.ts";
import { runReadScope, runSpaceLimit, runUser } from "../../../kernel/identity/run-subjects.ts";
import { knownKind } from "../../../kernel/modules/plugins/catalog/formats.ts";
import { sourceForReaders, resolveAddress } from "../../shared/addresses/resolve.ts";
import { sourceAddress } from "../../shared/addresses/source.ts";
import { readOutline, editableOutline } from "../outline/sections.ts";
import { checkPlan } from "../outline/planning.ts";
import { isNewWiki, needsSamples, samplesPending } from "../outline/state.ts";
import type { Skipped } from "../outline/schema.ts";
import { openPage, pageBase, resolveSlug } from "../store.ts";
import { requireEditable } from "../pages/shelved.ts";
import type { PageBrief } from "../jobs/pages.ts";
import { planningBranchDetails } from "./branches.ts";
import { planningSpaces, type Domain } from "./domains.ts";
import { oldPlanCitation, type OldEvidence } from "./old-evidence.ts";

export const PREVIEW_TOOLS = ["list_skills", "read_skill", "search", "scan", "read_source", "source_outline", "list_sources",
  "find_symbol", "read_findings", "read_profile", "list_pages", "list_wiki_sections", "read_page", "submit_plan"];
export const PREVIEW_DENY = ["write_page", "move_page", "revise_source_finding", "confirm_page", "save_wiki_section",
  "submit_outline", "generate_wiki", "answer_wiki_question", "settle_wiki_question", "nominate_distill", "propose_page_merge"];
export const selectionSchema = z.object({
  runId: z.string().min(1), revision: z.string().regex(/^[a-f0-9]{64}$/),
  slugs: z.array(z.string().min(1).max(2000)).min(1).max(100),
}).strict();
type Selection = z.infer<typeof selectionSchema>;
type Preview = {
  outline: string; empty: boolean; sampling: boolean;
  pages: { slug: string; base: string | null; changed: boolean }[];
};
type Reuse = { topic: string; page: string; reason: string };
type Output = { plan?: PageBrief[]; domains?: Domain[]; skipped?: Skipped[]; reuse?: Reuse[]; preview?: Preview; scheduled?: string[] };
export const previewKey = (user: string, space: string) => "wiki-preview:" + sha256(JSON.stringify([user, space]));

async function hashes(app: App, space: string) {
  const rows = await all<{ slug: string; hash: string }>(app.db, "select slug,hash from pages where space_id=?", space);
  return new Map(rows.map(t => [t.slug, t.hash]));
}

export async function beginPreview(app: App, space: string, empty: boolean, sampling: boolean) {
  return { empty, sampling, outline: editableOutline(app, space).base, start: await hashes(app, space) };
}

export async function finishPreview(app: App, id: string, space: string, before: Awaited<ReturnType<typeof beginPreview>>, plan: PageBrief[]) {
  const { start, ...state } = before;
  const current = await hashes(app, space);
  const pages = plan.map(({ slug }) => {
    const base = pageBase(app, space, slug);
    return { slug, base, changed: current.get(slug) !== start.get(slug) || current.has(slug) !== !!base };
  });
  await setRunOutput(app, id, { preview: { ...state, pages } satisfies Preview });
}

const absent = () => new HttpError(404, "找不到这个空间里由你发起的规划预览");
async function ownPlan(app: App, user: string, space: string, id: string, limit?: readonly string[] | null) {
  await requirePerm(app, user, "wiki.write", space);
  await requirePerm(app, user, "wiki.view", space);
  const r = await getRun(app, id);
  if (r.kind !== "wiki-plan" || r.spaceId !== space || !r.input.preview || r.input.autoWrite !== false || await runUser(app, id) !== user)
    throw absent();
  const sources = r.input.readSpaces as string[];
  if (!sources.includes(space) || (limit && sources.some(s => !limit.includes(s))) ||
      (await runReadScope(app, id, sources)).length !== sources.length)
    throw new HttpError(403, "规划时的空间阅读范围已变化，请在当前范围重新规划");
  return r;
}

function version(r: Run) {
  const { preview, plan, domains, reuse, skipped, scheduled } = r.output as Output;
  return sha256(JSON.stringify([r.id, preview, plan, domains, reuse, skipped, scheduled]));
}

async function unavailable(app: App, space: string, r: Run, snapshot?: Preview) {
  if (r.status !== "done") return "请等待规划完成";
  if (!snapshot) return "本轮没有可继续写作的预览";
  if (snapshot.empty || await isNewWiki(app, space)) return "新空间请先确认目录提纲，再按栏目写样张";
  if (snapshot.sampling || await needsSamples(app, space)) return "首次写作请先按目录提纲写样张";
  if (await samplesPending(app, space)) return "请先确认已写好的样张";
  if (readOutline(app, space).problems.length || editableOutline(app, space).base !== snapshot.outline)
    return "目录提纲已经变化，请重新规划";
  return undefined;
}

async function pageReason(app: App, user: string, space: string, page: PageBrief, saved?: Preview["pages"][number]) {
  if (!saved || saved.slug !== page.slug || saved.changed || saved.base !== pageBase(app, space, page.slug))
    return "页面已变化，请重新规划";
  if (!knownKind(space, page.kind)) return "页面类型已停用";
  if (!saved.base && await resolveSlug(app, space, page.slug)) return "这是旧地址，请使用当前页重新规划";
  try {
    await requireEditable(app, user, space, page.slug);
    if (saved.base) await openPage(app, user, space, page.slug);
  } catch (error) {
    if (error instanceof HttpError && [403, 404, 409].includes(error.status)) return "原页已收起或不再可改";
    throw error;
  }
}

type Entry = { id: string; path: string; from?: number; to?: number };

/** 每页分开核权。分享只给入口，原页特许的行段不变成可点击的整篇原件。 */
function sourceCheck(app: App, user: string, r: Run, sources: string[], limit?: string[] | null, show = false) {
  const checked = new Map<string, Pick<Entry, "id" | "path"> | null>();
  return async (p: PageBrief) => {
    const refs = new Map<string, Entry>();
    for (const entry of p.entry_points) {
      for (const [ref, id, from, to] of entry.matchAll(/\bsrc:([a-zA-Z0-9_-]+)(?:#L(\d+)(?:-L?(\d+))?)?(?![a-zA-Z0-9_./-])/g)) {
        if (!checked.has(id)) {
          const m = await sourceForReaders(app, id, [user], sources);
          const address = m && show ? await sourceAddress(app, m.id) : null;
          checked.set(id, m ? { id: m.id, path: address?.path ?? "" } : null);
        }
        const item = checked.get(id);
        if (!item) {
          if (!r.input.oldEvidence || !await oldPlanCitation(app, user, r.id, p.slug, ref, limit)) return null;
        } else if (item.path) refs.set(ref, { ...item, from: from ? +from : undefined, to: to ? +to : undefined });
      }
    }
    return [...refs.values()];
  };
}

async function relatedPage(app: App, user: string, space: string, key: string, sources: string[]) {
  const pos = key.indexOf(":");
  const target = pos > 0 ? key.slice(0, pos) : space;
  return !!await resolveAddress(app, { kind: "wiki", space: target, path: key.slice(pos + 1) }, [user], sources);
}

export async function planningReview(app: App, user: string, space: string, id?: string, limit?: string[] | null) {
  await requirePerm(app, user, "wiki.write", space);
  await requirePerm(app, user, "wiki.view", space);
  const key = id ?? (await one<{ id: string }>(app.db,
    "select r.id from kv k join runs r on r.id=k.value where k.key=? and r.kind='wiki-plan' and r.space_id=? and r.user_id=?",
    previewKey(user, space), space, user))?.id;
  const r = key && await ownPlan(app, user, space, key, limit);
  const sourceList = r ? r.input.readSpaces as string[] : limit ?? undefined;
  const spaces = await planningSpaces(app, user, space, sourceList);
  if (!r) return { spaces, plan: null };
  const { plan, preview, reuse, skipped, scheduled, domains } = r.output as Output;
  const sources = r.input.readSpaces as string[], ready = r.status === "done" && !!preview;
  const reason = await unavailable(app, space, r, preview);
  const sections = new Map(readOutline(app, space).sections.map(s => [s.id, s.name]));
  const present = new Set(scheduled);
  const list = ready ? plan ?? [] : [];
  const check = sourceCheck(app, user, r, sources, limit, true);
  const visible = await seqMap(list, async (p, i) => {
    const references = await check(p);
    if (!references) return;
    const saved = preview?.pages[i];
    const { entry_points: _, overlap: __, ...brief } = p;
    return { ...brief, references, existing: !!saved?.base, scheduled: present.has(p.slug), sectionName: sections.get(p.section ?? ""),
      reason: present.has(p.slug) ? undefined : await pageReason(app, user, space, p, saved) };
  });
  const pages = visible.filter(p => p !== undefined);
  const byBranch = await planningBranchDetails(app, user, space, space, ready ? (domains ?? []).flatMap(d => d.branches) : []);
  const topics = (ready ? domains ?? [] : []).filter(d => (!d.owner || d.owner === space || spaces.some(s => s.id === d.owner)) &&
    d.branches.every(k => byBranch.has(k))).map(d => ({ ...d, branchTitles: d.branches.map(k => byBranch.get(k)!.title) }));
  const links: Reuse[] = [], other: Skipped[] = [];
  if (ready) {
    for (const row of reuse ?? []) if (await relatedPage(app, user, space, row.page, sources)) links.push(row);
    for (const row of skipped ?? []) if (!row.page || await relatedPage(app, user, space, row.page, sources)) other.push(row);
  }
  return { spaces, plan: { id: r.id, status: r.status, createdAt: r.createdAt, focus: r.input.focus ?? "",
    revision: version(r), canWrite: !reason && pages.some(p => !p.scheduled && !p.reason), reason, pages, hidden: list.length - pages.length,
    error: r.status === "failed" ? "规划未完成，请到运行记录查看原因。" : undefined, domains: topics, reuse: links, skipped: other } };
}

/** 同计划可分次提交，子运行沿用原发起人及来源上限。每次交付有单独的核对和重试记录。 */
export async function writeSelection(app: App, user: string, space: string, input: Selection, limit?: string[] | null) {
  const { runId, revision, slugs } = selectionSchema.parse(input);
  const chosen = new Set(slugs);
  if (chosen.size !== slugs.length) throw new HttpError(400, "请勿重复选择同一页");
  return dbTurn(() => withinTx(app.db, async () => {
    const r = await ownPlan(app, user, space, runId, limit);
    const { plan = [], preview, scheduled = [] } = r.output as Output;
    const why = await unavailable(app, space, r, preview);
    if (why || !preview) throw new HttpError(409, why ?? "没有可用计划");
    if (version(r) !== revision || scheduled.some(s => chosen.has(s)))
      throw new HttpError(409, "计划已有变化或已安排过写作，请刷新预览");
    const pages = plan.filter(p => chosen.has(p.slug));
    if (pages.length !== chosen.size || !pages.length) throw new HttpError(400, "请选择这次规划中的页面");
    for (const p of pages) {
      const reason = await pageReason(app, user, space, p, preview.pages[plan.indexOf(p)]);
      if (reason) throw new HttpError(409, reason);
    }
    const sources = r.input.readSpaces as string[];
    const check = sourceCheck(app, user, r, sources, limit);
    for (const p of pages) if (!await check(p))
      throw new HttpError(409, "计划引用的原件已不可读或超出本次范围，请重新规划");
    checkPlan(app, space, pages);
    const { writePlanned } = await import("../jobs/pages.ts");
    const ceiling = await runSpaceLimit(app, r.id);
    const scope = limit ? limit.filter(s => !ceiling || ceiling.includes(s)) : ceiling;
    const g = await writePlanned(app, { spaceId: space, userId: user, pages, readSpaces: sources, gate: false,
      ai: r.input.ai as Execution | undefined, oldEvidence: r.input.oldEvidence as OldEvidence | undefined, plan: runId, selection: { scope } });
    await setRunOutput(app, r.id, { scheduled: [...scheduled, ...slugs] });
    await audit(app, user, "wiki.plan.write", runId, { space, generation: g.id, slugs });
    return { writes: g.pages.length, generation: g.id };
  }));
}
