import { seqFilter, seqSome } from "../../core/seq.ts";
import { describeScene, recordDecisionSweep } from "../../kernel/asks/decision-log.ts";
import { evaluateDecisionPlan, type DecisionPlan } from "../../kernel/asks/decision-plan.ts";
import { effectiveDecisionPlan } from "../../kernel/asks/plans/layers.ts";
import type { App } from "../../core/app.ts";
import { all, one, run, setKv, tx } from "../../core/db.ts";
import { json, now } from "../../core/util.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { isOwner } from "../../kernel/identity/permissions.ts";
import { runReadScope, runUser } from "../../kernel/identity/run-subjects.ts";
import { sourceVisible } from "../../kernel/identity/visibility.ts";
import { classify, closedClassOf } from "../../kernel/modules/context-classes.ts";
import { contextActive } from "../../kernel/modules/context-state.ts";
import { modelTask } from "../../kernel/modules/host.ts";
import { extensions } from "../../kernel/modules/extension-points.ts";
import { getRun } from "../../kernel/agent/runs/read.ts";
import { runWrites } from "../../kernel/agent/run/run-writes.ts";
import { chatsOfSources } from "../../context/sources/run-context.ts";
import { ingestedTo, ingestRead, sourceLineCount } from "../../context/sources/store.ts";
import { digested } from "../../context/sources/intake/chat-copies.ts";
import { workChanges } from "../../context/work/changes.ts";
import { personalContextSpaces } from "../../kernel/identity/context-ownership.ts";
import { watchMatches, type Reading, type WatchItem } from "../../context/sources/jobs/ingest-follow.ts";
import type { IngestInput } from "../../context/sources/jobs/ingest-schedule.ts";
import { newChatLines, type FreshSource } from "./heartbeat-material.ts";
import { heartbeatContext, heartbeatPlan } from "./heartbeat-plan.ts";
import type { Item } from "../../context/items/store.ts";
import { ownerContextParts } from "../chat/owner-now.ts";

/**
 * Ordinary scheduled batches wait for the minimum gap after the last patrol agent. Before asking
 * the decision model, check whether ingest already read the entire batch without leaving anything
 * for the owner. The model sees each source's title, snippet and ingest result, the watched items,
 * what was already sent, and where the owner is right now.
 *
 * A "no" skips the agent for this tick. What was skipped is not lost: it is kept and handed to the
 * agent in the next full sweep (at least every `heartbeat.sweepHours`), so a wrong "no" delays a
 * notice, it does not drop it. Without a decision model, with the gate off, with more new material
 * than the gate can be shown, or when the model fails, the default gate runs the agent as before.
 */
type Revision = { updated_at: string; hash: string };
export type Fresh = FreshSource & { revision?: Revision };
type SourceRow = FreshSource & Revision;
const withRevision = ({ updated_at, hash, ...s }: SourceRow): Fresh => ({ ...s, revision: { updated_at, hash } });

/** New sources the gate can be shown; past it nothing is skipped unseen. */
const MAX_FRESH = 30;
const SKIPPED = "heartbeat_skipped";
const SWEEP_AT = "heartbeat_sweep_at";
const SKIPPED_SINCE = "heartbeat_skipped_since";
const SOURCE_CURSOR = "heartbeat_source_cursor";
export const PATROL_BATCH = 60;
/** Skipped sources remembered for the next sweep. */
const KEEP = 200;

const kv = async (app: App, key: string) => (await one<{ value: string }>(app.db, "select value from kv where key = ?", key))?.value;

type SourceCursor = { since: string; last?: { at: string; id: string }; until?: string };
type Page = { sources: Fresh[]; since: string; prior: string; next: SourceCursor };

async function revisionOf(app: App, s: Fresh) {
  return one<Revision>(app.db,
    "select updated_at,hash from sources where id=? and space_id=? and kind=? and uri=? and deleted_at is null", s.id, s.space_id, s.kind, s.uri);
}

const sameRevision = (a: Revision | undefined, b: Revision | undefined) =>
  !!a && !!b && a.updated_at === b.updated_at && a.hash === b.hash;

