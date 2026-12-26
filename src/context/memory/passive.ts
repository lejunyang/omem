import { seqMap } from "../../core/seq.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import type { App } from "../../core/app.ts";
import { readProcess } from "../search/read-process.ts";
import type { MemoryVectorHit } from "../search/asks/ask-vectors.ts";
import { all, one } from "../../core/db.ts";
import { now } from "../../core/util.ts";
import { embedQuery, embeddingSpaces } from "../search/vectors/embeddings.ts";
import { countPassiveRerank, rerankScores } from "../search/rerank.ts";
import { addRunEvent } from "../../kernel/agent/run/runs.ts";
import { citeText } from "../sources/links/cite-anchors.ts";
import { similarity } from "./quality.ts";
import { getMemory, type Memory } from "./store.ts";
import { privateFilter } from "../../kernel/identity/visibility/private.ts";

/**
 * Memories close to a piece of text, by cosine on memory vectors (needs embeddings; empty without).
 * Used three ways: passive recall before a chat turn, the existing memories handed to ingest with
 * new material, and the near-neighbour check before `remember` writes.
 */
export type PassiveHit = { memory: Memory; score: number; matchedAsk?: string };

type NearInput = {
  text: string;
  spaces: string[] | null;
  /** Spaces whose material is in the query. Null means some material has no known origin. */
  sourceSpaces?: readonly string[] | null;
  threshold: number;
  limit: number;
  /** Whose memories count: personal ones of this user and shared ones (null = any user). */
  userId?: string | null;
  /** Who reads what is found (`userId` when left out): 仅私下 ones only for their own person; with neither, none. */
  viewer?: string;
  /** Shared memories plus this profile's own, or these profiles' (undefined = all profiles' memories). */
  spec?: string | readonly string[] | null;
  /** Preferences and experience only once the reviewer (or the owner) accepted them, as in the lessons every run is told. */
  vettedLessons?: boolean;
  /** Only automatic recall filters memories by their usage at this time. */
  passiveAt?: string;
  /** The space the run is in: of memories as near, newer ones and those of this space come first (search/asks/ask-vectors.ts). */
  home?: string;
  exclude?: Set<string>;
  kind?: "query" | "passage";
};

/** Whether the vector provider (a plugin) is kept to some spaces: it is sent no words that may come from others. */
export const vectorsKeptToSpaces = (app: App) => !!embeddingSpaces(app, null);

export async function nearMemories(app: App, input: NearInput): Promise<PassiveHit[]> {
  if (!moduleEnabled("memory")) return [];
  const text = input.text.trim();
  if (text.length < 4) return [];
  const spaces = embeddingSpaces(app, input.spaces);
  if (spaces && !spaces.length) return [];
  const q = await embedQuery(app, text, input.kind ?? "query", spaces, input.sourceSpaces);
  if (!q) return [];
  const hasAsks = await one(app.db, "select 1 from ask_vectors indexed by ask_vectors_embedded where embedding is not null and target_type='memory' limit 1");
  const where = ["status = 'active'", hasAsks ? "(embedding is not null or exists (select 1 from ask_vectors a where a.target_type='memory' and a.target_id=memories.id and a.embedding is not null))" : "embedding is not null"];
  const params: (string | number)[] = [];
  if (input.vettedLessons) where.push("(kind not in ('preference', 'experience') or created_by = 'user' or review_verdict = 'keep')");
  if (input.spec !== undefined) {
    const own = [input.spec ?? ""].flat();
    where.push(`(agent is null or agent in (${own.map(() => "?").join(",")}))`);
    params.push(...own);
  }
  if (input.userId) where.push("(user_id is null or user_id = ?)") && params.push(input.userId);
  if (spaces) where.push(`space_id in (${spaces.map(() => "?").join(",")})`) && params.push(...spaces);
  const own = await privateFilter(app, input.viewer ?? input.userId ?? "", "memories");
  where.push(own.sql);
  params.push(...own.params);
  // 同分时沿用 SQLite 的 memories_embedded 索引顺序。带问法的候选走另一条查询。
  const order = input.passiveAt && !hasAsks ? " order by space_id, rowid" : "";
  const scored = await readProcess(app, "vector").request<MemoryVectorHit[]>({ op: "memory-vectors", vector: q,
    sql: `select id, embedding${input.home ? ", space_id, created_at" : ""} from memories where ${where.join(" and ")}${order}`, params, threshold: input.threshold, limit: input.limit,
    exclude: input.exclude, passiveAt: input.passiveAt, ...(input.home ? { prefer: { spaceId: input.home, at: input.passiveAt ?? now() } } : {}) }, 30_000);
  return seqMap(scored, async ({ id, ...hit }) => ({ memory: await getMemory(app, id), ...hit }));
}

