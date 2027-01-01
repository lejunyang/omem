/**
 * Writing a Wiki page with a second pair of eyes, and accounting for a whole generation.
 *
 *  - A writing run's page is a draft until it is checked: write_page keeps it in the run (draftTarget),
 *    the wiki-checker role reads it with the lines it cites and the code, and hands in what does not
 *    hold (submit_page_check). The writer gets that back and revises; a few rounds at most. Then the
 *    page is saved, with what was found and what is left recorded on it (pageChecks).
 *  - A generation (a plan's pages, or pages named to revise) is settled when its last writing run ends:
 *    a page that was not written is tried once more, and then one record of it is kept in the web's
 *    notifications — what was written and how much was fixed on the way. It is routine and pushes
 *    nothing; only a sentence the checker and the writer could not agree on over two rounds is told
 *    to the owner, with the day's other non-urgent things. What nobody could find out waits on its
 *    page as an open question (questions.ts): nobody is asked.
 *
 * The host's own checks on every write are in checks.ts. docs/v2/context/wiki-verify.md.
 */
import { showOldDraft } from "./planning/old-evidence.ts";
import { seqFilter, seqFlatMap, seqMap } from "../../core/seq.ts";
import { cleanAsks } from "../search/asks.ts";
import { RunSetupError } from "../../kernel/runs/run-setup.ts";
import { SandboxStartError } from "../../kernel/agent/sandbox/sandbox.ts";
import { stageResult } from "../../loops/coding/tasks/stage-results.ts";
import { kindBrief } from "../../kernel/modules/plugins/catalog/formats.ts";
import { aiText } from "../../kernel/agent/ai/model-names.ts";
import { quietReason } from "../../kernel/agent/jobs/role.ts";
import type { App } from "../../core/app.ts";
import { all, one, run, withinTx } from "../../core/db.ts";
import { notify } from "../../kernel/asks/notify.ts";
import { findSpace, relatedIds } from "../../core/spaces.ts";
import { can, requirePerm } from "../../kernel/identity/permissions.ts";
import { refsVisible } from "../sources/findings.ts";
import { entryCite } from "../sources/shared/cites.ts";
import { entryExcerpt, entryLines, quoted } from "./entry-lines.ts";
import { runReadScope, runUser } from "../../kernel/identity/run-subjects.ts";
import { spaceJobUser } from "../../kernel/identity/space-jobs.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import { wikiWritesItself } from "./auto-writing.ts";
import { prepareWikiReading, wikiWriter } from "./reader.ts";
import { json, newId, now, truncate } from "../../core/util.ts";
import { createRun, getRun, ResumeRunAt, setRunOutput, type Run, type RunContext } from "../../kernel/agent/run/runs.ts";
import { recordSourceBatch, type SourcePassage } from "../../kernel/agent/runs/events.ts";
import type { RoleName } from "../../core/config.ts";
import { extractCites, folderOverview, listPages, pageBase, pageExists, readPage, appendLog } from "./store.ts";
import { addQuestions, getQuestion, lapseQuestions, listQuestions, nightlyQuestionCandidates, questionsText, RESOLVE_LIMIT, refsIn, updateQuestion, type QuestionInput } from "./questions.ts";
import { liveId } from "../../kernel/peers/live-citations.ts";
import { publishDraft } from "./pages/publish.ts";
import { codeSpaces, mermaidCheckable, sameTopicElsewhere, SOFT_LENGTH, textLength } from "./checks.ts";
import { correctionLessons } from "./corrections.ts";
import { editTask, reviseTask } from "./local-edit.ts";
import { reviewSection, writeSection, type gateAI } from "./outline/planning.ts";
import { gateDraft, heldPage } from "./outline/gate.ts";
import { askToContinue, type SampleSource } from "./outline/samples.ts";
import { addExam, EXAM_NOTICE, examines, examLine, examPage, type ExamTotals, type PageExam } from "./outline/exam.ts";

/** Checks of one page in one run: the first look and up to two after revisions. */
export const CHECK_ROUNDS = 3;
/** A page the plan named that was not written is tried this many times in all. */
export const WRITE_ATTEMPTS = 2;
/** A check whose checker ended without a conclusion (or failed) is run this many times in all. */
export const CHECK_ATTEMPTS = 2;
/** Findings about what the page says (it disagrees with its sources or the code); the others are about how it is written. */
export const FACT_KINDS = new Set(["cite", "code", "negative", "conflict"]);
/** 说法本身错了。引用没对准（ref）、少写了条件（gap）的也要改，但不算这一页写错。 */
export const isWrong = (f: Finding) => FACT_KINDS.has(f.kind) && (f.impact ?? "wrong") === "wrong";

export type PageBrief = { slug: string; title: string; kind: string; question: string; asks?: string[]; outline: string; entry_points: string[]; section?: string; who?: string; overlap?: { pages: string[]; decision: string; reason: string } };
export type Finding = { quote: string; kind: string; impact?: "wrong" | "ref" | "gap"; problem: string; basis: string; fix?: string; question?: string };
export type Draft = { base?: string | null; slug: string; title: string; summary: string; kind: string; section?: string; body: string; reason?: string; questions?: QuestionInput[]; asks?: string[]; replaceAsks?: boolean };
export type CheckRecord = {
  runId: string;
  at: string;
  /** passed: nothing left; open: findings the writer did not resolve; unchecked: the checker did not finish. */
  status: "passed" | "open" | "unchecked" | "off";
  rounds: number;
  /** Findings the checker raised before the last round that the last round no longer had. */
  fixed: number;
  /** write_page refusals the writer then fixed, and entries the host put back. */
  rejected: number;
  restored: number;
  open: Finding[];
  notes: string[];
  history: { round: number; findings: Finding[]; summary?: string }[];
  /** What was left out of the page because nobody was sure: its open questions (the writer's and the checker's). */
  questions?: string[];
  /** 核对之前拿问题考页面的结果（outline/exam.ts）。 */
  exam?: PageExam;
};

// ---------------------------------------------------------------- drafts

type WriteRunInput = { brief: PageBrief; /** 目录提纲的样张（outline/samples.ts）。 */ sample?: boolean; /** 核对之前先判该不该单独成页（outline/gate.ts）。 */ gate?: boolean; /** 不另写初稿，接着核对这次运行留下的草稿。 */ draftFrom?: string; distillEvidence?: boolean; instructions?: string; readSpaces?: string[]; verify?: boolean; generation?: string; attempt?: number; ai?: unknown; questionIds?: string[]; /** 只改指出的几处（local-edit.ts）。 */ edit?: boolean };

const verifyOn = async (app: App, spaceId: string, input: { verify?: boolean; draftFrom?: string }) => !!input.draftFrom || input.verify !== false && ((await findSpace(app, spaceId))?.settings as { wikiVerify?: boolean } | undefined)?.wikiVerify !== false;

