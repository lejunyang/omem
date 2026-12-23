/**
 * 样张（docs/v2/context/wiki-outline.md 第 3 节）：空间还没有页面时每个栏目先写一页，写完问一句要不要接着写，
 * 选了继续才规划其余的页。打算写哪几页来自采纳的提纲提议；套用内置模板的空间来自它的第一次规划。
 * 进展都在现有的地方：提议或规划运行、这一批写作（verify.ts 的 Generation）和提问。
 */
import type { App } from "../../../core/app.ts";
import { getSpace, relatedIds } from "../../../core/spaces.ts";
import { createAsk, setAskResult } from "../../../kernel/asks/asks.ts";
import { registerAskHandler } from "../../../kernel/asks/handlers.ts";
import type { Execution } from "../../../kernel/agent/execution.ts";
import { createRun, getRun, runUser } from "../../../kernel/agent/run/runs.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { readProposal } from "../../../kernel/proposals/repository.ts";
import type { Proposal } from "../../../kernel/proposals/types.ts";
import { generateWiki } from "../generate.ts";
import { isIndex } from "../pages/kind.ts";
import { pageExists } from "../store.ts";
import { startGeneration, type PageBrief } from "../verify.ts";
import { samplePages } from "./planning.ts";
import { OUTLINE_KIND, type OutlineChange, type PlannedPage } from "./schema.ts";
import { listSections, saveSection } from "./sections.ts";

/** 样张写完的提问；模块关掉后不再能答（module.ts 的 askHandlers）。 */
export const SAMPLES_ASK = "wiki-outline-samples";
const GO_ON = 0;

/** 这一批样张从哪来：提纲提议的 id，或者交了页面计划的那次规划。 */
export type SampleSource = { proposal: string } | { plan: string };

/** 打算写的全部页，和起草它们的那次规划。 */
function plannedPages(app: App, from: SampleSource): { spaceId: string; runId: string | null; pages: (PlannedPage & { section?: string })[] } {
  if ("plan" in from) {
    const r = getRun(app, from.plan);
    return { spaceId: r.spaceId!, runId: r.id, pages: (r.output.plan as PageBrief[]).filter(p => !isIndex(p.slug, p.kind))
      .map(p => ({ slug: p.slug, title: p.title, section: p.section, who: p.who ?? p.question, sources: p.entry_points })) };
  }
  const p = readProposal(app.db, { kind: OUTLINE_KIND, id: from.proposal })!, { spaceId, sections } = p.change as OutlineChange;
  return { spaceId, runId: p.origin.runId, pages: sections.flatMap(s => s.pages.map(page => ({ ...page, section: s.id }))) };
}

/** 那次规划带的要求，写样张和其余的页时接着用。补写重点文档起的那次除外，它的要求只说那几份文档。 */
function planOf(app: App, runId: string | null, userId: string) {
  if (!runId) return {};
  const input = getRun(app, runId).input as { focus?: string; sourceIds?: string[]; readSpaces?: string[]; autoWrite?: boolean; ai?: Execution };
  return { focus: input.sourceIds?.length ? undefined : input.focus, readSpaces: input.readSpaces?.filter(id => can(app, userId, "space.read", id)), autoWrite: input.autoWrite,
    // 点名的 AI 是那个人的选择，换了人决定就按决定人的设置。
    ai: runUser(app, runId) === userId ? input.ai : undefined };
}

export function startSamples(app: App, p: Proposal, userId: string) {
  const { spaceId, sections } = p.change as OutlineChange, { focus, ai, readSpaces = [spaceId, ...relatedIds(app, spaceId)] } = planOf(app, p.origin.runId, userId);
  const writes = samplePages(sections.flatMap(s => s.pages.map(page => ({ ...page, kind: s.kind, section: s.id })))).map(({ slug, title, who, sources, kind, section }) => {
    const brief: PageBrief = { slug, title, kind, section, who, question: who, outline: "照栏目的模板写", entry_points: sources };
    return { slug, title, runId: createRun(app, { kind: "wiki-write", spaceId, userId, title: `样张：${title}`, parentId: p.origin.runId,
      input: { brief, sample: true, instructions: focus, readSpaces, ai } }).id };
  });
  if (writes.length) startGeneration(app, { spaceId, userId, samples: { proposal: p.ref.id }, writes });
}

/** 样张都写完了：问能管这个空间的人要不要接着写。`report` 是这一批写作的汇报。 */
export function askToContinue(app: App, spaceId: string, samples: SampleSource, report: string) {
  createAsk(app, {
    runId: null, conversationId: null, decision: { action: "space.manage", spaceId }, allowText: false,
    question: [`Wiki「${getSpace(app, spaceId).name}」每个栏目的样张写好了，看过之后定要不要照这样写其余的页。`, report, "想改哪个栏目，直接在对话里说；改好了再选继续。"].join("\n\n"),
    options: [{ label: "照这样继续" }, { label: "先不写" }],
    context: { handler: SAMPLES_ASK, spaceId, samples },
  });
}

/** 样张定下来：以后这个栏目的页照它写，再规划其余的。栏目可能看过样张后改了，所以不照原来的计划直接写。 */
function writeTheRest(app: App, samples: SampleSource, userId: string) {
  const { spaceId, runId, pages } = plannedPages(app, samples), { focus, ai, autoWrite, readSpaces } = planOf(app, runId, userId);
  const first = samplePages(pages);
  for (const s of listSections(app, spaceId)) {
    const sample = first.find(p => p.section === s.id)?.slug;
    if (!s.sample && sample && pageExists(app, spaceId, sample)) saveSection(app, spaceId, s.id, { sample }, userId);
  }
  return generateWiki(app, { spaceId, userId, focus, ai, autoWrite, sourceSpaces: readSpaces, parentId: runId, planned: pages.filter(p => !first.includes(p)) });
}

registerAskHandler(SAMPLES_ASK, async (app, ask, context) => {
  if (ask.choice !== GO_ON) return setAskResult(app, ask.id, "先不写其余的页。样张和栏目都留着，之后在 Wiki 页点规划就接着写。");
  const plan = writeTheRest(app, context.samples as SampleSource, ask.answeredBy!);
  setAskResult(app, ask.id, `已安排规划其余的页（${plan.id}）。`);
});
