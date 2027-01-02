/**
 * 新写的页该不该单独成页（docs/v2/context/wiki-outline.md 第 4 节）：初稿交上来、第一轮核对之前由 wiki-gate 角色判一次。
 * 判了不单独成页的不核对、不发布，草稿和理由留在那次写作运行里；要并进已有页的，把草稿交给那一页的一次修改。
 * 角色出错或没交结论时照常核对发布。内容对不对归核对角色（../verify.ts），这里只看整页。
 */
import { seqSome } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { run } from "../../../core/db.ts";
import { HttpError, now, truncate } from "../../../core/util.ts";
import { createRun, getRun, ResumeRunAt, setRunOutput, type Run, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { markdownLinks, replaceLinks } from "../../shared/addresses/markdown.ts";
import { withoutMarks } from "../../sources/links/cite-anchors.ts";
import { generateWiki } from "../generate.ts";
import { isIndex } from "../pages/kind.ts";
import { folderOf, listPages, pageExists, readPage, resolveSlug } from "../store.ts";
import { draftOf, role, type Draft, type PageBrief } from "../verify.ts";
import { gateAI, sectionText } from "./planning.ts";
import { listSections } from "./sections.ts";

export type PageGate = { verdict: "keep" | "merge" | "drop"; /** merge：并进哪一页。 */ page?: string; reason: string; quote: string };
/** 判了不单独成页的写作运行的输出。`mergeRun`：并过去的那次修改；`publishRun`：人点了“还是发布”之后的那次。 */
export type HeldPage = PageGate & { mergeRun?: string; publishRun?: string };
export const heldPage = (r: Pick<Run, "output">) => r.output.gate as HeldPage | undefined;

/** 只比字。引用只留标题：角色看到的是编号，文件里是路径。 */
function letters(quoted: string) {
  const text = withoutMarks(quoted);
  return replaceLinks(text, markdownLinks(text), l => (l.destination || l.syntax === "wiki" ? l.label : "")).replace(/[^\p{L}\p{N}]+/gu, "");
}
/** `路径`、`[[路径]]`、`[[空间:路径|标题]]` 都认，别的空间的页不认。 */
const pageIn = async (app: App, spaceId: string, page = "") => {
  const path = page.trim().replace(/^\[\[|\]\]$/g, "").split("|")[0];
  return resolveSlug(app, spaceId, path.startsWith(`${spaceId}:`) ? path.slice(spaceId.length + 1) : path);
};

/**
 * 角色交的结论（submit_page_gate）。不单独成页要指得出依据：原话抄自栏目说明、要并进的那一页，或者这一页自己，
 * 宿主找不到就退回；说不出来的交 keep。
 */
export async function takeGate(app: App, me: Run, a: PageGate & { slug?: string }) {
  const spaceId = me.spaceId!, batch = me.output.gateBatch as string[];
  const slug = a.slug ?? (batch.length === 1 ? batch[0] : "");
  if (!batch.includes(slug)) throw new HttpError(400, `slug 写判的是哪一页，这次要判的：${batch.join("、")}`);
  const gate: PageGate = { verdict: a.verdict, reason: a.reason, quote: a.quote };
  if (a.verdict !== "keep") {
    if (a.verdict === "merge") {
      const into = await pageIn(app, spaceId, a.page);
      if (!into || into === slug || isIndex(into)) throw new HttpError(400, "merge 要在 page 里写并进哪一页：这个空间里已有的另一页的路径，目录说明页不算");
      gate.page = into;
    }
    const { body, section } = me.kind === "wiki-write" ? (await draftOf(app, me.id))! : await published(app, spaceId, slug);
    const from = [body, gateSection(app, spaceId, section), gate.page ? (await readPage(app, spaceId, gate.page)).body : ""], quote = letters(a.quote);
    if (!a.reason || !quote || !from.some(text => letters(text).includes(quote)))
      throw new HttpError(400, "结论没有收下：reason 写违反了哪一条或者和哪一页重复，quote 照抄依据的原话（栏目说明里的那一条、要并进的那一页，或者这一页里的句子）。抄不出原话、说不清是哪一条的，交 keep。");
  }
  await setRunOutput(app, me.id, { gates: { ...me.output.gates as object, [slug]: gate } });
  return gate;
}

async function published(app: App, spaceId: string, slug: string) {
  const { meta, body } = await readPage(app, spaceId, slug);
  return { body, section: meta.section };
}

/** 让角色判这几页，返回这次运行里已经交上来的结论；服务重启后接着跑，判过的不再判。 */
export async function askGate(ctx: RunContext, spaceId: string, userId: string, slugs: string[], task: string) {
  const { app, run: { id, kind } } = ctx, gates = async () => ((await getRun(app, id)).output.gates ?? {}) as Record<string, PageGate>;
  let error = "";
  if (await seqSome(slugs, async slug => !(await gates())[slug])) {
    await setRunOutput(app, id, { gateBatch: slugs });
    try {
      await role(ctx, "wiki-gate", spaceId, task, { spaces: [spaceId], readSpaces: [spaceId], ownAI: true, hostSlot: `wiki/gate/${slugs[0]}`, ai: await gateAI(app, kind, userId) });
    } catch (e) {
      if (ctx.signal.aborted || e instanceof ResumeRunAt) throw e;
      error = truncate((e as Error).message, 120);
    }
  }
  return { gates: await gates(), error };
}

/** 栏目说明；没有提纲，或者这一页不在栏目里时是空的。 */
export function gateSection(app: App, spaceId: string, id: string | undefined) {
  const s = listSections(app, spaceId).find(s => s.id === id);
  return s ? `## 栏目说明\n\n${sectionText(s, "")}` : "";
}

/** 同目录最多列几页，多的让角色自己用 list_pages 看。 */
const NEIGHBOURS = 100;
export async function neighbours(app: App, spaceId: string, folder: string, except?: string) {
  const pages = (await listPages(app, spaceId)).filter(p => folderOf(p.slug) === folder && p.slug !== except && !isIndex(p.slug, p.kind));
  return pages.length ? `## 同目录已有的页面\n\n${pages.slice(0, NEIGHBOURS).map(p => `- ${p.slug}「${p.title}」`).join("\n")}${pages.length > NEIGHBOURS ? `\n…另有 ${pages.length - NEIGHBOURS} 页，用 list_pages(folder="${folder}") 看` : ""}` : "同目录还没有别的页面。";
}

/** 把草稿和理由交给要并进的那一页，提名也跟过去：那次修改发布了才算并进去。 */
async function mergeDraft(ctx: RunContext, draft: Draft, gate: PageGate, userId: string, readSpaces: string[]) {
  const { app } = ctx, { ai, distill } = ctx.run.input as { ai?: Parameters<typeof generateWiki>[1]["ai"]; distill?: string[] };
  const revision = await generateWiki(app, {
    spaceId: ctx.run.spaceId!, userId, pages: [gate.page!], parentId: ctx.run.id, sourceSpaces: readSpaces, ai, distill,
    focus: [`新写的一页「${draft.title}」没有单独发布，内容并进这一页。理由：${gate.reason}`,
      "把草稿里这一页还没有、对回答这页的问题有用的内容写进合适的小节，带上它的引用；已经讲过的不重复，其余内容不动。",
      `## 草稿\n\n${draft.body}`].join("\n\n"),
  });
  if (distill) await run(app.db, "update distill_nominations set write_run = ?, updated_at = ? where write_run = ?", revision.id, now(), ctx.run.id);
  return revision.id;
}

/** 判一篇初稿。返回的是这次运行的输出：不单独成页，到这里结束；没有返回就照常核对发布。 */
export async function gateDraft(ctx: RunContext, brief: PageBrief, draft: Draft, userId: string, readSpaces: string[]) {
  const { app } = ctx, spaceId = ctx.run.spaceId!;
  if (!ctx.run.input.gate || isIndex(draft.slug, draft.kind)) return;
  const { gates, error } = await askGate(ctx, spaceId, userId, [draft.slug], [
    `空间 ${spaceId} 新写的一页 ${draft.slug}「${draft.title}」（类型 ${draft.kind}），还没有发布。判断它该不该单独成页。`,
    [`这页要回答：${brief.question}`, brief.who ? `谁会来找它：${brief.who}` : ""].filter(Boolean).join("\n"),
    gateSection(app, spaceId, draft.section),
    await neighbours(app, spaceId, folderOf(draft.slug), draft.slug),
    `## 全文\n\n${draft.body}`,
  ].filter(Boolean).join("\n\n"));
  const gate = gates[draft.slug];
  if (!gate) ctx.event("status", { text: `没有判出这一页该不该单独成页，照常核对发布（${error || "角色没有交结论"}）` });
  if (!gate || gate.verdict === "keep") return;
  const held: HeldPage = { ...gate, ...(gate.verdict === "merge" && { mergeRun: await mergeDraft(ctx, draft, gate, userId, readSpaces) }) };
  const what = gate.verdict === "merge" ? `「${draft.title}」不单独成页，已经安排并进 [[${spaceId}:${gate.page}]]` : `「${draft.title}」不单独成页`;
  ctx.event("status", { text: `${what}：${gate.reason}` });
  return { published: false, gate: held, summary: `${what}。\n\n理由：${gate.reason}\n依据：“${gate.quote}”\n\n草稿留在这次运行里，觉得该有这一页就点“还是发布”。` };
}

/** “还是发布”：留着的草稿接着走核对和发布，另起一次写作运行。 */
export async function publishHeld(app: App, spaceId: string, runId: string, userId: string) {
  const held = await getRun(app, runId), gate = heldPage(held);
  if (held.spaceId !== spaceId || !gate) throw new HttpError(404, "这次运行没有留下没发布的草稿");
  if (gate.publishRun) throw new HttpError(409, `已经安排发布了（${gate.publishRun}）`);
  const { brief, readSpaces, distill } = held.input as { brief: PageBrief; readSpaces?: string[]; distill?: string[] };
  if (pageExists(app, spaceId, brief.slug)) throw new HttpError(409, `已经有 ${brief.slug} 这一页了，要补内容就直接改那一页`);
  const r = await createRun(app, { kind: "wiki-write", spaceId, userId, title: `发布：${brief.title}`, parentId: runId, input: { brief, readSpaces, distill, draftFrom: runId } });
  await setRunOutput(app, runId, { gate: { ...gate, publishRun: r.id } });
  // 因为不单独成页而否掉的提名，跟着这次发布重新算结果。
  if (distill) await run(app.db, "update distill_nominations set status = 'pending', note = '', write_run = ?, updated_at = ? where write_run = ? and status = 'rejected'", r.id, now(), runId);
  return r;
}