/** 一轮巡检可能跨几批精读。排队的按档位和副本分工算，开读后只认任务实际带的事项和行。 */
export async function patrolRemainder(app: App, userId: string, watching: Item[], fresh: Fresh[], since: string) {
  if (!fresh.length || app.config.supervise.heartbeat.material === "agent" || !contextActive("skills")) return fresh;
  const sources = new Map(fresh.map(s => [s.id, s]));
  const earliest = fresh.map(s => s.since ?? since).sort()[0];
  const batches = await all<{ id: string; space_id: string; status: string; input: string }>(app.db,
    `select id,space_id,status,input from runs where user_id=? and kind='ingest'
      and (status in ('queued','running') or (status='done' and profile_id is not null and finished_at>=?))`, userId, earliest);
  const coverage = new Map<string, (Reading & { itemId?: string })[]>();
  for (const r of batches) {
    const input = JSON.parse(r.input) as IngestInput & { watchItems?: WatchItem[] };
    if (r.status === "queued") {
      for (const id of input.sourceIds) {
        const s = sources.get(id);
        if (!s || s.space_id !== r.space_id || !input.readingTiers?.[id] || !await digested(app, id)) continue;
        if (!(await runReadScope(app, r.id, [s.space_id])).length) continue;
        const from = input.sourceStarts?.[id] ?? 1, to = await sourceLineCount(app, id);
        const part = { sourceId: id, version: s.revision!.updated_at, from, to };
        const rows = input.copyLines?.[id]?.map(line => ({ ...part, from: line, to: line })) ?? [part];
        coverage.set(id, [...coverage.get(id) ?? [], ...rows]);
      }
      continue;
    }
    for (const { itemId, parts } of input.watchItems ?? []) for (const part of parts) {
      const s = sources.get(part.sourceId);
      if (!s || s.space_id !== r.space_id || (s.kind !== "chat" && part.version !== s.revision!.updated_at)) continue;
      if (r.status === "done" && part.version === s.revision!.updated_at && (await ingestRead(app, userId, s.id)).v !== part.version) continue;
      if (!coverage.has(s.id)) coverage.set(s.id, []);
      coverage.get(s.id)!.push({ ...part, itemId });
    }
  }

  const reading: Reading[] = [];
  for (const [id, ranges] of coverage) {
    const s = sources.get(id)!;
    const version = s.revision!.updated_at;
    if (!ranges.some(r => r.version === version)) continue;
    ranges.sort((a, b) => a.from - b.from);
    const lines = s.kind === "chat" && await newChatLines(app, id, s.since ?? since, userId);
    reading.push({ sourceId: id, version, from: lines ? lines.from : ranges[0].from, to: await sourceLineCount(app, id) });
  }
  if (!reading.length) return fresh;
  const matches = [...(await watchMatches(app, userId, watching, reading)).values()];
  for (const part of reading) {
    const s = sources.get(part.sourceId)!;
    const linked = matches.filter(m => m.parts.includes(part));
    if (linked.length && linked.every(({ item }) => {
      if (item.spaceId !== s.space_id) return false; // 关联空间只读，精读不能为那里的事项发通知。
      let next = part.from;
      for (const r of coverage.get(s.id)!) {
        if (r.from > next) break;
        if (!r.itemId || r.itemId === item.id) next = Math.max(next, r.to + 1);
      }
      return next > part.to;
    })) sources.delete(s.id);
  }
  return [...sources.values()];
}

export async function patrolReadable(app: App, userId: string, spaces: string[], sources: Fresh[], pinned = false): Promise<Fresh[]> {
  const allowed = new Set(spaces);
  return seqFilter(sources, async s => {
    if (!allowed.has(s.space_id) || (s.kind === "chat" && !contextActive("chats")) || closedClassOf("sources", s)) return false;
    const current = await revisionOf(app, s);
    return !!current && (!pinned || sameRevision(current, s.revision)) && await sourceVisible(app, userId, s.id) === true;
  });
}

/**
 * Read one bounded page in a frozen, half-open window. The legacy timestamp seeds just the first window.
 * It pages the library's local publication time, not the event timestamp: normal upsertSource gives each
 * new/revised material its local updated_at. A source written with an older updated_at behind the
 * saved tuple (e.g. historical peer import, backdated SQL, or clock skew) is not covered by this cursor.
 */
