/**
 * 新空间的样张（docs/v2/context/wiki-outline.md 第 3 节）：提纲采纳后每个栏目先写一页，写完问一句要不要接着写，
 * 选了继续才规划其余的页。进展都在现有的地方：提议、这一批写作（verify.ts 的 Generation）和提问。
 */
import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { getSpace, relatedIds } from "../../../core/spaces.ts";
import { HttpError } from "../../../core/util.ts";
import { addressedAsk, createAsk, setAskResult } from "../../../kernel/asks/asks.ts";
import { registerAskHandler } from "../../../kernel/asks/handlers.ts";
import type { Execution } from "../../../kernel/agent/execution.ts";
import { createRun, getRun, runUser } from "../../../kernel/agent/run/runs.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { readProposal } from "../../../kernel/proposals/repository.ts";
import type { Proposal } from "../../../kernel/proposals/types.ts";
import { generateWiki } from "../generate.ts";
import { pageExists } from "../store.ts";
import { startGeneration, type PageBrief } from "../verify.ts";
import { OUTLINE_KIND, SAMPLES_ASK, type OutlineChange } from "./schema.ts";
import { listSections, saveSection } from "./sections.ts";
import { samplePages } from "./state.ts";

const GO_ON = 0;

/** 起草提纲的那次规划带的要求，写样张和其余的页时接着用。补写重点文档起的那次除外，它的要求只说那几份文档。 */
function planOf(app: App, p: Proposal, userId: string) {
  if (!p.origin.runId) return {};
  const input = getRun(app, p.origin.runId).input as { focus?: string; sourceIds?: string[]; readSpaces?: string[]; autoWrite?: boolean; ai?: Execution };
  return { focus: input.sourceIds?.length ? undefined : input.focus, readSpaces: input.readSpaces?.filter(id => can(app, userId, "space.read", id)), autoWrite: input.autoWrite,
    // 点名的 AI 是那个人的选择，换了人决定就按决定人的设置。
    ai: runUser(app, p.origin.runId) === userId ? input.ai : undefined };
}

export function startSamples(app: App, p: Proposal, userId: string) {
  const { spaceId, sections } = p.change as OutlineChange, { focus, ai, readSpaces = [spaceId, ...relatedIds(app, spaceId)] } = planOf(app, p, userId);
  const writes = sections.flatMap(s => s.pages.slice(0, 1).map(({ slug, title, who, sources }) => {
    const brief: PageBrief = { slug, title, kind: s.kind, section: s.id, who, question: who, outline: "照栏目的模板写", entry_points: sources };
    return { slug, title, runId: createRun(app, { kind: "wiki-write", spaceId, userId, title: `样张：${title}`, parentId: p.origin.runId,
      input: { brief, sample: true, instructions: focus, readSpaces, ai } }).id };
  }));
  if (writes.length) startGeneration(app, { spaceId, userId, outline: p.ref.id, writes });
}

/** 样张都写完了：问能管这个空间的人要不要接着写。`report` 是这一批写作的汇报。 */
export function askToContinue(app: App, spaceId: string, proposalId: string, report: string) {
  createAsk(app, {
    runId: null, conversationId: null, decision: { action: "space.manage", spaceId }, allowText: false,
    question: [`Wiki「${getSpace(app, spaceId).name}」每个栏目的样张写好了，看过之后定要不要照这样写其余的页。`, report, "想改哪个栏目，直接在对话里说；改好了再选继续。"].join("\n\n"),
    options: [{ label: "照这样继续" }, { label: "先不写" }],
    context: { handler: SAMPLES_ASK, spaceId, proposalId },
  });
}

/** 那个提问问的是哪几页，给答得了它的人看。 */
export function samplesOfAsk(app: App, askId: string, userId: string) {
  if (addressedAsk(app, askId, userId).handler !== SAMPLES_ASK) throw new HttpError(404, "这个提问问的不是样张");
  const { proposalId } = JSON.parse(one<{ context: string }>(app.db, "select context from asks where id = ?", askId)!.context) as { proposalId: string };
  const change = readProposal(app.db, { kind: OUTLINE_KIND, id: proposalId })!.change as OutlineChange;
  return { spaceId: change.spaceId, samples: samplePages(app, change) };
}

/** 样张定下来：以后这个栏目的页照它写，再规划其余的。 */
function writeTheRest(app: App, p: Proposal, userId: string) {
  const { spaceId, sections } = p.change as OutlineChange, { focus, ai, autoWrite, readSpaces } = planOf(app, p, userId);
  const first = new Map(sections.map(s => [s.id, s.pages[0]?.slug]));
  for (const s of listSections(app, spaceId)) {
    const sample = first.get(s.id);
    if (!s.sample && sample && pageExists(app, spaceId, sample)) saveSection(app, spaceId, s.id, { sample }, userId);
  }
  return generateWiki(app, { spaceId, userId, focus, ai, autoWrite, sourceSpaces: readSpaces, parentId: p.origin.runId, planned: sections.flatMap(s => s.pages.slice(1)) });
}

registerAskHandler(SAMPLES_ASK, async (app, ask, context) => {
  if (ask.choice !== GO_ON) return setAskResult(app, ask.id, "先不写其余的页。样张和栏目都留着，之后在 Wiki 页点规划就接着写。");
  const plan = writeTheRest(app, readProposal(app.db, { kind: OUTLINE_KIND, id: String(context.proposalId) })!, ask.answeredBy!);
  setAskResult(app, ask.id, `已安排规划其余的页（${plan.id}）。`);
});