/** With `memory.passive.rerank`, the cosine only gathers candidates; the reranker's score decides (docs/v2/evaluation.md). */
export const RERANK_PREFILTER = 0.4;
/** The turn waits for this, so the reranker gets less time than a search. */
const RERANK_WAIT_MS = 3000;
/**
 * The cosine gate when the reranker scored nothing in time. Real memories are close to one another: at 0.6, the
 * gate without reranking, nearly any message fills all five places. At 0.7 about as many unrelated ones come as
 * past the reranker (docs/v2/evaluation.md).
 */
export const RERANK_MISSED_GATE = 0.7;

/** How one automatic recall was decided with reranking on: by scores for all candidates, for the closest ones only, or by the cosine because there were none. */
export type RecallGate = { gate: "rerank" | "partial" | "missed"; candidates: number; scored: number; carried: number; ms: number };

/** Kept with the run (event `memories`) and counted for settings → 检索. */
export async function noteRecallGate(app: App, runId: string, about: "turn" | "task", t: RecallGate) {
  countPassiveRerank(t.gate);
  await addRunEvent(app, runId, "memories", { about, ...t });
}

/**
 * Passive recall: before a chat turn or a task, memories close enough to what it is about (a message with
 * what stands around it, session/about.ts, or the task) are put in front of the agent so it does not have to
 * think of calling `recall` first. Only a gate decides — below it nothing is added. The gate is the cosine,
 * stricter by a little for old memories and ones from other spaces when `home` is given.
 * With `memory.passive.rerank` it is the reranker's relevance of the closest candidates instead (`score` is
 * then that relevance). It scores the closest first; those it did not get to in time are left out,
 * and when it got to none, a stricter cosine gate applies. Off unless asked for: on real turns it let through
 * fewer than half of the memories the cosine did for as many carried (docs/v2/context/recall.md).
 * Every kind of memory takes part. What the run was already told (the preferences and experience in
 * its instructions, runner.ts) comes in `exclude`: a run is told only so many of those, and the rest
 * reach it this way.
 */
export async function passiveRecall(
  app: App,
  input: { text: string; spaces: string[] | null; sourceSpaces?: readonly string[]; userId: string; spec?: NearInput["spec"]; home?: string; exclude?: Set<string>; threshold?: number; limit?: number; asOf?: string; trace?: (t: RecallGate) => void },
): Promise<PassiveHit[]> {
  if (!moduleEnabled("memory")) return [];
  const cfg = app.config.memory.passive;
  if (!cfg.enabled) return [];
  const near = { ...input, spec: input.spec ?? null, vettedLessons: app.config.memory.review.enabled, passiveAt: input.asOf ?? now() };
  const threshold = input.threshold ?? cfg.threshold;
  const limit = input.limit ?? cfg.limit;
  const rr = app.config.rerank;
  if (rr.enabled && cfg.rerank) {
    const pool = await nearMemories(app, { ...near, home: undefined, threshold: Math.min(RERANK_PREFILTER, threshold), limit: Math.max(limit, rr.top) });
    if (!pool.length) return [];
    const toScore = rr.provider === "api" ? pool.slice(0, rr.top) : pool;
    const candidates = toScore.map(({ memory: m }) => ({
      type: "memory" as const, id: m.id, spaceId: m.spaceId, text: m.subject ? `${m.subject}：${m.content}` : m.content,
    }));
    const started = Date.now();
    const { scores, provider } = await rerankScores(app, input.text, candidates, { timeoutMs: RERANK_WAIT_MS, userId: input.userId, partial: true });
    const gate = provider === "local" ? rr.passiveThreshold : rr.pluginPassiveThreshold;
    const carried = scores
      ? toScore
        .slice(0, scores.length)
        .flatMap((h, i) => (gate === undefined ? h.score >= threshold : scores[i] >= gate) ? [{ ...h, score: scores[i] }] : [])
        .sort((a, b) => b.score - a.score)
      : pool.filter((h) => h.score >= Math.max(threshold, RERANK_MISSED_GATE));
    const hits = carried.slice(0, limit);
    input.trace?.({ gate: !scores ? "missed" : scores.length < toScore.length ? "partial" : "rerank", candidates: toScore.length, scored: scores?.length ?? 0, carried: hits.length, ms: Date.now() - started });
    return hits;
  }
  return nearMemories(app, { ...near, threshold, limit });
}

/**
 * The block a chat turn (or a task) carries; empty when nothing passed the gate. With `app`, each memory's
 * citations read as they are now (sources/cite-anchors.ts); a replay arm leaves it out and reads them as they stood.
 */
export async function passiveBlock(hits: PassiveHit[], about: "这条消息" | "这次任务" = "这条消息", withTools = true, app?: App): Promise<string> {
  return formatPassiveBlock(app ? await citedHits(app, hits) : hits, about, withTools);
}