export async function freshPage(app: App, userId: string, since: string, at: string, limit: number): Promise<Page> {
  // Pin the window before advancing the diagnostic timestamp or starting a fallible stage.
  // Use a conditional update so a second worker cannot reopen or overwrite a newer window.
  const { prior, cursor } = await tx(app.db, async () => {
    for (let tries = 0; tries < 3; tries++) {
      const previous = await kv(app, SOURCE_CURSOR);
      const saved = json<SourceCursor | null>(previous ?? "", null);
      if (previous && saved?.until) return { prior: previous, cursor: { ...saved, until: saved.until } };
      const cursor = { since: saved?.since ?? since, until: at };
      const prior = JSON.stringify(cursor);
      const written = previous === undefined
        ? await setKv(app.db, SOURCE_CURSOR, prior, false)
        : !!(await run(app.db, "update kv set value=? where key=? and value=?", prior, SOURCE_CURSOR, previous)).changes;
      if (written) return { prior, cursor: { ...cursor, last: undefined } };
    }
    throw new Error("巡检材料窗口正在更新，请等下一轮");
  });
  since = cursor.since;
  const { until, last } = cursor;
  // Leave the boundary millisecond to the next window, even across a restart. Never move back.
  if (until <= since) return { sources: [], since, prior, next: { since } };
  // The page comes from the shared list of changes; the saved place keeps the bare source id, as it always did.
  const { changes, next } = await workChanges(app, { userId, spaces: await personalContextSpaces(app, userId), since, until, limit, kinds: ["doc", "chat"], alone: true,
    after: last && { at: last.at, id: `src:${last.id}` } });
  return { sources: changes.map(c => withRevision(c.source!)), since, prior, next: next ? { since, until, last: { at: next.at, id: next.id.slice(4) } } : { since: until } };
}

/** Start the next window at `at`, dropping any page in progress. */
export async function restartFresh(app: App, at: string) {
  await setKv(app.db, SOURCE_CURSOR, JSON.stringify({ since: at }));
}

/** Advance after a completed turn, durable deferral or explicit skip. */
export async function commitFresh(app: App, page: Page, skipped?: Fresh[], allowed?: () => boolean | Promise<boolean>): Promise<"committed" | "stale" | "full"> {
  return tx(app.db, async () => {
    if (skipped) await lockSkipped(app);
    if (await kv(app, SOURCE_CURSOR) !== page.prior || await allowed?.() === false) return "stale";
    if (skipped && (await skippedWith(app, skipped)).length > KEEP) return "full";
    if (!(await run(app.db, "update kv set value=? where key=? and value=?", JSON.stringify(page.next), SOURCE_CURSOR, page.prior)).changes) return "stale";
    if (skipped) await keepSkippedLocked(app, skipped, page.since);
    return "committed";
  });
}

/** The sources an item's refs name ("src:<id>#L1-L4" or a bare id). */
const refIds = (refs: string[]) => refs.map((r) => r.replace(/^src:/, "").split("#")[0]);

/** A skipped source may have moved into another person's space before the sweep.
 * Check the same boundary for a preview, a sweep and the ids still waiting. */
async function liveSources(app: App, userId: string, ids: string[], preview = 0) {
  if (!ids.length) return [];
  return all<SourceRow & { snip: string }>(app.db,
    `select id, space_id, uri, title, kind, updated_at, hash,
       case when ?=0 then '' when kind='chat' then substr(text, -cast(? as integer)) else substr(text, 1, ?) end snip
       from sources where deleted_at is null and id in (${ids.map(() => "?").join(",")})
         and space_id in (select id from spaces where kind <> 'personal' or owner_id = ?) order by updated_at desc`,
    preview, preview, preview, ...ids, userId);
}

/** Ingest records writes for a whole run. Never include memory labels or notification text. */
async function ingestResult(app: App, userId: string, runId: string) {
  const ingest = await getRun(app, runId);
  const writes = await runWrites(app, ingest);
  const memories = writes.filter(w => w.tool === "remember" || w.tool === "supersede").length;
  const items = (await all<{ kind: string; title: string }>(app.db,
    `select distinct i.id, i.kind, i.title from item_events e join items i on i.id=e.item_id
      where e.run_id=? and e.kind<>'reminded' and i.user_id=?`, runId, userId))
    .filter(i => !classify("items", i).length);
  // A notify call that handed the matter to triage left no notification for this user.
  const notified = writes.some(w => w.tool === "notify") && (await all<{ context: string }>(app.db,
    "select context from notifications where user_id=? and at between ? and ?",
    userId, ingest.startedAt, ingest.finishedAt)).some(n => json<{ runId?: string }>(n.context, {}).runId === runId);
  const changes = [
    memories && `留下 ${memories} 条记忆`,
    items.length && `更新了事项「${items.map(i => i.title).join("」「")}」`,
    notified && "发了提醒",
  ].filter(Boolean);
  return changes.join(" / ");
}