/** The page a running writing run keeps as a draft instead of saving (its brief's page, when it is checked before saving). */
export async function draftTarget(app: App, runId: string | null | undefined, spaceId: string, slug: string) {
  if (!runId) return false;
  const r = await one<{ kind: string; status: string; space_id: string; input: string }>(app.db, "select kind, status, space_id, input from runs where id = ?", runId);
  if (!r || r.kind !== "wiki-write" || r.status !== "running" || r.space_id !== spaceId) return false;
  const input = json<WriteRunInput>(r.input, {} as WriteRunInput);
  return input.brief?.slug === slug && await verifyOn(app, spaceId, input);
}
export const draftOf = async (app: App, runId: string) => ((await getRun(app, runId)).output.draft as Draft | undefined) ?? null;
export async function saveDraft(app: App, runId: string, draft: Draft) {
  // Questions handed in with an earlier version of the page stay: a revision need not repeat them.
  const merged = new Map<string, QuestionInput>();
  for (const q of [...((await draftOf(app, runId))?.questions ?? []), ...(draft.questions ?? [])]) merged.set(q.question, q);
  const before = await draftOf(app, runId);
  const initial = (await getRun(app, runId)).output.wikiPageBase;
  const base = before ? before.base : draft.base !== undefined ? draft.base : typeof initial === "string" ? initial : null;
  draft = { ...draft, base, questions: [...merged.values()],
    asks: cleanAsks([...(draft.replaceAsks ? [] : before?.asks ?? []), ...(draft.asks ?? [])], draft.title, 8),
    replaceAsks: draft.replaceAsks ?? before?.replaceAsks };
  await setRunOutput(app, runId, { draft, drafts: (((await getRun(app, runId)).output.drafts as number | undefined) ?? 0) + 1 });
}

/** What write_page's checks did in a run: refusals by kind, and entries put back. */
export async function noteWriteCheck(app: App, runId: string | null | undefined, r: { rejected?: string[]; restored?: number }) {
  if (!runId || !await one(app.db, "select 1 from runs where id = ?", runId)) return;
  const prev = ((await getRun(app, runId)).output.writeChecks as { rejected?: Record<string, number>; restored?: number } | undefined) ?? {};
  const rejected = { ...(prev.rejected ?? {}) };
  for (const k of r.rejected ?? []) rejected[k] = (rejected[k] ?? 0) + 1;
  await setRunOutput(app, runId, { writeChecks: { rejected, restored: (prev.restored ?? 0) + (r.restored ?? 0) } });
}
/** How many times write_page refused this run's page for `kind` (a second lost-entries refusal puts the entries back instead). */
export const refusals = async (app: App, runId: string | null | undefined, kind: string) =>
  runId ? ((((await getRun(app, runId)).output.writeChecks as { rejected?: Record<string, number> } | undefined)?.rejected ?? {})[kind] ?? 0) : 0;

// ---------------------------------------------------------------- check records

const recordKey = (spaceId: string, slug: string) => `wiki-checks:${spaceId}/${slug}`;
export async function recordCheck(app: App, spaceId: string, slug: string, rec: CheckRecord) {
  const key = recordKey(spaceId, slug);
  const prev = json<CheckRecord[]>((await one<{ value: string }>(app.db, "select value from kv where key = ?", key))?.value, []);
  await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", key, JSON.stringify([rec, ...prev].slice(0, 10)));
}
/** A page's check records, newest first (also those kept under paths it had before it moved). */
export async function pageChecks(app: App, spaceId: string, slug: string): Promise<CheckRecord[]> {
  const keys = [slug, ...(await all<{ alias: string }>(app.db, "select alias from page_aliases where space_id = ? and slug = ?", spaceId, slug)).map((r) => r.alias)];
  return (await seqFlatMap(keys, async (k) => json<CheckRecord[]>((await one<{ value: string }>(app.db, "select value from kv where key = ?", recordKey(spaceId, k)))?.value, [])))
    .sort((a, b) => (a.at < b.at ? 1 : -1))
    .slice(0, 10);
}

// ---------------------------------------------------------------- one page

const READ_ONLY = new Set<RoleName>(["wiki-checker", "wiki-gate"]);

export async function role(ctx: RunContext, name: RoleName, spaceId: string, task: string, opts: { spaces?: string[]; readSpaces?: string[]; reuse?: boolean; ownAI?: boolean; addTools?: string[]; denyTools?: string[]; hostSlot?: string; ai?: Awaited<ReturnType<typeof gateAI>> }) {
  const { runRole } = await import("../../kernel/agent/run/runner.ts");
  const userId = await runUser(ctx.app, ctx.run.id);
  await requirePerm(ctx.app, userId, READ_ONLY.has(name) ? "space.read" : "wiki.write", spaceId);
  const readScope = opts.readSpaces && await runReadScope(ctx.app, ctx.run.id, opts.readSpaces);
  const r = await runRole(ctx.app, {
    role: name,
    hostSlot: opts.hostSlot,
    spaceId,
    spaces: opts.spaces,
    alsoRead: readScope,
    readScope,
    task,
    runId: ctx.run.id,
    signal: ctx.signal,
    onEvent: (e) => ctx.event(e.type, e),
    userId,
    reuseSession: opts.reuse,
    ownAI: opts.ownAI,
    ...opts.ai,
    addTools: opts.addTools,
    denyTools: opts.denyTools,
  });
  await run(ctx.app.db, "update runs set profile_id = coalesce(profile_id, ?) where id = ?", r.profileId, ctx.run.id);
  return r;
}

/** The lines a page cites, quoted for the checker (as much as fits). */
export async function citedExcerpts(app: App, body: string, userId: string, readSpaces: string[], budget = 14000, runId?: string) {
  const parts: string[] = [];
  const reads: SourcePassage[] = [];
  let used = 0;
  const seen = new Set<string>();
  const visible = new Map<string, boolean>();
  for (const c of extractCites(body)) {
    const key = `${c.ref}#${c.lineStart}-${c.lineEnd}`;
    if (seen.has(key)) continue;
    if (liveId(c.ref)) {
      // The checker's task is retained. Give it the address only, so its read checks current permissions.
      seen.add(key);
      parts.push(`在线引用 src:${c.ref}，请用 read_source 实时核对${c.lineStart ? `第 ${c.lineStart}–${c.lineEnd} 行` : "原文"}。`);
      continue;
    }
    // A share entry: its original's lines, only through the entry.
    const e = await entryCite(app, c.ref);
    const entry = e ? await entryExcerpt(app, e, c, userId, readSpaces) : undefined;
    if (entry === null || (entry === undefined && !await refsVisible(app, userId, [`src:${c.ref}`], readSpaces, visible))) continue;
    seen.add(key);
    let part = entry;
    let passage: SourcePassage | undefined;
    if (part === undefined) {
      const s = await one<{ id: string; title: string; text: string; updated_at: string }>(app.db, "select id, title, text, updated_at from sources where id = ? and deleted_at is null", c.ref);
      if (!s) continue;
      const { a, b, quote } = quoted(s.text, c);
      if (quote) passage = { source: s.id, from: a, to: b, version: s.updated_at };
      part = `### src:${s.id}#L${a}-L${b}（${s.title}）\n${quote}`;
    }
    if (used + part.length > budget) {
      parts.push(`（还有引用没有列出，用 read_source 读）`);
      break;
    }
    used += part.length;
    if (passage) reads.push(passage);
    parts.push(part);
  }
  if (runId) await recordSourceBatch(app, runId, reads);
  return parts.join("\n\n");
}

/**
 * A published page looked at by the checker alone (the nightly audit, quality/audit.ts): the same
 * material a draft's check gets, in the audit's own run, with nobody to hand the findings back to.
 * Returns the findings, or null when the checker did not hand any conclusion in.
 */
