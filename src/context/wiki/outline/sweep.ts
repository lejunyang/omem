/** 找出不必单独成页的（docs/v2/context/wiki-outline.md 第 4 节）：已发布的页按栏目分批给 wiki-gate 看一遍，结果只是这次运行里的一份清单，页面不改。 */
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { HttpError, json } from "../../../core/util.ts";
import { classify } from "../../../kernel/modules/context-classes.ts";
import { createRun, runUser, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { isIndex } from "../pages/kind.ts";
import { folderOf, listPages } from "../store.ts";
import { askGate, gateSection, neighbours, type PageGate } from "./gate.ts";
import { sectionPages } from "./pages.ts";
import { listSections } from "./sections.ts";

/** 一次最多看这么多页，其余的下次接着看。 */
const MAX_PAGES = 60;
const BATCH = 10;
type SweepOutput = { items: (PageGate & { slug: string; title: string })[]; /** 这次看过的页。 */ judged: string[]; left: number };

/** 目录说明页不看，人物卡、工作近况这类也不看，除非归了栏目；案例页要看。同一个栏目（没有栏目的按目录）排在一起。 */
async function candidates(app: App, spaceId: string) {
  const order = listSections(app, spaceId), sections = new Map((await sectionPages(app, spaceId)).map(p => [p.slug, p.section]));
  return (await listPages(app, spaceId)).flatMap(p => {
    const at = order.findIndex(s => s.id === sections.get(p.slug));
    if (isIndex(p.slug, p.kind) || (at < 0 && classify("pages", { slug: p.slug, kind: p.kind }).some(kind => kind !== "cases"))) return [];
    return [{ slug: p.slug, title: p.title, summary: p.summary, section: order[at], folder: order[at]?.folder ?? folderOf(p.slug), at: at < 0 ? order.length : at }];
  }).sort((a, b) => a.at - b.at || a.folder.localeCompare(b.folder) || a.slug.localeCompare(b.slug));
}

/** 上几次看过、还没轮完一圈的页：接着往下看，轮完了从头再来。 */
async function judgedBefore(app: App, spaceId: string) {
  const judged = new Set<string>();
  for (const r of await all<{ output: string }>(app.db, "select output from runs where kind = 'wiki-gate' and space_id = ? and status = 'done' order by created_at desc", spaceId)) {
    const o = json<Partial<SweepOutput>>(r.output, {});
    if (!o.left) break;
    for (const slug of o.judged ?? []) judged.add(slug);
  }
  return judged;
}

export async function startSweep(app: App, spaceId: string, userId: string) {
  const busy = await one<{ id: string }>(app.db, "select id from runs where kind = 'wiki-gate' and space_id = ? and status in ('queued','running')", spaceId);
  if (busy) throw new HttpError(409, `已经在看了（${busy.id}）`);
  if (!(await candidates(app, spaceId)).length) throw new HttpError(400, "这个空间还没有可以看的页面");
  return createRun(app, { kind: "wiki-gate", spaceId, userId, title: "找出不必单独成页的页面", input: {} });
}

export async function runSweep(ctx: RunContext): Promise<SweepOutput & { summary: string }> {
  const { app } = ctx, spaceId = ctx.run.spaceId!, userId = await runUser(app, ctx.run.id);
  const before = await judgedBefore(app, spaceId), rest = (await candidates(app, spaceId)).filter(p => !before.has(p.slug)), pages = rest.slice(0, MAX_PAGES);
  let gates: Record<string, PageGate> = {}, error = "";
  for (let from = 0; from < pages.length;) {
    const { section, folder } = pages[from];
    const batch = pages.slice(from, from + BATCH).filter(p => p.section === section && p.folder === folder);
    from += batch.length;
    const r = await askGate(ctx, spaceId, userId, batch.map(p => p.slug), [
      `空间 ${spaceId} 已经发布的 ${batch.length} 页，${section ? `都在栏目「${section.name}」里` : folder ? `都在 ${folder}/ 下` : "都在根目录"}。逐页判断它该不该单独成页，每页交一次结论。结果只是给人看的清单，页面不会改。`,
      gateSection(app, spaceId, section?.id),
      await neighbours(app, spaceId, folder),
      `## 要判的页，先用 read_page 读正文\n\n${batch.map(p => `- ${p.slug}「${p.title}」${p.summary ? `：${p.summary}` : ""}`).join("\n")}`,
    ].filter(Boolean).join("\n\n"));
    gates = r.gates;
    error ||= r.error;
  }
  if (!Object.keys(gates).length) throw new Error(error || "判断的角色没有交结论");
  const link = (slug: string, title?: string) => `[[${spaceId}:${slug}${title ? `|${title}` : ""}]]`;
  const items = pages.flatMap(({ slug, title }) => gates[slug] && gates[slug].verdict !== "keep" ? [{ slug, title, ...gates[slug] }] : []);
  const unjudged = pages.filter(p => !gates[p.slug]).length, seen = pages.length - unjudged, left = rest.length - pages.length;
  return {
    items, judged: pages.map(p => p.slug), left,
    summary: [
      items.length ? `看了 ${seen} 页，其中 ${items.length} 页可以不单独成页：\n${items.map(p => `- ${link(p.slug, p.title)}${p.page ? `，可以并进 ${link(p.page)}` : ""}：${p.reason}`).join("\n")}` : `看了 ${seen} 页，都该单独成页。`,
      unjudged ? `另有 ${unjudged} 页这次没有判出来。` : "",
      left ? `还有 ${left} 页没看，再来一次就接着往下看。` : "",
      items.length ? "这只是清单，页面都没有动。" : "",
    ].filter(Boolean).join("\n\n"),
  };
}