/** Match completed reads to the latest ingest of this version, once per batch. */
async function ingestResults(app: App, userId: string, fresh: Fresh[]) {
  const pending = new Map<string, { space: string; version: string }>();
  for (const s of fresh) {
    if (classify("sources", s).some(kind => kind !== "chats")) continue;
    const read = await ingestRead(app, userId, s.id);
    if (!read.v) continue;
    if (s.kind === "chat") {
      // The cursor alone also advances for skipped chats and when a run starts.
      const to = await ingestedTo(app, s.id);
      if (!to || to < await sourceLineCount(app, s.id) || !read.r.some(([a, b]) => a <= to && to <= b)) continue;
    } else if (read.v !== s.revision?.updated_at) continue;
    pending.set(s.id, { space: s.space_id, version: read.v });
  }
  const results = new Map<string, string>();
  if (!pending.size) return results;
  const since = [...pending.values()].map(s => s.version).sort()[0];
  // An ingest that handed off all its sources can finish without ever running the reader.
  const runs = await all<{ id: string; input: string; space_id: string; finished_at: string }>(app.db,
    `select id,input,space_id,finished_at from runs where user_id=? and kind='ingest' and status='done'
      and profile_id is not null and finished_at>=? order by finished_at desc`, userId, since);
  for (const r of runs) {
    const { sourceIds } = JSON.parse(r.input) as { sourceIds: string[] };
    const ids = sourceIds.filter(id => {
      const s = pending.get(id);
      return s && s.space === r.space_id && s.version <= r.finished_at;
    });
    if (!ids.length) continue;
    const detail = await ingestResult(app, userId, r.id);
    for (const id of ids) {
      results.set(id, detail && sourceIds.length > 1 ? `同批${detail}` : detail);
      pending.delete(id);
    }
    if (!pending.size) break;
  }
  return results;
}

async function watchedChat(app: App, userId: string, fresh: Fresh[]) {
  const chats = await chatsOfSources(app, fresh.filter(s => s.kind === "chat").map(s => s.id));
  return chats.length > 0 && await seqSome(extensions("watchContexts"), w => w.watchesAnyChat(app, userId, chats));
}

type Preview = Fresh & { ingest?: string };

export async function gateMaterial(app: App, userId: string, watching: Item[], fresh: Preview[], sent: { title: string }[], extra: Record<string, string> = {},
  limits: DecisionPlan["context"] = heartbeatContext): Promise<Record<string, string>> {
  const snippets = new Map((await liveSources(app, userId, fresh.map(s => s.id), limits.preview!)).map(r => [r.id, r.snip.replace(/\s+/g, " ").trim()]));
  const from = new Map<string, string[]>();
  for (const i of watching) for (const id of refIds(i.sourceRefs)) from.set(id, [...(from.get(id) ?? []), i.title]);
  // Where an item came from first: a reply there is the likeliest thing to matter.
  const ordered = [...fresh].sort((a, b) => Number(from.has(b.id)) - Number(from.has(a.id)));
  const owner = await isOwner(app, userId) ? await ownerContextParts(app, { now: true, state: true }) : {};
  const details = { ...owner, ...extra };
  let left = limits.extra;
  if (left !== null) for (const [key, text] of Object.entries(details)) {
    if (!left) delete details[key];
    else {
      details[key] = text.slice(0, left);
      left -= details[key].length;
    }
  }
  return {
    关注和等待中的事项: watching.map((i) => `- [${i.kind === "waiting" ? "等待" : "关注"}] ${i.title}${i.waitingOn ? `（等 ${i.waitingOn}）` : ""}${i.watch?.query ? `：关注 ${i.watch.query}` : ""}`).join("\n").slice(0, limits.items ?? undefined),
    上次巡检以来的新材料: ordered
      .map((s) => {
        const ingest = s.ingest === undefined ? "还没读到" : `已读，${s.ingest || "没留下记忆、事项更新或提醒"}`;
        return `- ${s.space_id}「${s.title}」(${s.kind})${from.has(s.id) ? `，事项「${from.get(s.id)!.join("」「")}」的来源` : ""}${snippets.get(s.id) ? `：${s.kind === "chat" ? "…" : ""}${snippets.get(s.id)}` : ""}\n  精读：${ingest}`;
      })
      .join("\n"),
    这段时间已经发给本人的通知: (sent.map((n) => `- ${n.title}`).join("\n") || "（无）").slice(0, limits.sent ?? undefined),
    ...details,
  };
}