export async function checkPublished(ctx: RunContext, spaceId: string, page: { slug: string; title: string; summary: string; kind: string; body: string }, readSpaces: string[], focus = ""): Promise<{ findings: Finding[]; summary?: string; ai: string } | null> {
  const slot = `wiki/published/${spaceId}/${page.slug}`;
  const userId = await runUser(ctx.app, ctx.run.id);
  await requirePerm(ctx.app, userId, "space.read", spaceId);
  readSpaces = await runReadScope(ctx.app, ctx.run.id, readSpaces);
  return stageResult(ctx, slot, `《${page.title}》核对`, async () => {
    const app = ctx.app;
    const draft: Draft = { slug: page.slug, title: page.title, summary: page.summary, kind: page.kind, body: page.body };
    const brief: PageBrief = { slug: page.slug, title: page.title, kind: page.kind, question: page.summary || page.title, outline: "", entry_points: [] };
    const r = await check(ctx, spaceId, [await checkerTask(ctx, userId, spaceId, brief, draft, readSpaces, 1, [], "", [], true), focus].filter(Boolean).join("\n\n"), readSpaces, slot);
    if (!r.got && r.error) throw new Error(r.error);
    return r.got ? { ...r.got, ai: r.ai } : null;
  });
}

const CHECK_AGAIN = "上一次核对结束时没有交结论。这次核对完一定要调用 submit_page_check 交结论（没有问题就交空的 findings），只写在回复里不算。";

/**
 * One check by the checker role. A checker that ends its turn without handing a conclusion in, or
 * fails, is the system's own trouble (a turn that stopped early, a backend hiccup): it is run once
 * more before the page counts as unchecked. `got` null: still nothing (`error` when the last try threw).
 */
async function check(ctx: RunContext, spaceId: string, task: string, readSpaces: string[], hostSlot = "wiki/check") {
  let error = "";
  let ai = "";
  for (let attempt = 1; attempt <= CHECK_ATTEMPTS; attempt++) {
    const slot = `${hostSlot}/${attempt}`;
    if ((await getRun(ctx.app, ctx.run.id)).output.pageCheckSlot !== slot) await setRunOutput(ctx.app, ctx.run.id, { pageCheck: null, pageCheckSlot: slot });
    error = "";
    try {
      // The same role also audits source levels. That owner-only hand-in is unrelated to a page check.
      const r = await role(ctx, "wiki-checker", spaceId, attempt === 1 ? task : `${CHECK_AGAIN}\n\n${task}`, {
        spaces: [spaceId], readSpaces, ownAI: true, hostSlot: slot, denyTools: ["submit_level_check"],
      });
      // IDs, as the audit keeps the writer's (quality/audit.ts): the quality page reads both by name.
      ai = aiText(r.ai);
    } catch (e) {
      if (ctx.signal.aborted || e instanceof ResumeRunAt) throw e;
      error = truncate((e as Error).message, 120);
      if (e instanceof RunSetupError || e instanceof SandboxStartError) return { got: null, ai, error, attempts: attempt };
    }
    const got = (await getRun(ctx.app, ctx.run.id)).output.pageCheck as { findings: Finding[]; summary?: string } | null | undefined;
    if (got) return { got, ai, error: "" };
    if (attempt < CHECK_ATTEMPTS) ctx.event("status", { text: error ? `核对出错，再试一次：${error}` : "核对角色没有交结论，再让它核一次" });
  }
  return { got: null, ai, error };
}

