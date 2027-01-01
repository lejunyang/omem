import { seqFilter, seqMap } from "../../core/seq.ts";
import { awaitsRewrite } from "../shared/erased.ts";
import { RETRY_AFTER } from "../shared/batch-results.ts";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { json, newId, now } from "../../core/util.ts";
import { backendLabel, modelLabel } from "../../kernel/agent/ai/model-names.ts";
import { queryTerms } from "../search/tokenize.ts";
import { findByWords } from "../search/rows/words.ts";
import { DEFAULT_DUPLICATE_THRESHOLD, DUPLICATE_CANDIDATES_PER_SPACE, isEventLog, isHedging, isProcessLog, similarity } from "../shared/text-quality.ts";
import { getMemory, type Memory, type MemoryKind } from "./store.ts";
import { hiddenPrivate } from "../../kernel/identity/visibility/private.ts";
import { entryCite, entryCiteClosed } from "../sources/shared/cites.ts";

/**
 * Keeping memories useful without a human reviewing each one.
 *
 * Three layers, cheapest first:
 *
 * 1. Write-time checks (this file, `checkMemory`): deterministic rules the
 *    `remember` / `supersede` tools apply before anything is stored. A failed
 *    check is returned to the model as the tool error, with what to do instead
 *    (turn uncertainty into an item, cite the source, supersede the duplicate),
 *    so the model corrects itself in the same run. Every rejection is logged
 *    with the model that produced it.
 *    Retrieval questions are optional metadata: store.ts silently normalizes them
 *    with cleanAsks; missing, repeated or oversized questions never reject the content.
 * 2. Review (`memory-review` runs, src/context/memory/roles/memory-reviewer.md): a batch of new
 *    agent memories is read by a reviewer — configurable to a different backend
 *    or model than the writer, so one model's habits are not graded by itself —
 *    which keeps, rewrites (supersede) or retracts each one against its source.
 * 3. Numbers per model (`memoryQualityStats`): how many proposals each
 *    backend/model made, how many the checks rejected, how many the reviewer
 *    retracted or rewrote. With shadow runs (agents.compare) several models
 *    process the same material and are compared on the same scale.
 */

export type MemoryProblem = { code: "hedge" | "too-long" | "process-log" | "restates-source" | "self-report" | "event-log" | "no-source" | "bad-source" | "duplicate" | "empty"; message: string; memoryId?: string };

export { hedgeClauses, isHedging, similarity } from "../shared/text-quality.ts";

/** "截至 X 收录的《文档》说明…": copying a document into memory; the document is already searchable. */
const RESTATES = /^(截至|截止)[^，。]{0,24}?(收录|入库|更新|发布)|^[^，。]{0,24}?(收录|入库)的|^[^，。]{0,30}?(收录|入库|发布|更新)的[《「“]/;

/** The assistant's own report is not a source of facts. */
const SELF_REPORT = /(^|[，,]\s*)(助理|omem)(根据[^，。]{0,10})?(报告|答复|回复|汇报|说明|确认|表示)/;

export type CheckInput = {
  spaceId: string;
  kind: MemoryKind;
  content: string;
  subject?: string;
  sourceRefs?: string[];
  /** Background roles (ingest, dreamer…) must cite where a memory comes from. */
  requireSource?: boolean;
  /** The memory being corrected (supersede): not a duplicate of itself. */
  replacing?: string;
  /** Shadow runs: memories the live run wrote from the same material do not count as duplicates. */
  ignoreRunId?: string | null;
};

export function memoryLimits(app: App) {
  return { maxChars: app.config.memory?.maxChars ?? 400, longChars: app.config.memory?.longChars ?? 180, duplicate: app.config.memory?.duplicateThreshold ?? DEFAULT_DUPLICATE_THRESHOLD };
}