/** The hits with their memories' citations read as they are now (passiveBlock with an app; the run entries before memory.passive). */
export async function citedHits(app: App, hits: PassiveHit[]): Promise<PassiveHit[]> {
  return seqMap(hits, async (h) => ({ ...h, memory: { ...h.memory, content: await citeText(app, `mem:${h.memory.id}`, h.memory.content, { footer: false }) } }));
}

/** Format hits whose citations have already been resolved by the caller. */
export function formatPassiveBlock(hits: PassiveHit[], about: "这条消息" | "这次任务", withTools: boolean): string {
  if (!hits.length) return "";
  const lines = hits.map(({ memory: m }) => `- mem:${m.id} [${m.kind}${m.agent ? "，本档案" : ""}] ${m.subject ? m.subject + "：" : ""}${m.content}（${m.validFrom?.slice(0, 10) ?? "?"} 起）`);
  return `## 可能相关的记忆\n\n按${about}自动找到的，只供参考：不相关就忽略，不要为了用上而提起；用到时照常写 mem:<id>${withTools ? "，要核实或找更多用 recall" : ""}。\n\n${lines.join("\n")}`;
}

/** Cosine between two memories' vectors above which they are probably about the same thing (bge-small-zh, see docs/v2/evaluation.md). */
export const SAME_TOPIC = 0.75;

/**
 * Pairs of active memories in the same space whose vectors say they are probably about the same
 * thing, at least one of them among `ids` (memories that changed since the last tidy-up).
 */
export async function sameTopicPairs(app: App, ids: string[], limit = 30): Promise<{ a: Memory; b: Memory; score: number }[]> {
  if (!ids.length) return [];
  const rows = await all<{ id: string; space_id: string; agent: string | null; embedding: Uint8Array }>(app.db, "select id, space_id, agent, embedding from memories where status = 'active' and embedding is not null");
  const vec = (r: (typeof rows)[number]) => new Float32Array(r.embedding.buffer, r.embedding.byteOffset, r.embedding.byteLength / 4);
  const changed = new Set(ids);
  const pairs: { a: string; b: string; score: number }[] = [];
  for (const x of rows) {
    if (!changed.has(x.id)) continue;
    const vx = vec(x);
    for (const y of rows) {
      if (y.id === x.id || y.space_id !== x.space_id || (y.agent ?? "") !== (x.agent ?? "") || (changed.has(y.id) && y.id < x.id)) continue;
      const vy = vec(y);
      if (vy.length !== vx.length) continue;
      let s = 0;
      for (let i = 0; i < vx.length; i++) s += vx[i] * vy[i];
      if (s >= SAME_TOPIC) pairs.push({ a: x.id, b: y.id, score: s });
    }
  }
  return seqMap(pairs
    .sort((p, q) => q.score - p.score)
    .slice(0, limit), async (p) => ({ a: await getMemory(app, p.a), b: await getMemory(app, p.b), score: p.score }));
}

const normSubject =(s: string) => s.replace(/[\s·・\-_:：]/g, "").toLowerCase();

/**
 * Existing memories a new one may restate or correct: same space, close vector (or, without
 * vectors, the same subject or many shared bigrams). Exact duplicates are refused earlier by the
 * write checks; these are the near ones the writer should look at and decide about.
 */
export async function memoriesNearWrite(app: App, input: { viewer?: string; spaceId: string; content: string; subject?: string; agent?: string | null; replacing?: string }): Promise<Memory[]> {
  if (!moduleEnabled("memory")) return [];
  const text = input.subject ? `${input.subject}：${input.content}` : input.content;
  const byVector = await nearMemories(app, { viewer: input.viewer, text, spaces: [input.spaceId], threshold: SAME_TOPIC, limit: 5, spec: input.agent ?? null, kind: "passage", exclude: input.replacing ? new Set([input.replacing]) : undefined });
  const found = new Map(byVector.map((h) => [h.memory.id, h.memory]));
  const subject = input.subject ? normSubject(input.subject) : "";
  const own = await privateFilter(app, input.viewer ?? "", "memories");
  const rows = await all<{ id: string; subject: string; content: string }>(
    app.db,
    `select id, subject, content from memories where space_id = ? and status = 'active' and (agent is null or agent = ?) and ${own.sql} order by updated_at desc limit 2000`,
    input.spaceId,
    input.agent ?? "",
    ...own.params,
  );
  for (const r of rows) {
    if (found.size >= 5) break;
    if (r.id === input.replacing || found.has(r.id)) continue;
    if ((subject && normSubject(r.subject) === subject) || (!byVector.length && similarity(input.content, r.content) >= 0.3)) found.set(r.id, await getMemory(app, r.id));
  }
  return [...found.values()];
}