const explicitRefs = (watching: Item[]) => new Set(watching.flatMap(i => {
  const selected = Array.isArray(i.watch?.sources) ? i.watch.sources.filter(x => typeof x === "string") : [];
  return refIds([...i.sourceRefs, ...selected]);
}));

export type Gate = { look: boolean; why: string; skip?: true; defer?: "precheck" | "gap" };

/** Whether the agent should look at this tick's new material; `why` goes on the run. */
export async function heartbeatGate(app: App, watching: Item[], fresh: Fresh[], sent: { title: string }[], signal?: AbortSignal,
  extra: Record<string, string> = {}, ref?: string, tick?: { schedule?: string; active: Item[] }): Promise<Gate> {
  const userId = ref ? await runUser(app, ref) : (await hostAccount(app)).userId;
  const refs = explicitRefs((tick?.active ?? watching).filter(i => !classify("items", i).length));
  const related = fresh.some(s => refs.has(s.id));
  const gap = app.config.heartbeat.minGapMinutes;
  if (tick?.schedule && !related && gap && await one(app.db,
    "select 1 from runs where kind='heartbeat' and user_id=? and profile_id is not null and finished_at>? limit 1",
    userId, new Date(Date.now() - gap * 60_000).toISOString())) {
    return { look: false, defer: "gap", why: `上次巡检助手结束还不到 ${gap} 分钟，这批材料到时候再看` };
  }
  if (app.config.heartbeat.gate === "off") return { look: true, why: "" };
  const results = await ingestResults(app, userId, fresh);
  if (!related && fresh.every(s => results.get(s.id) === "") && !await watchedChat(app, userId, fresh)) {
    return { look: false, defer: "precheck", why: "精读已读完，没留下记忆、事项更新或提醒，这批材料留到补看" };
  }
  if (fresh.length > MAX_FRESH) return { look: true, why: `新材料 ${fresh.length} 份，超过预筛能看的 ${MAX_FRESH} 份，直接交给助手` };
  const preview = fresh.map(s => ({ ...s, ingest: results.get(s.id) }));
  const result = await judgeGroup(app, userId, watching, preview, sent, signal, extra, ref);
  if (result.verdict === "cooling") {
    const refs = explicitRefs(watching);
    if (tick?.schedule === "heartbeat" && fresh.length && fresh.every(s => s.kind !== "chat" && !refs.has(s.id))) {
      const task = modelTask("heartbeat:heartbeat")!;
      const { tasks } = app.config.ai.decision;
      const action = tasks?.[heartbeatPlan.task]?.onNoJudge ?? tasks?.[task.id]?.onNoJudge ?? task.onNoJudge;
      if (action === "hold") return { look: false, why: "决策模型仍在限流；这批普通材料未判，留到补看，不启动助手" };
      if (action === "skip") return { look: false, skip: true, why: "决策模型仍在限流，跳过这批普通材料" };
    }
    return { look: true, why: "预筛限流；这批材料照常交给助手" };
  }
  return { look: result.verdict !== "defer", why: result.why };
}

async function judgeGroup(app: App, userId: string, watching: Item[], fresh: Preview[], sent: { title: string }[], signal: AbortSignal | undefined,
  extra: Record<string, string>, ref?: string): Promise<{ verdict: "look" | "defer" | "unknown" | "cooling"; why: string }> {
  const { decisionReady, DecisionCooling } = await import("../../kernel/asks/decision.ts");
  const modelTask = app.config.ai.decision.routes?.[heartbeatPlan.task] ? heartbeatPlan.task : "heartbeat";
  if (signal?.aborted || !await decisionReady(app, modelTask)) return { verdict: "unknown", why: "" };
  try {
    const sources = fresh.map(s => s.id);
    const chats = await heartbeatPlan.chatIds(app, sources);
    const { plan } = await effectiveDecisionPlan(app, await heartbeatPlan.plan(app), userId, chats.length === 1 ? chats[0] : undefined);
    const material = await gateMaterial(app, userId, watching, fresh, sent, extra, plan.context);
    const { match, decision } = await evaluateDecisionPlan(app, plan, material, { signal, ref, sources, modelTask });
    if (!decision) return { verdict: "unknown", why: "" };
    if (plan.questions.length > 1 || plan.questions[0].id !== plan.scene!.questionId || plan.combine.mode !== "any")
      return { verdict: match ? "look" : "defer", why: `预筛：按判断方案的 ${plan.questions.length} 道题判断，${match ? "要看" : "不用看"}` };
    const said = describeScene(decision, { yes: "要看", no: "不用看" });
    return match ? { verdict: "look", why: `预筛：${said}` } : { verdict: "defer", why: `预筛：新材料和关注、等待的事项无关（${said}）` };
  } catch (e) {
    if (e instanceof DecisionCooling) return { verdict: "cooling", why: "" };
    return { verdict: "unknown", why: `预筛没成（${(e as Error).message.slice(0, 120)}），直接交给助手` };
  }
}