/** Write-time checks; an empty list means the memory may be stored. */
export async function checkMemory(app: App, m: CheckInput): Promise<MemoryProblem[]> {
  const problems: MemoryProblem[] = [];
  const text = m.content.trim();
  const { maxChars, duplicate } = memoryLimits(app);
  if (!text) return [{ code: "empty", message: "内容为空" }];
  if (isHedging(text))
    problems.push({
      code: "hedge",
      message:
        "这条的主体是免责/不确定（“不能证明”“无法确认”“未见回执”之类），不是可复用的结论。确定的部分只写结论；确实要本人亲自判断或等结果、并且说得出本人为什么会要它的，用 upsert_item 建 decision/watch/waiting 事项（不是本人这一轮要的，why 写本人的原话并带引用、所属的「关注」或近况里的哪条线）；说不出来或什么结论都没有就不记。",
    });
  if (text.length > maxChars)
    problems.push({
      code: "too-long",
      message: `太长（${text.length} 字，上限 ${maxChars}）。如果里面是几条互相独立的结论，分成几条记忆分别 remember；如果是一整套规则、流程或清单，写成页面（write_page）或技能，记忆里只留一句结论并引用它；事件经过和材料摘要不记。`,
    });
  if (isProcessLog(text, m.kind === "experience"))
    problems.push({ code: "process-log", message: "这是在叙述你这次做了什么（运行流水），不是以后可直接照做的做法或事实。experience 写成“遇到 X 时，做 Y（因为 Z）”；只是记录过程就不记。" });
  if (RESTATES.test(text))
    problems.push({ code: "restates-source", message: "这是在转述一份材料（“截至…收录的《…》说明…”）。材料本身可检索，不用抄进记忆；只记从中得出的、与本人直接相关的结论（例如本人的职责、承诺、决定），并用主语开头。" });
  if (!problems.some((p) => p.code === "restates-source") && isEventLog(text))
    problems.push({ code: "event-log", message: "以“日期 + 某人说/问/反馈了什么”开头，是事件复述。写成以主语开头的结论（谁、什么、多少），日期填 valid_from；只是别人的问答或工单就不记。" });
  if (SELF_REPORT.test(text))
    problems.push({ code: "self-report", message: "这是助理自己的汇报，不是事实来源。本人确认过的结论直接写结论本身（例如“omem 仓库在 /home/…”），助理做了什么不需要记。" });
  const refs = m.sourceRefs ?? [];
  if (m.requireSource && !refs.length) problems.push({ code: "no-source", message: "需要 source_refs：写明支撑这条记忆的材料行（src:<材料id>#L起-L止）、消息或记忆。找不到来源说明这条不该记。" });
  const ids = await seqFilter(refs
    .map((r) => /^src:([\w-]+)/.exec(r)?.[1]), async (id): Promise<boolean> => !!id && !await one(app.db, "select 1 from sources where id = ?", id)) as string[];
  // A share entry (sources/shared/cites.ts) stands for its original; one that no longer stands says why.
  const missing: string[] = [], closed: string[] = [];
  for (const id of ids) {
    const entry = await entryCite(app, id);
    const why = entry && entryCiteClosed(entry);
    if (!entry) missing.push(id);
    else if (why) closed.push(`${id}（${why}）`);
  }
  if (missing.length) problems.push({ code: "bad-source", message: `这些材料不存在：${missing.join(", ")}。引用要用 read_source 给出的材料 id。` });
  if (closed.length) problems.push({ code: "bad-source", message: `这些引用读不到了：${closed.join(", ")}。换成现有的依据。` });
  const dup = (await nearDuplicate(app, [m.spaceId], text, m.subject, m.replacing, duplicate, m.ignoreRunId ?? null))[0];
  if (dup)
    problems.push({
      code: "duplicate",
      memoryId: dup.id,
      message: `与已有记忆 ${dup.id} 几乎相同：「${dup.content.slice(0, 80)}」。内容有变化就 supersede 它，没变化就不用再记。`,
    });
  return problems;
}

/** Active memories in these spaces at least `threshold` alike, most alike first. */
async function nearDuplicate(app: App, spaceIds: string[], content: string, subject: string | undefined, replacing: string | undefined, threshold: number, ignoreRunId: string | null) {
  const terms = queryTerms(`${subject ?? ""} ${content}`);
  if (!terms.length || !spaceIds.length) return [];
  const near = await findByWords(app, { terms, spaces: spaceIds, limit: DUPLICATE_CANDIDATES_PER_SPACE * spaceIds.length, visibility: { rowKinds: ["memory"], rowParts: ["body"] } });
  const rows = await all<{ id: string; space_id: string; content: string }>(app.db,
    "select id, space_id, content from memories where id in (select value from json_each(?)) and (run_id is null or run_id <> ?)", JSON.stringify(near.map((h) => h.item)), ignoreRunId ?? "");
  return rows
    .filter((r) => r.id !== replacing)
    .map((r) => ({ ...r, score: similarity(content, r.content) }))
    .filter((r) => r.score >= threshold)
    .sort((x, y) => y.score - x.score);
}