async function checkerTask(ctx: RunContext, userId: string, spaceId: string, brief: PageBrief, draft: Draft, readSpaces: string[], round: number, history: CheckRecord["history"], writerReply: string, notes: string[], published = false) {
  const { app } = ctx;
  const related = (await relatedIds(app, spaceId)).filter((id) => readSpaces.includes(id));
  const relatedPages = (await seqMap(related, async (id) => {
      const pages = await listPages(app, id, userId);
      if (!pages.length) return "";
      return `空间 ${id}（${(await findSpace(app, id))?.name ?? id}）：\n${pages.length > 60 ? `${folderOverview(pages)}\n页面多，用 list_pages(space="${id}", folder=…) 或 search 找同主题的` : pages.map((p) => `- [[${id}:${p.slug}]] ${p.title}`).join("\n")}`;
    }))
    .filter(Boolean);
  const same = await sameTopicElsewhere(app, spaceId, draft.title, readSpaces);
  const view = ctx.run.input.oldEvidence ? await showOldDraft(app, ctx.run.id, userId, spaceId, draft, [userId], readSpaces) : null;
  const len = textLength(draft.body);
  return [
    published
      ? `抽检空间 ${spaceId} 已发布的页面 ${draft.slug}「${draft.title}」（类型 ${draft.kind}）。下面说的“草稿”就是这一页现在的正文；照核对草稿的标准逐条看，结论照常用 submit_page_check 交，没有人会当场改，所以每条写清原句和依据。`
      : `核对空间 ${spaceId} 的页面草稿 ${draft.slug}「${draft.title}」（类型 ${draft.kind}，第 ${round} 轮核对）。它还没有发布。`,
    `这页要回答：${brief.question}`,
    await reviewSection(app, spaceId, brief, draft),
    await correctionLessons(app, spaceId),
    `## 草稿全文\n\n${view?.shown ?? draft.body}`,
    `## 草稿引用的材料行（宿主按引用摘出）\n\n${[await citedExcerpts(app, draft.body, userId, readSpaces, undefined, ctx.run.id), view?.notes].filter(Boolean).join("\n\n") || "（草稿没有可读的引用材料）"}`,
    `## 可以查的代码空间\n\n${(await codeSpaces(app, spaceId, readSpaces)).join("、")}`,
    relatedPages.length ? `## 相关空间已有的页面\n\n${relatedPages.join("\n\n")}` : "相关空间还没有页面。",
    same.length ? `标题相近的页面（先读它们，看是不是同一主题）：${same.map((p) => `${p.space}:${p.slug}「${p.title}」`).join("、")}` : "",
    len > SOFT_LENGTH ? `正文约 ${len} 字，超过 ${SOFT_LENGTH}：宿主已经记了一条 length，你看清它该怎么拆（按用户的哪几个问题、哪些段落是流水记录该移出），写进你那一条 length 的建议里。` : "",
    notes.length ? `宿主写入时的提示：\n${notes.map((n) => `- ${n}`).join("\n")}` : "",
    history.length
      ? `## 之前几轮提的问题\n\n${history.map((h) => `第 ${h.round} 轮：\n${h.findings.map((f, i) => `${i + 1}. [${f.kind}] “${f.quote}” —— ${f.problem}`).join("\n") || "（无）"}`).join("\n\n")}\n\n写作者的回复：\n${writerReply || "（没有说明）"}\n\n只提这一版里仍然存在的问题；写作者给了依据反驳的，看依据成不成立。`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * The wiki-write handler: the writer writes (a draft, when the page is checked), the checker looks,
 * the writer revises, the page is saved with its check record.
 */
export async function writeAndVerify(ctx: RunContext) {
  const app = ctx.app;
  const spaceId = ctx.run.spaceId!;
  const input = ctx.run.input as WriteRunInput;
  const { brief, instructions } = input;
  const { userId, readSpaces, indexes } = await prepareWikiReading(ctx, input.readSpaces ?? [spaceId]);
  const verify = await verifyOn(app, spaceId, input);
  if (indexes.synced.length) ctx.event("status", { text: `已同步代码索引：${indexes.synced.join("、")}` });
  const exists = pageExists(app, spaceId, brief.slug);
  if (ctx.run.output.wikiPageBase === undefined && !input.draftFrom && !ctx.run.output.draft)
    await setRunOutput(app, ctx.run.id, { wikiPageBase: pageBase(app, spaceId, brief.slug) });
  const pagesNow = await listPages(app, spaceId, userId);
  const same = await sameTopicElsewhere(app, spaceId, brief.title, readSpaces);
  const pageQuestions = await listQuestions(app, { spaceId, page: brief.slug, status: ["open", "needs-owner", "answered"], limit: RESOLVE_LIMIT });
  // Chats this page is to be written from (the plan's entry points, the owner's words) or already cites:
  // their profiles and what 整理 found, with the lines cited, instead of reading the chats whole.
  const cited = exists ? (await all<{ source_id: string }>(app.db, "select distinct c.source_id from page_cites c join pages p on p.id = c.page_id where p.space_id = ? and p.slug = ?", spaceId, brief.slug)).map((r) => r.source_id) : [];
  const { chatBrief, sourceIdsIn } = await import("../sources/intake/chat-brief.ts");
  const chats = await chatBrief(app, [...sourceIdsIn(...(brief.entry_points ?? []), instructions), ...cited], { userId, scope: readSpaces });
  const entryRefs = await entryLines(app, spaceId, exists ? brief.slug : null, [...(brief.entry_points ?? []), instructions], userId, readSpaces);
  const task = [
    `页面：${brief.slug}「${brief.title}」（类型：${brief.kind}）`,
    kindBrief(spaceId, brief.kind),
    `用户问题：${brief.question}`,
    ...(brief.asks?.length ? [`供核对的用户问法：${brief.asks.join("；")}`] : []),
    `讲解路线：${brief.outline}`,
    `调查入口：${(brief.entry_points ?? []).join("、") || "自行调查"}`,
    await writeSection(app, spaceId, brief, input.sample),
    exists ? "这个页面已经存在：先 read_page，保留仍然正确且有用的内容，在此基础上改进。" : "",
    brief.overlap ? `相关空间已有同主题的页面 ${brief.overlap.pages.join("、")}，规划决定本空间仍写这一页：${brief.overlap.reason}。先读那几页，它们讲过的部分链接过去，这页只写本空间特有的。` : "",
    same.length && !brief.overlap ? `相关空间已有标题相近的页面：${same.map((p) => `[[${p.space}:${p.slug}|${p.title}]]`).join("、")}：先读，同一件事就链接过去，只写本空间特有的。` : "",
    instructions ? `本人的补充要求：${instructions}` : "",
    chats,
    entryRefs,
    pageQuestions.length ? `这页挂着的未决问题（不在页面里）：先自己查（代码、材料；标着“上次查过”的重点看那之后新进来或改过的材料），查清了就写进页面并用 settle_wiki_question 标成 resolved；材料里查不到的标成 needs-owner，给出 importance，note 写查过哪里、该问谁（它留在这页上，以后有人用到时再确认，不会为它去问本人）；已有回答的照回答写：\n${questionsText(pageQuestions)}` : "",
    verify ? "提交后页面先作为草稿，由核对角色逐条对照材料和代码核对；核对提出的问题会交回给你改，改完才发布。" : "",
    verify && await examines(ctx, brief.slug, brief.kind) ? EXAM_NOTICE : "",
    "只改本次指定的页面。相关主题先读已有页面，能打开再链接。其他页面：\n" +
      (pagesNow.length > 80 ? `${folderOverview(pagesNow)}\n页面太多没有逐个列出：用 list_pages(folder=…) 看相关目录。` : pagesNow.map((p) => `- [[${p.slug}]] ${p.title}`).join("\n")),
  ]
    .filter(Boolean)
    .join("\n\n");
  const kept = input.edit && exists ? await readPage(app, spaceId, brief.slug) : null;
  const activeWriter = { stage: (await getRun(app, ctx.run.id)).output.wikiWriterStage, draft: await draftOf(app, ctx.run.id) };
  const writer = async (t: string, stage: string) => {
    const saved = await stageResult(ctx, stage, "Wiki 写作阶段", async () => {
      if (activeWriter.stage === stage && activeWriter.draft) await setRunOutput(app, ctx.run.id, { draft: activeWriter.draft });
      await setRunOutput(app, ctx.run.id, { wikiWriterStage: stage });
      const result = await role(ctx, "wiki-writer", spaceId, t, {
        spaces: [spaceId], readSpaces, reuse: true, hostSlot: stage,
        addTools: input.distillEvidence ? ["read_run", "stay_quiet"] : ["stay_quiet"],
        denyTools: input.distillEvidence ? ["add_asks", "list_skills", "save_skill"] : ["add_asks"],
      });
      return { result, draft: await draftOf(app, ctx.run.id) };
    });
    if (saved.draft) await setRunOutput(app, ctx.run.id, { draft: saved.draft });
    const missing = await quietReason(app, ctx.run.id);
    return { text: saved.result.text, skipped: missing ? { quiet: true, published: false, summary: missing } : null };
  };
  if (input.draftFrom && !await draftOf(app, ctx.run.id)) await setRunOutput(app, ctx.run.id, { draft: await draftOf(app, input.draftFrom) });
  let reply = input.draftFrom ? { text: "", skipped: null } : await writer(kept ? editTask({ slug: kept.slug, kind: brief.kind, title: kept.meta.title, summary: kept.meta.summary ?? "", body: kept.body }, instructions ?? "") : task, "wiki/initial");
  if (verify && !reply.skipped && !await draftOf(app, ctx.run.id)) reply = await writer(`你还没有用 write_page 提交页面 ${brief.slug}。按上面的计划写完并提交；被拒绝的话按返回的原因改了再提交。`, "wiki/submit");
  if (reply.skipped) return reply.skipped;
  if (!verify) {
    if (!pageExists(app, spaceId, brief.slug)) throw new Error(`写作结束但没有提交页面 ${brief.slug}`);
    await recordCheck(app, spaceId, brief.slug, { runId: ctx.run.id, at: now(), status: "off", rounds: 0, fixed: 0, ...await writeCounts(app, ctx.run.id), open: [], notes: indexes.notes, history: [] });
    return { summary: reply.text.trim(), page: `${spaceId}/${brief.slug}`, published: true, check: "off", notes: indexes.notes };
  }
  const first = await draftOf(app, ctx.run.id);
  if (!first) throw new Error(`写作结束但没有提交页面 ${brief.slug}`);
  const held = !exists && await gateDraft(ctx, brief, first, userId, readSpaces);
  if (held) return held;
  const examined = await examPage(ctx, brief, writer, (id, label, work) => stageResult(ctx, id, label, work));
  reply = examined.reply ?? reply;
  if (reply.skipped) return reply.skipped;
  const history: CheckRecord["history"] = [];
  const notes = [...indexes.notes];
  let status: CheckRecord["status"] = "passed";
  let open: Finding[] = [];
  let raised = 0;
  const fromChecker = new Map<string, QuestionInput>();
  for (let round = 1; round <= CHECK_ROUNDS; round++) {
    const draft = (await draftOf(app, ctx.run.id))!;
    const checkScope = await runReadScope(app, ctx.run.id, input.readSpaces ? readSpaces : [spaceId, ...await relatedIds(app, spaceId)]);
    /** A page of which only the paragraphs whose evidence was deleted were written (context/erasure/rewrite.ts): what to look at. */
    const checkOnly = (await getRun(app, ctx.run.id)).output.checkOnly as string | undefined;
    const checked = await stageResult(ctx, `wiki/check/${round}`, `Wiki 第 ${round} 轮核对`, async () => check(ctx, spaceId, await checkerTask(ctx, userId, spaceId, brief, draft, checkScope, round, history, round > 1 ? reply.text : "", [...(((await getRun(app, ctx.run.id)).output.writeNotes as string[] | undefined) ?? []), ...(/```\s*mermaid/i.test(draft.body) && !(await mermaidCheckable()) ? ["宿主这次没能检查 mermaid 图的语法（mermaid 没有加载成功），请按第 8 条看一下图"] : [])]) + (checkOnly ? `\n\n${checkOnly}` : ""), checkScope, `wiki/check/${round}`));
    const got = checked.got;
    if (!got) {
      // Published as it is and marked unchecked: the nightly audit takes such pages first (quality/audit.ts).
      notes.push(checked.error ? `核对没有完成（试了 ${checked.attempts ?? CHECK_ATTEMPTS} 次：${checked.error}）` : `核对没有完成（核对角色 ${CHECK_ATTEMPTS} 次都没有交结论）`);
      status = "unchecked";
      break;
    }
    // Length is not the checker's call: over the limit, the host says so itself every round.
    const len = textLength(draft.body);
    const longPage = !checkOnly && !/(^|\/)index$/.test(draft.slug) && draft.kind !== "index" && len > SOFT_LENGTH;
    if (longPage && !got.findings.some((f) => f.kind === "length")) got.findings.push({ quote: "（整页）", kind: "length", problem: `正文约 ${len} 字，超过 ${SOFT_LENGTH}，一页只回答一个问题`, basis: "宿主按正文字数统计（不计链接地址）", fix: "收窄到本页的问题，保留必要步骤、例外和依据。只链接已发布的页面，其他选题在回复中提出" });
    for (const f of got.findings) if (f.kind === "unsure") fromChecker.set((f.question ?? f.problem).trim(), { question: (f.question ?? f.problem).trim(), why: f.problem, refs: refsIn(`${f.basis} ${f.quote}`) });
    history.push({ round, findings: got.findings, summary: got.summary });
    ctx.event("status", { text: got.findings.length ? `核对第 ${round} 轮：${got.findings.length} 个问题` : `核对第 ${round} 轮：没有问题` });
    if (!got.findings.length) {
      open = [];
      break;
    }
    if (round === CHECK_ROUNDS) {
      open = got.findings;
      status = "open";
      break;
    }
    raised += got.findings.length;
    reply = await writer(reviseTask(draft, got.findings, round, !!kept), `wiki/revise/${round}`);
    if (reply.skipped) return reply.skipped;
  }
  // Raised before a revision and no longer there afterwards (roughly: an open one may be an old one still standing).
  const fixed = status === "open" ? Math.max(0, raised - open.length) : raised;
  const draft = (await draftOf(app, ctx.run.id))!;
  const { page: p, existed } = await publishDraft(app, {
    userId, runId: ctx.run.id, spaceId, slug: brief.slug, readSpaces, draft, rounds: history.length, open: open.length,
  });
  appendLog(app, spaceId, `${existed ? "更新" : "新建"} [[${p.slug}]]${draft.reason ? "：" + draft.reason : ""}（核对 ${history.length} 轮${open.length ? `，${open.length} 条未解决` : ""}）`);
  await app.emit({ type: "run-event", runId: ctx.run.id, seq: -1, event: { type: "change", data: { entity: "page", id: p.id }, at: now() } });
  // What was left out of the page goes to its open questions; answers this run was given to write in are done.
  await addQuestions(app, spaceId, p.slug, draft.questions ?? [], { source: "writer", runId: ctx.run.id });
  await addQuestions(app, spaceId, p.slug, [...fromChecker.values()], { source: "checker", runId: ctx.run.id });
  for (const id of input.questionIds ?? []) {
    const q = await getQuestion(app, id);
    if (q?.status === "answered") await updateQuestion(app, id, { status: "resolved", note: `${q.note || "有了答案"}；已写进页面` });
  }
  const questions = [...(draft.questions ?? []).map((q) => q.question), ...fromChecker.keys()];
  const rec: CheckRecord = { runId: ctx.run.id, at: now(), status, rounds: history.length, fixed, ...await writeCounts(app, ctx.run.id), open, notes, history, questions: [...new Set(questions)].filter(Boolean), exam: examined.exam };
  await recordCheck(app, spaceId, p.slug, rec);
  return { summary: reply.text.trim(), page: p.id, published: true, check: status, rounds: history.length, open: open.length, notes };
}

async function writeCounts(app: App, runId: string) {
  const w = ((await getRun(app, runId)).output.writeChecks as { rejected?: Record<string, number>; restored?: number } | undefined) ?? {};
  return { rejected: Object.values(w.rejected ?? {}).reduce((a, b) => a + b, 0), restored: w.restored ?? 0 };
}

// ---------------------------------------------------------------- a generation

type GenPage = { slug: string; title: string; runs: string[] };
export type Generation = { id: string; spaceId: string; userId: string; planRunId?: string; startedAt: string; pages: GenPage[]; notes: string[]; resolveRunId?: string; reportedAt?: string; report?: GenerationReport; notify?: boolean; /** 这一批是样张，写完问人要不要接着写（outline/samples.ts）。 */ samples?: SampleSource };
export type GenerationReport = {
  written: { slug: string; title: string }[];
  fixed: number;
  rejected: number;
  restored: number;
  /**
   * Sentences the checker faulted on the facts in the last round and in the one before it: the writer
   * did not change them, or could not make them hold. The one thing a generation tells the owner.
   */
  conflicts: { slug: string; title: string; text: string }[];
  /** Other findings left on the published pages (raised in the last round only, or about the writing): in each page's check record. */
  otherOpen: number;
  /** Pages published without a finished check: left to the nightly audit. */
  unchecked: { slug: string; title: string }[];
  missing: { slug: string; title: string; reason: string }[];
  /** 判了不单独成页的，草稿留在 `runId` 里。 */
  held: { slug: string; title: string; runId: string; into?: { slug: string; title: string }; reason: string }[];
  notes: string[];
  exam?: ExamTotals;
  /** Open questions the pages left: settled by an agent, or still on their pages. */
  resolvedByAgent: number;
  questionsLeft: number;
};

const genKey = (id: string) => `wiki-gen:${id}`;
export const getGeneration = async (app: App, id: string) => json<Generation | null>((await one<{ value: string }>(app.db, "select value from kv where key = ?", genKey(id)))?.value, null);
async function saveGeneration(app: App, g: Generation) {
  await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", genKey(g.id), JSON.stringify(g));
}
const patchInput = async (app: App, runId: string, patch: Record<string, unknown>) => {
  const r = await one<{ input: string }>(app.db, "select input from runs where id = ?", runId);
  if (r) await run(app.db, "update runs set input = ? where id = ?", JSON.stringify({ ...json<Record<string, unknown>>(r.input, {}), ...patch }), runId);
};

/** A generation's writing runs, queued together: settled (and reported) when the last one ends. */
export async function startGeneration(app: App, input: { id?: string; spaceId: string; userId?: string | null; planRunId?: string; notes?: string[]; notify?: boolean; samples?: SampleSource; writes: { slug: string; title: string; runId: string }[] }) {
  return withinTx(app.db, async () => {
    const g: Generation = { id: input.id ?? newId("wg"), spaceId: input.spaceId, userId: input.userId ?? await runUser(app, input.planRunId ?? input.writes[0]?.runId ?? null), planRunId: input.planRunId, startedAt: now(), pages: input.writes.map((w) => ({ slug: w.slug, title: w.title, runs: [w.runId] })), notes: input.notes ?? [] };
    g.notify = input.notify;
    g.samples = input.samples;
    await saveGeneration(app, g);
    for (const w of input.writes) await patchInput(app, w.runId, { generation: g.id });
    return g;
  });
}

/** Questions the generation's writing runs left (by the run that recorded them). */
async function generationQuestions(app: App, g: Generation) {
  const runs = g.pages.flatMap((p) => p.runs);
  if (!runs.length) return [];
  return (await all<{ id: string }>(app.db, `select id from wiki_questions where space_id = ? and run_id in (${runs.map(() => "?").join(",")})`, g.spaceId, ...runs)).map((r) => r.id);
}

/**
 * Called when a writing or investigating run ends (runs.ts). Once all of a generation's writing runs
 * are done: a page that was not written is tried once more; then the questions the pages left are
 * investigated by an agent first (`wiki-resolve`); then one report goes out.
 */
export async function settleWikiRun(app: App, r: Run) {
  if (!moduleEnabled("wiki")) return null;
  if (r.kind === "wiki-resolve") {
    const g = (r.input as { generation?: string }).generation ? await getGeneration(app, String((r.input as { generation?: string }).generation)) : null;
    return g && !g.reportedAt ? await finish(app, g) : null;
  }
  if (r.kind !== "wiki-write" || !r.spaceId) return null;
  const input = r.input as WriteRunInput;
  const g: Generation = (input.generation && await getGeneration(app, input.generation)) || {
    id: `solo-${r.id}`, spaceId: r.spaceId, userId: await runUser(app, r.id), startedAt: r.createdAt, notes: [],
    pages: [{ slug: input.brief.slug, title: input.brief.title, runs: [r.id] }],
  };
  if (g.reportedAt || g.resolveRunId) return g.report ?? null;
  const runs = (await seqMap(g.pages.flatMap((p) => p.runs), (id) => one<{ id: string; status: string }>(app.db, "select id, status from runs where id = ?", id))).filter(Boolean) as { id: string; status: string }[];
  if (runs.some((x) => x.status === "queued" || x.status === "running")) return null;
  if (!await can(app, g.userId, "wiki.write", g.spaceId)) return finish(app, g);
  // Pages the plan named that were not written: once more, unless someone cancelled them.
  let retried = false;
  for (const p of g.pages) {
    const last = await getRun(app, p.runs.at(-1)!);
    const finished = last.status === "done" && (last.output.stayQuiet || heldPage(last) || pageExists(app, g.spaceId, p.slug));
    if (finished || last.status === "cancelled" || last.output.setupFault || p.runs.length >= WRITE_ATTEMPTS) continue;
    const again = await createRun(app, { kind: "wiki-write", spaceId: g.spaceId, title: `重写：${p.title}（上次没有写成）`, input: { ...last.input, attempt: p.runs.length + 1, generation: g.id.startsWith("solo-") ? undefined : g.id }, parentId: last.parentId, userId: g.userId });
    p.runs.push(again.id);
    retried = true;
  }
  if (retried) {
    // A single page's retry gets a generation of its own, so it is reported when it ends.
    if (g.id.startsWith("solo-")) g.id = newId("wg");
    await saveGeneration(app, g);
    for (const p of g.pages) await patchInput(app, p.runs.at(-1)!, { generation: g.id });
    return null;
  }
  // Questions nobody has looked into yet: an agent first (code and originals often settle them).
  const open = await listQuestions(app, { spaceId: g.spaceId, ids: await generationQuestions(app, g), status: ["open"], limit: RESOLVE_LIMIT });
  if (open.length) {
    if (g.id.startsWith("solo-")) g.id = newId("wg");
    const resolve = await createRun(app, { kind: "wiki-resolve", spaceId: g.spaceId, title: `查清未决问题（${open.length} 个）`, input: { questionIds: open.map((q) => q.id), generation: g.id }, parentId: g.planRunId ?? r.parentId, userId: g.userId });
    g.resolveRunId = resolve.id;
    await saveGeneration(app, g);
    return null;
  }
  return finish(app, g);
}

async function finish(app: App, g: Generation) {
  const report = await generationReport(app, g);
  g.report = report;
  g.reportedAt = now();
  await saveGeneration(app, g);
  // 样张写完了：不发普通的汇报，问人要不要照着写其余的页。
  if (g.samples) await askToContinue(app, g.spaceId, g.samples, reportText(g, report));
  else if (g.notify !== false && await can(app, g.userId, "space.read", g.spaceId)) await deliverReport(app, g, report);
  if (g.planRunId && await one(app.db, "select 1 from runs where id = ?", g.planRunId)) await setRunOutput(app, g.planRunId, { report: g.report });
  await saveGeneration(app, g);
  return g.report;
}

export async function generationReport(app: App, g: Generation): Promise<GenerationReport> {
  const report: GenerationReport = { written: [], fixed: 0, rejected: 0, restored: 0, conflicts: [], otherOpen: 0, unchecked: [], missing: [], held: [], notes: [...g.notes], resolvedByAgent: 0, questionsLeft: 0 };
  for (const p of g.pages) {
    const last = await getRun(app, p.runs.at(-1)!);
    // Refusals and fixes over every attempt.
    for (const id of p.runs) {
      const w = ((await getRun(app, id)).output.writeChecks as { rejected?: Record<string, number>; restored?: number } | undefined) ?? {};
      report.rejected += Object.values(w.rejected ?? {}).reduce((a, b) => a + b, 0);
      report.restored += w.restored ?? 0;
    }
    if (last.status === "done" && last.output.stayQuiet) {
      report.notes.push(`「${p.title}」材料不足，暂缓写作。${last.output.stayQuiet}`);
      continue;
    }
    const held = last.status === "done" && heldPage(last);
    if (held) {
      const into = held.page && (await listPages(app, g.spaceId)).find((x) => x.slug === held.page);
      report.held.push({ slug: p.slug, title: p.title, runId: last.id, ...(into && { into: { slug: into.slug, title: into.title } }), reason: held.reason });
      continue;
    }
    if (!(last.status === "done" && pageExists(app, g.spaceId, p.slug))) {
      report.missing.push({ slug: p.slug, title: p.title, reason: last.status === "cancelled" ? "写作被取消" : truncate(last.error ?? "写作结束但没有提交页面", 160) });
      continue;
    }
    report.written.push({ slug: p.slug, title: p.title });
    const rec = (await pageChecks(app, g.spaceId, p.slug)).find((c) => c.runId === last.id);
    if (!rec) continue;
    report.fixed += rec.fixed;
    if (rec.exam) report.exam = addExam(report.exam, rec.exam);
    const stuck = standoffs(rec);
    for (const f of stuck) report.conflicts.push({ slug: p.slug, title: p.title, text: `${truncate(f.problem, 160)}（原句“${truncate(f.quote, 40)}”）` });
    report.otherOpen += rec.open.filter((f) => f.kind !== "unsure").length - stuck.length;
    if (rec.status === "unchecked") report.unchecked.push({ slug: p.slug, title: p.title });
    for (const n of rec.notes) if (!n.startsWith("核对") && !report.notes.includes(n)) report.notes.push(n);
  }
  const qs = await listQuestions(app, { spaceId: g.spaceId, ids: await generationQuestions(app, g), status: ["open", "needs-owner", "answered", "resolved", "dropped"] });
  report.resolvedByAgent = qs.filter((q) => q.status === "resolved").length;
  report.questionsLeft = qs.filter((q) => q.status === "open" || q.status === "needs-owner").length;
  return report;
}

/**
 * Findings of the last round the round before already had: the same sentence, faulted on the facts
 * both times. Most pages end their last round with a few findings the writer never saw (the checker
 * finds new ones every round); those are routine and stay in the record. These are the ones a second
 * revision did not move.
 */
export function standoffs(rec: CheckRecord): Finding[] {
  if (rec.status !== "open" || rec.history.length < 2) return [];
  const before = new Set(rec.history.at(-2)!.findings.filter(isWrong).map((f) => f.quote.trim()));
  return rec.open.filter((f) => isWrong(f) && before.has(f.quote.trim()));
}

const pageLink = (spaceId: string, slug: string) => `#/wiki/${encodeURIComponent(spaceId)}/${slug.split("/").map(encodeURIComponent).join("/")}`;
export const questionsLink = (spaceId: string) => `#/wiki/${encodeURIComponent(spaceId)}?questions=1`;
/** A page named by its title, as a link: the web opens the page, a chat app gets a share link or the title alone (channels/citations.ts). */
const pageRef = (spaceId: string, p: { slug: string; title: string }) => `[[${spaceId}:${p.slug}|${p.title.replace(/[[\]|\n]/g, " ").trim() || p.slug}]]`;

/** What a generation's record says, in the owner's words: no tool names, no routes, pages by their titles. */
export function reportText(g: Generation, r: GenerationReport) {
  const ref = (p: { slug: string; title: string }) => pageRef(g.spaceId, p);
  const lines: string[] = [];
  if (r.conflicts.length) {
    const shown = r.conflicts.slice(0, 8);
    lines.push(
      `这几处核对连着两轮都认为和材料或代码对不上，写作没有改掉，页面已经照常发布：\n${shown.map((c) => `- ${ref(c)}：${c.text}`).join("\n")}${r.conflicts.length > shown.length ? `\n- 另有 ${r.conflicts.length - shown.length} 处，在各页右栏的“核对”里` : ""}`,
      "你知道哪边对的话，在那一页点“这页有错”或直接告诉我；不处理也可以，下次重写这页时会再核。",
    );
  }
  if (r.written.length) lines.push(`写了 ${r.written.length} 页：${r.written.slice(0, 12).map(ref).join("、")}${r.written.length > 12 ? " 等" : ""}。`);
  if (r.held.length) lines.push(`没有单独成页的 ${r.held.length} 页：\n${r.held.map((h) => `- [${h.title}](#/runs/${h.runId})${h.into ? `，并进 ${ref(h.into)}` : ""}：${h.reason}`).join("\n")}`, "草稿都留着，点开那一页的运行记录可以选“还是发布”。");
  const auto = r.fixed + r.rejected + r.restored;
  if (r.exam) lines.push(examLine(r.exam));
  if (auto) lines.push(`自动修了 ${auto} 处：写入时拦下 ${r.rejected} 处、核对后改正 ${r.fixed} 处${r.restored ? `、补回入口 ${r.restored} 处` : ""}。`);
  if (r.resolvedByAgent) lines.push(`写作时拿不准的 ${r.resolvedByAgent} 个问题已经查清，写进了页面。`);
  if (r.otherOpen) lines.push(`最后一轮核对还提了 ${r.otherOpen} 条意见没来得及改，记在各页右栏的“核对”里。`);
  if (r.unchecked.length) lines.push(`${r.unchecked.length} 页这次没有核对完（${r.unchecked.slice(0, 6).map(ref).join("、")}${r.unchecked.length > 6 ? " 等" : ""}），已经标成“没有核对完”，留给夜间抽检再核。`);
  const tried = r.missing.every(m => g.pages.some(p => p.slug === m.slug && p.runs.length >= WRITE_ATTEMPTS));
  if (r.missing.length) lines.push(`${r.missing.length} 页${tried ? `试了 ${WRITE_ATTEMPTS} 次` : ""}没写成：${r.missing.slice(0, 6).map((m) => `「${m.title}」（${m.reason}）`).join("；")}${r.missing.length > 6 ? " 等" : ""}。`);
  if (r.notes.length) lines.push(r.notes.slice(0, 10).map((n) => `- ${n}`).join("\n"));
  if (r.questionsLeft) lines.push(`有 ${r.questionsLeft} 个点没查清，没有写进页面，留在[未决问题清单](${questionsLink(g.spaceId)})里：以后有人用到这几页时再确认，新材料里有答案时会补上。`);
  // A paragraph each: a line right after a list would be read as part of its last entry.
  return lines.join("\n\n");
}

/**
 * Writing pages is routine: the record goes to the web's notifications and pushes nothing. The
 * system's own trouble (a check that did not finish, a page not written after its retry) is in the
 * record, not the owner's to do. Only a standoff over the facts is told, with the day's non-urgent things.
 */
async function deliverReport(app: App, g: Generation, r: GenerationReport) {
  const name = (await findSpace(app, g.spaceId))?.name ?? g.spaceId;
  const pages = new Set(r.conflicts.map((c) => c.slug)).size;
  try {
    await notify(app, {
      title: pages ? `Wiki「${name}」有 ${pages} 页的说法和材料对不上，写作没改掉` : r.written.length ? `Wiki「${name}」写完了 ${r.written.length} 页` : r.held.length ? `Wiki「${name}」有 ${r.held.length} 页没有单独成页` : `Wiki「${name}」这次没有写成页面`,
      body: reportText(g, r),
      link: r.conflicts[0] ? pageLink(g.spaceId, r.conflicts[0].slug) : `#/wiki/${encodeURIComponent(g.spaceId)}`,
      userId: g.userId,
      runId: g.planRunId ?? null,
      urgency: pages ? "later" : "silent",
    });
  } catch (e) {
    console.warn(`[omem] Wiki 生成报告发送失败：${(e as Error).message}`);
  }
}

/** For the plan's writer runs: pages in the generation not yet written, by slug (tests and read_run). */
export const generationOf = async (app: App, runId: string) => {
  const id = ((await getRun(app, runId)).input as { generation?: string }).generation;
  return id ? await getGeneration(app, id) : null;
};

// ---------------------------------------------------------------- answers and investigations

/**
 * Answers go into the pages: one writing run per page, told the questions and answers (a generation
 * of its own, checked like any other); each question is resolved once its page is saved. `from`: where
 * the answer came from (the owner in the web list; whoever told an agent, or what it found — the
 * answer_wiki_question tool).
 */
export async function writeAnswers(app: App, spaceId: string, answered: { id: string; answer: string }[], userId: string, opts: { from?: string; parentId?: string | null; readable?: string[] | null; writable?: string[] | null } = {}) {
  const from = opts.from?.trim() || "在网页的未决问题清单里填的";
  const qs = (await seqMap(answered, (a) => updateQuestion(app, a.id, { status: "answered", answer: a.answer.trim(), note: `答案来自：${from}` }))).filter((q): q is NonNullable<typeof q> => !!q);
  const pages = [...new Set(qs.map((q) => q.page))].filter((slug) => pageExists(app, spaceId, slug));
  if (!pages.length) return [];
  const focus = [
    `这页挂着的未决问题有了答案（${from}）。把答案确认了的内容写进页面，写成肯定的结论，别的内容保留；答案里没说清的仍然不写。答案里带了材料引用的，读过那几行再引用。`,
    ...qs.filter((q) => pages.includes(q.page)).map((q) => `- [[${q.page}]] 问：${q.question}\n  答：${q.answer}`),
  ].join("\n");
  const { generateWiki } = await import("./generate.ts");
  const r = await generateWiki(app, { spaceId, pages, focus, userId, parentId: opts.parentId, readable: opts.readable, writable: opts.writable });
  const runs = (r as { writeRuns?: string[] }).writeRuns ?? [];
  for (const id of runs) {
    const slug = ((await getRun(app, id)).input as { brief: { slug: string } }).brief.slug;
    await patchInput(app, id, { questionIds: qs.filter((q) => q.page === slug).map((q) => q.id) });
  }
  return runs;
}

/**
 * Queue an investigation of a space's questions (at most RESOLVE_LIMIT): the ones given (`ids`, the
 * nightly pick — it also brings back ones an earlier look could not settle), else the most important
 * nobody has looked into yet. `nightly`: the day this run is the space's nightly visit of (one a night).
 */
export async function queueResolve(app: App, spaceId: string, opts: { userId?: string; limit?: number; ids?: string[]; nightly?: string } = {}) {
  const userId = opts.userId ?? await spaceJobUser(app, spaceId);
  if (!userId || !await can(app, userId, "wiki.write", spaceId)) return { runId: null, questions: 0 };
  const busy = await one<{ id: string }>(app.db, "select id from runs where kind = 'wiki-resolve' and space_id = ? and status in ('queued','running')", spaceId);
  if (busy) return { runId: busy.id, questions: 0, already: true };
  const open = await listQuestions(app, { spaceId, status: opts.ids ? ["open", "needs-owner"] : ["open"], ...(opts.ids ? { ids: opts.ids } : {}), limit: Math.min(opts.limit ?? RESOLVE_LIMIT, RESOLVE_LIMIT) });
  if (!open.length) return { runId: null, questions: 0 };
  const r = await createRun(app, { kind: "wiki-resolve", spaceId, title: `查清未决问题（${open.length} 个）`, input: { questionIds: open.map((q) => q.id), ...(opts.nightly ? { nightly: opts.nightly } : {}) }, userId });
  return { runId: r.id, questions: open.length };
}

/**
 * Every night: questions on pages nobody has used for a long time lapse, then the backlog is worked
 * off where it matters — the questions on the most used pages first, a set number in all, one run a
 * space. What it cannot settle stays on its page; nobody is asked.
 */
export async function resolveNightly(app: App) {
  const lapsed = await lapseQuestions(app);
  if (!wikiWritesItself(app)) return { lapsed, questions: 0, runs: [] };
  const day = new Date().toISOString().slice(0, 10);
  const bySpace = new Map<string, string[]>();
  for (const q of await nightlyQuestionCandidates(app, day)) bySpace.set(q.spaceId, [...(bySpace.get(q.spaceId) ?? []), q.id]);
  const runs = await seqFlatMap([...bySpace], async ([spaceId, ids]) => {
    const r = await queueResolve(app, spaceId, { ids, nightly: day });
    return r.runId && !r.already ? [r.runId] : [];
  });
  return { lapsed, questions: [...bySpace.values()].reduce((n, ids) => n + ids.length, 0), runs };
}

/**
 * An agent looks into the questions: it reads the code and originals, writes what it settles into the
 * page and closes the question, and marks the rest as not answered by the material (`needs-owner`).
 * Those wait on their pages for whoever next needs the point (questions.ts); nobody is asked.
 * Run kind `wiki-resolve`, registered by the wiki module (module/data.ts).
 */
export async function runResolve(ctx: RunContext) {
  const app = ctx.app;
  const spaceId = ctx.run.spaceId!;
  await wikiWriter(ctx);
  const ids = (ctx.run.input as { questionIds?: string[] }).questionIds ?? [];
  const startedAt = now();
  const qs = await listQuestions(app, { spaceId, ids, status: ["open", "needs-owner"] });
  if (!qs.length) return { quiet: true, summary: "没有要查的问题" };
  const byPage = new Map<string, typeof qs>();
  for (const q of qs) byPage.set(q.page, [...(byPage.get(q.page) ?? []), q]);
  const task = [
    `空间 ${spaceId} 的 Wiki 页面挂着 ${qs.length} 个未决问题（写作时拿不准、没有写进页面的）。逐条查一遍：`,
    "- 每条去读代码（find_symbol、read_source）和材料（search、读引用的材料全文），很多看了就能定。标着“上次查过”的以前没查到：重点看那之后新进来或改过的材料。",
    "- 查清了：read_page 读那一页，把结论写进合适的段落（带引用，其余内容不动），write_page 整页提交；然后 settle_wiki_question(id, outcome=resolved, note=写进了哪一段、依据)。",
    "- 材料里查不到的（口径、取舍、没有记录的约定）：settle_wiki_question(id, outcome=needs-owner, importance=1~3, note=查过哪里、缺什么；页面或材料里看得出谁负责这块就写上该问谁)。importance 3 是不定就会误导用户的。不会有人为它去问本人：它留在这一页上，以后有人用到这页时再确认。",
    "- 每一条都要 settle。页面里不写“待确认”。",
    ...[...byPage].map(([page, list]) => `## [[${page}]]\n${questionsText(list)}`),
  ].join("\n");
  const readSpaces = [...new Set([spaceId, ...await relatedIds(app, spaceId)])];
  const r = await role(ctx, "wiki-writer", spaceId, task, { spaces: [spaceId], readSpaces: await runReadScope(app, ctx.run.id, readSpaces) });
  // Anything it did not settle counts as looked at without an answer (also what marks a second look as done: its turn comes round again later).
  for (const q of await listQuestions(app, { spaceId, ids, status: ["open", "needs-owner"] }))
    if (q.status === "open") await updateQuestion(app, q.id, { status: "needs-owner", note: "调查运行没有给出结论" });
    else if (q.updatedAt < startedAt) await updateQuestion(app, q.id, {});
  const after = await listQuestions(app, { spaceId, ids, status: ["resolved", "needs-owner"] });
  return { summary: r.text.trim(), resolved: after.filter((q) => q.status === "resolved").length, needsOwner: after.filter((q) => q.status === "needs-owner").length };
}

// ---------------------------------------------------------------- rechecking existing pages

/** Pages per recheck batch, and the most one batch may take. */
export const RECHECK_BATCH = 10;
export const RECHECK_MAX = 50;
const RECHECK_FOCUS =
  "重新核对这一页，按现在的写法要求修整：去掉整理过程（“本次整理”“经核对”）和结论上的退路（“可能”“以实际为准”“建议进一步确认”），流水记录提炼成结论或移出，拿不准的内容从页面拿掉、交成 questions，超长的拆开。事实、引用和结构不动，没有问题的段落原样保留。";

/** Pages of a space never checked (no check record), oldest first: put through writing and checking, a batch at a time. */
export async function recheckPages(app: App, spaceId: string, opts: { limit?: number; userId: string }) {
  const limit = Math.max(1, Math.min(opts.limit ?? RECHECK_BATCH, RECHECK_MAX));
  const waiting = (await seqFilter(await listPages(app, spaceId), async (p) => p.slug !== "index" && !p.slug.endsWith("/index") && p.kind !== "index" && !(await pageChecks(app, spaceId, p.slug)).length))
    .sort((a, b) => (a.updatedAt < b.updatedAt ? -1 : 1));
  const pages = waiting.slice(0, limit).map((p) => p.slug);
  if (!pages.length) return { pages: [], writeRuns: [], remaining: 0 };
  // Not two batches of the same pages at once.
  const busy = new Set((await all<{ input: string }>(app.db, "select input from runs where kind = 'wiki-write' and space_id = ? and status in ('queued','running')", spaceId)).map((r) => json<{ brief?: { slug?: string } }>(r.input, {}).brief?.slug));
  const take = pages.filter((p) => !busy.has(p));
  if (!take.length) return { pages: [], writeRuns: [], remaining: waiting.length };
  const { generateWiki } = await import("./generate.ts");
  const r = await generateWiki(app, { spaceId, pages: take, focus: RECHECK_FOCUS, userId: opts.userId });
  return { pages: take, writeRuns: (r as { writeRuns?: string[] }).writeRuns ?? [], remaining: waiting.length - take.length };
}