/** Serialize edits to both deferred KV values (SQLite writer transaction, PostgreSQL row lock). */
async function lockSkipped(app: App) {
  await setKv(app.db, SKIPPED, "[]", false);
  await run(app.db, "update kv set value=value where key=?", SKIPPED);
}

/** Remember what a "no" skipped, for the next sweep. */
export async function keepSkipped(app: App, fresh: Fresh[], since?: string): Promise<boolean> {
  return tx(app.db, async () => {
    await lockSkipped(app);
    return keepSkippedLocked(app, fresh, since);
  });
}

async function keepSkippedLocked(app: App, fresh: Fresh[], since?: string): Promise<boolean> {
  const ids = await skippedWith(app, fresh);
  // Never silently evict a deferred source. If full, read the current page now or retry it later.
  if (ids.length > KEEP) return false;
  await setKv(app.db, SKIPPED, JSON.stringify(ids));
  if (since) {
    const starts = await skippedSince(app);
    for (const s of fresh) if (!starts[s.id] || since < starts[s.id]) starts[s.id] = since;
    await setKv(app.db, SKIPPED_SINCE, JSON.stringify(starts));
  }
  if (!await kv(app, SWEEP_AT)) await setKv(app.db, SWEEP_AT, now());
  return true;
}

const skippedWith = async (app: App, fresh: Fresh[]) => [...new Set([...await skippedIds(app), ...fresh.map(s => s.id)])];
const skippedSince = async (app: App) => json<Record<string, string>>(await kv(app, SKIPPED_SINCE) ?? "", {});

async function skippedIds(app: App): Promise<string[]> {
  try {
    const v = JSON.parse(await kv(app, SKIPPED) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/**
 * The skipped sources a sweep is due for: those still there, once `sweepHours` have passed since the
 * last sweep (or since the first skip), or earlier if the caller needs queue space.
 */
export async function sweepDue(app: App, pressure = false): Promise<Fresh[]> {
  const due = async () => {
    const at = Date.parse(await kv(app, SWEEP_AT) ?? "");
    return pressure || !Number.isFinite(at) || Date.now() - at >= app.config.heartbeat.sweepHours * 3600_000;
  };
  if (!(await skippedIds(app)).length || !await due()) return [];
  return tx(app.db, async () => {
    await lockSkipped(app);
    if (!await due()) return [];
    const starts = await skippedSince(app);
    return (await liveSources(app, (await hostAccount(app)).userId, await skippedIds(app))).map(({ snip: _snip, ...s }) => ({
      ...withRevision(s), ...(starts[s.id] ? { since: starts[s.id] } : {}),
    }));
  });
}

/**
 * Remove only the exact deferred version/window the Agent was offered. A later deferral or revision
 * stays in the queue, as do materials not handed to this batch. Deleted sources need no sweep.
 */
export async function swept(app: App, handed: Fresh[], ref?: string, allowed?: () => boolean | Promise<boolean>) {
  const done = await tx(app.db, async () => {
    await lockSkipped(app);
    if (await allowed?.() === false) return [];
    const { userId } = await hostAccount(app);
    const ids = await skippedIds(app);
    const starts = await skippedSince(app);
    const live = new Map((await liveSources(app, userId, ids)).map(r => [r.id, r]));
    const done = new Set((await seqFilter(handed, async s => {
      const current = live.get(s.id);
      return current && starts[s.id] === s.since && sameRevision(current, s.revision) &&
        current.space_id === s.space_id && current.kind === s.kind && current.uri === s.uri &&
        await sourceVisible(app, userId, s.id) === true;
    })).map(s => s.id));
    const left = ids.filter(id => live.has(id) && !done.has(id));
    await setKv(app.db, SKIPPED, JSON.stringify(left));
    await setKv(app.db, SKIPPED_SINCE, JSON.stringify(Object.fromEntries(left.filter(id => starts[id]).map(id => [id, starts[id]]))));
    if (!left.length) await setKv(app.db, SWEEP_AT, now());
    return [...done];
  });
  if (ref && done.length) await recordDecisionSweep(app, done, ref);
}