/**
 * Memories in other (related) spaces that say much the same. Not a reason to refuse a write —
 * each space may need its own — but worth knowing when writing or reviewing. `viewer`: who is told of them.
 */
export async function similarMemories(app: App, spaceIds: string[], content: string, subject?: string, limit = 3, viewer?: string) {
  const found = await nearDuplicate(app, spaceIds, content, subject, undefined, memoryLimits(app).duplicate * 0.8, null);
  const hidden = viewer ? await hiddenPrivate(app, viewer, "memory", found.map(m => m.id)) : null;
  return (hidden?.size ? found.filter(m => !hidden.has(m.id)) : found).slice(0, limit);
}

export type Provenance = { runId?: string | null; agentProfile?: string | null; model?: string | null; effort?: string | null; shadow?: boolean };

export async function logRejection<T extends { code: string }>(app: App, spaceId: string, input: { kind: string; content: string; tool: string }, problems: T[], p: Provenance) {
  await run(
    app.db,
    "insert into memory_rejections(id,space_id,tool,kind,content,codes,run_id,agent_profile,model,effort,shadow,at) values(?,?,?,?,?,?,?,?,?,?,?,?)",
    newId("mr"),
    spaceId,
    input.tool,
    input.kind,
    input.content,
    JSON.stringify(problems.map((x) => x.code)),
    p.runId ?? null,
    p.agentProfile ?? null,
    p.model ?? null,
    p.effort ?? null,
    p.shadow ? 1 : 0,
    now(),
  );
}

export function formatProblems(problems: MemoryProblem[]) {
  return `没有保存，这条记忆没通过检查：\n${problems.map((p) => `- ${p.message}`).join("\n")}`;
}

// ---- review -------------------------------------------------------------------

export type ReviewVerdict = "keep" | "rewrite" | "retract" | "unclear";

type Awaiting = { id: string; space_id: string; created_at: string; misses: number };

/** Every agent-written memory still waiting for a verdict, oldest first; `misses`: how many batches in a row left it out. */
export const awaitingReview = (app: App) =>
  all<Awaiting & { user_id: string | null; content: string }>(app.db, `select memories.id, memories.space_id, memories.user_id, memories.content, memories.created_at, coalesce(b.misses, 0) misses
    from memories left join batch_results b on b.task = 'memory-review' and b.target = memories.id
    where memories.status = 'active' and memories.created_by = 'agent' and memories.reviewed_at is null and not ${awaitsRewrite("memory", "memories.id")} order by memories.created_at, memories.id`);

/** What comparison runs would have written, still waiting for a verdict. */
export const proposalsAwaitingReview = (app: App) =>
  all<Awaiting & { args: string }>(app.db, `select w.id, w.space_id, w.args, w.at created_at, coalesce(b.misses, 0) misses
    from shadow_writes w left join batch_results b on b.task = 'memory-review' and b.target = w.id
    where w.verdict is null and w.tool in ('remember','supersede') and w.space_id is not null order by w.at, w.id`);

/** Left out of the last batch first, the rest as they come; those two batches in a row left out get a run of their own. */
export const forNextBatch = <T extends Awaiting>(waiting: T[], spaceId?: string) =>
  waiting.filter((w) => (!spaceId || w.space_id === spaceId) && w.misses < RETRY_AFTER).sort((a, b) => b.misses - a.misses);

/** Agent-written memories nobody has reviewed yet, those the next batch takes first. */
export const unreviewedMemories = async (app: App, spaceId?: string, limit = 30): Promise<Memory[]> =>
  seqMap(forNextBatch(await awaitingReview(app), spaceId).slice(0, limit), (r) => getMemory(app, r.id));

export async function markReviewed(app: App, id: string, verdict: ReviewVerdict, note: string, reviewer: Provenance) {
  await run(
    app.db,
    "update memories set reviewed_at = ?, review_verdict = ?, review_note = ?, reviewed_by = ? where id = ?",
    now(),
    verdict,
    note,
    [reviewer.agentProfile, reviewer.model].filter(Boolean).join(" · ") || "agent",
    id,
  );
}

// ---- numbers ----------------------------------------------------------------------

export type ModelQuality = {
  model: string;
  /** Memories stored (live runs). */
  stored: number;
  /** Proposals from shadow runs (agents.compare), not stored. */
  shadow: number;
  rejected: number;
  rejectedBy: Record<string, number>;
  reviewed: number;
  kept: number;
  rewritten: number;
  retracted: number;
  avgChars: number;
};

/** One row per backend, model and effort, by their names (“Codex (CLI) · GPT 6.2 Sol · high”). */
const label = async (profile: string | null, model: string | null, effort: string | null) =>
  !profile && !model ? "未记录模型（旧数据）" : [backendLabel(profile) || "?", await modelLabel(model, profile) || "默认模型", effort ?? ""].filter(Boolean).join(" · ");

/** Per backend/model numbers since `sinceDays` ago. A null personalOwner excludes no spaces. */
export async function memoryQualityStats(app: App, sinceDays = 30, personalOwner: string | null = null): Promise<ModelQuality[]> {
  const since = new Date(Date.now() - sinceDays * 86400_000).toISOString();
  const by = new Map<string, ModelQuality & { chars: number; count: number }>();
  const get = (k: string) => {
    let v = by.get(k);
    if (!v) by.set(k, (v = { model: k, stored: 0, shadow: 0, rejected: 0, rejectedBy: {}, reviewed: 0, kept: 0, rewritten: 0, retracted: 0, avgChars: 0, chars: 0, count: 0 }));
    return v;
  };
  for (const r of await all<{ agent_profile: string | null; model: string | null; effort: string | null; content: string; review_verdict: string | null; reviewed_at: string | null }>(
    app.db,
    `select agent_profile, model, effort, content, review_verdict, reviewed_at from memories where created_by = 'agent' and created_at >= ? and space_id not in (select id from spaces where kind = 'personal' and owner_id <> ?)`,
    since, personalOwner,
  )) {
    const v = get(await label(r.agent_profile, r.model, r.effort));
    v.stored++;
    v.chars += r.content.length;
    v.count++;
    if (r.reviewed_at) {
      v.reviewed++;
      if (r.review_verdict === "keep") v.kept++;
      else if (r.review_verdict === "rewrite") v.rewritten++;
      else if (r.review_verdict === "retract") v.retracted++;
    }
  }
  for (const r of await all<{ agent_profile: string | null; model: string | null; effort: string | null; content: string; verdict: string | null }>(
    app.db,
    `select agent_profile, model, effort, json_extract(args, '$.content') content, verdict from shadow_writes where tool in ('remember','supersede') and at >= ? and (space_id is null or space_id not in (select id from spaces where kind = 'personal' and owner_id <> ?))`,
    since, personalOwner,
  )) {
    const v = get(await label(r.agent_profile, r.model, r.effort));
    v.shadow++;
    v.chars += (r.content ?? "").length;
    v.count++;
    if (r.verdict) {
      v.reviewed++;
      if (r.verdict === "keep") v.kept++;
      else if (r.verdict === "rewrite") v.rewritten++;
      else if (r.verdict === "retract") v.retracted++;
    }
  }
  for (const r of await all<{ agent_profile: string | null; model: string | null; effort: string | null; codes: string }>(
    app.db,
    `select agent_profile, model, effort, codes from memory_rejections where tool <> 'write_page' and at >= ? and space_id not in (select id from spaces where kind = 'personal' and owner_id <> ?)`,
    since, personalOwner,
  )) {
    const v = get(await label(r.agent_profile, r.model, r.effort));
    v.rejected++;
    for (const c of json<string[]>(r.codes, [])) v.rejectedBy[c] = (v.rejectedBy[c] ?? 0) + 1;
  }
  return [...by.values()]
    .map(({ chars, count, ...v }) => ({ ...v, avgChars: count ? Math.round(chars / count) : 0 }))
    .sort((a, b) => b.stored + b.shadow - (a.stored + a.shadow));
}

export async function recentRejections(app: App, limit = 50, personalOwner: string | null = null) {
  return (await all<{ id: string; space_id: string; tool: string; kind: string; content: string; codes: string; run_id: string | null; agent_profile: string | null; model: string | null; effort: string | null; shadow: number; at: string }>(
    app.db,
    `select * from memory_rejections where tool <> 'write_page' and space_id not in (select id from spaces where kind = 'personal' and owner_id <> ?) order by at desc limit ?`,
    personalOwner, limit,
  )).map((r) => ({ ...r, codes: json<string[]>(r.codes, []), shadow: !!r.shadow }));
}
