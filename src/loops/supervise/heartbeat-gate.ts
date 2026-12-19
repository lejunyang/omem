import { DecisionCooling } from "../../kernel/asks/decision-pause.ts";
import { decideScene, describeScene, recordDecisionSweep } from "../../kernel/asks/decision-log.ts";
import type { App } from "../../core/app.ts";
import { all, one, run, setKv, tx } from "../../core/db.ts";
import { json, now } from "../../core/util.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { sourceVisible } from "../../kernel/identity/visibility.ts";
import { closedClassOf } from "../../kernel/modules/context-classes.ts";
import { contextActive } from "../../kernel/modules/context-state.ts";
import type { FreshSource } from "./heartbeat-material.ts";
import type { Item } from "../../context/items/store.ts";
import { ownerContextParts } from "../chat/owner-now.ts";

/**
 * Before a heartbeat tick hands its new material to the agent (minutes of work that nearly always
 * end in "nothing to tell"), the decision model is asked whether any of it could bear on what the
 * owner watches or waits for. It sees titles and a short piece of each new source, which of them is
 * where an item came from, the items, what was already sent, and where the owner is right now.
 *
 * A "no" skips the agent for this tick. What was skipped is not lost: it is kept and handed to the
 * agent in the next full sweep (at least every `heartbeat.sweepHours`), so a wrong "no" delays a
 * notice, it does not drop it. Without a decision model, with the gate off, with more new material
 * than the gate can be shown, or when the model fails, the default gate runs the agent as before.
 * The explicit batchGate pilot below instead records unjudged sources for a bounded future sweep.
 */
type Revision = { updated_at: string; hash: string };
export type Fresh = FreshSource & { revision?: Revision };
type SourceRow = FreshSource & Revision;
const withRevision = ({ updated_at, hash, ...s }: SourceRow): Fresh => ({ ...s, revision: { updated_at, hash } });

/** New sources the gate can be shown; past it nothing is skipped unseen. */
const MAX_FRESH = 30;
const SNIPPET = 160;
const SKIPPED = "heartbeat_skipped";
const SWEEP_AT = "heartbeat_sweep_at";
const SKIPPED_SINCE = "heartbeat_skipped_since";
const SOURCE_CURSOR = "heartbeat_source_cursor";
export const PATROL_BATCH = 60;
/** Skipped sources remembered for the next sweep. */
const KEEP = 200;

const kv = (app: App, key: string) => one<{ value: string }>(app.db, "select value from kv where key = ?", key)?.value;

type SourceCursor = { since: string; last?: { at: string; id: string }; until?: string };
type Page = { sources: Fresh[]; since: string; prior: string; next: SourceCursor };

function revisionOf(app: App, s: Fresh) {
  return one<Revision>(app.db,
    "select updated_at,hash from sources where id=? and space_id=? and kind=? and uri=? and deleted_at is null", s.id, s.space_id, s.kind, s.uri);
}

const sameRevision = (a: Revision | undefined, b: Revision | undefined) =>
  !!a && !!b && a.updated_at === b.updated_at && a.hash === b.hash;

export function patrolReadable(app: App, userId: string, spaces: string[], sources: Fresh[], pinned = false): Fresh[] {
  const allowed = new Set(spaces);
  return sources.filter(s => {
    if (!allowed.has(s.space_id) || (s.kind === "chat" && !contextActive("chats")) || closedClassOf("sources", s)) return false;
    const current = revisionOf(app, s);
    return !!current && (!pinned || sameRevision(current, s.revision)) && sourceVisible(app, userId, s.id) === true;
  });
}

/**
 * Read one bounded page in a frozen, half-open window. The legacy timestamp seeds just the first window.
 * It pages the library's local publication time, not the event timestamp: normal upsertSource gives each
 * new/revised material its local updated_at. A source written with an older updated_at behind the
 * saved tuple (e.g. historical peer import, backdated SQL, or clock skew) is not covered by this cursor.
 */
export function freshPage(app: App, userId: string, since: string, at: string, limit: number): Page {
  // Pin the window before advancing the diagnostic timestamp or starting a fallible stage.
  // Use a conditional update so a second worker cannot reopen or overwrite a newer window.
  const { prior, cursor } = tx(app.db, () => {
    for (let tries = 0; tries < 3; tries++) {
      const previous = kv(app, SOURCE_CURSOR);
      const saved = json<SourceCursor | null>(previous ?? "", null);
      if (previous && saved?.until) return { prior: previous, cursor: { ...saved, until: saved.until } };
      const cursor = { since: saved?.since ?? since, until: at };
      const prior = JSON.stringify(cursor);
      const written = previous === undefined
        ? setKv(app.db, SOURCE_CURSOR, prior, false)
        : !!run(app.db, "update kv set value=? where key=? and value=?", prior, SOURCE_CURSOR, previous).changes;
      if (written) return { prior, cursor: { ...cursor, last: undefined } };
    }
    throw new Error("巡检材料窗口正在更新，请等下一轮");
  });
  since = cursor.since;
  const { until, last } = cursor;
  // Leave the boundary millisecond to the next window, even across a restart. Never move back.
  if (until <= since) return { sources: [], since, prior, next: { since } };
  const rows = all<SourceRow>(app.db,
    `select id,space_id,uri,title,kind,updated_at,hash from sources
      where updated_at>=? and updated_at<? and (updated_at>? or (updated_at=? and id>?))
        and deleted_at is null and kind in ('chat','doc','note','web')
        and (?=1 or kind<>'chat')
        and space_id in (select id from spaces where kind<>'personal' or owner_id=?)
      order by updated_at,id limit ?`,
    since, until, last?.at ?? since, last?.at ?? since, last?.id ?? "", Number(contextActive("chats")), userId, limit + 1);
  const sources = rows.slice(0, limit);
  const tail = sources.at(-1);
  const next = rows.length > limit && tail ? { since, until, last: { at: tail.updated_at, id: tail.id } } : { since: until };
  return { sources: sources.map(withRevision), since, prior, next };
}

/** Only a successful Agent turn or a durable deferral may move this page's checkpoint. */
export function commitFresh(app: App, page: Page, skipped?: Fresh[], allowed?: () => boolean): "committed" | "stale" | "full" {
  return tx(app.db, () => {
    if (skipped) lockSkipped(app);
    if (kv(app, SOURCE_CURSOR) !== page.prior || allowed?.() === false) return "stale";
    if (skipped && skippedWith(app, skipped).length > KEEP) return "full";
    if (!run(app.db, "update kv set value=? where key=? and value=?", JSON.stringify(page.next), SOURCE_CURSOR, page.prior).changes) return "stale";
    if (skipped) keepSkippedLocked(app, skipped, page.since);
    return "committed";
  });
}

/** The sources an item's refs name ("src:<id>#L1-L4" or a bare id). */
const refIds = (refs: string[]) => refs.map((r) => r.replace(/^src:/, "").split("#")[0]);

/** A skipped source may have moved into another person's space before the sweep.
 * Check the same boundary for a preview, a sweep and the ids still waiting. */
function liveSources(app: App, ids: string[], preview = false) {
  if (!ids.length) return [];
  const { userId } = hostAccount(app);
  return all<SourceRow & { snip: string }>(app.db,
    `select id, space_id, uri, title, kind, updated_at, hash,
       case when ?=0 then '' when kind='chat' then substr(text, -${SNIPPET}) else substr(text, 1, ${SNIPPET}) end snip
       from sources where deleted_at is null and id in (${ids.map(() => "?").join(",")})
         and space_id in (select id from spaces where kind <> 'personal' or owner_id = ?) order by updated_at desc`,
    preview ? 1 : 0, ...ids, userId);
}

export function gateMaterial(app: App, watching: Item[], fresh: Fresh[], sent: { title: string }[], extra: Record<string, string> = {}): Record<string, string> {
  const snippets = new Map(liveSources(app, fresh.map(s => s.id), true).map(r => [r.id, r.snip.replace(/\s+/g, " ").trim()]));
  const from = new Map<string, string[]>();
  for (const i of watching) for (const id of refIds(i.sourceRefs)) from.set(id, [...(from.get(id) ?? []), i.title]);
  // Where an item came from first: a reply there is the likeliest thing to matter.
  const ordered = [...fresh].sort((a, b) => Number(from.has(b.id)) - Number(from.has(a.id)));
  return {
    关注和等待中的事项: watching.map((i) => `- [${i.kind === "waiting" ? "等待" : "关注"}] ${i.title}${i.waitingOn ? `（等 ${i.waitingOn}）` : ""}${i.watch?.query ? `：关注 ${i.watch.query}` : ""}`).join("\n"),
    上次巡检以来的新材料: ordered
      .map((s) => `- ${s.space_id}「${s.title}」(${s.kind})${from.has(s.id) ? `，事项「${from.get(s.id)!.join("」「")}」的来源` : ""}${snippets.get(s.id) ? `：${s.kind === "chat" ? "…" : ""}${snippets.get(s.id)}` : ""}`)
      .join("\n"),
    这段时间已经发给本人的通知: sent.map((n) => `- ${n.title}`).join("\n") || "（无）",
    ...ownerContextParts(app, { now: true, state: true }),
    // What the caller knows besides (how the owner took earlier reminders of this kind, core/notify-outcome.ts).
    ...extra,
  };
}

const INSTRUCTIONS =
  "这是定期巡检前的预筛。材料里有本人关注或在等的事项，和上次巡检以来新增或变化的材料（标题和一小段内容；聊天给的是最新的一段）。判断这些新材料里有没有值得助手读一遍的：对方回复了本人在等的事、关注的项目有新进展或新阻塞、有人点名本人或给本人派了事、截止时间变了、和某个事项说的是同一件事。有任何一份可能是，就选“要看”。新材料都和这些事项无关（别的群的闲聊、系统通知、无关的文档），或者说的是本人此刻就在场、已经知道的事，选“不用看”。拿不准选“要看”。";

const explicitRefs = (watching: Item[]) => new Set(watching.flatMap(i => {
  const selected = Array.isArray(i.watch?.sources) ? i.watch.sources.filter(x => typeof x === "string") : [];
  return refIds([...i.sourceRefs, ...selected]);
}));

export type Gate = { look: boolean; why: string };

/** Whether the agent should look at this tick's new material; `why` goes on the run. */
export async function heartbeatGate(app: App, watching: Item[], fresh: Fresh[], sent: { title: string }[], signal?: AbortSignal, extra: Record<string, string> = {}, ref?: string, scheduled = false): Promise<Gate> {
  if (app.config.heartbeat.gate === "off") return { look: true, why: "" };
  if (fresh.length > MAX_FRESH) return { look: true, why: `新材料 ${fresh.length} 份，超过预筛能看的 ${MAX_FRESH} 份，直接交给助手` };
  const result = await judgeGroup(app, watching, fresh, sent, signal, extra, ref);
  if (result.verdict === "cooling") {
    const refs = explicitRefs(watching);
    if (scheduled && fresh.length && fresh.every(s => s.kind !== "chat" && !refs.has(s.id))) {
      return { look: false, why: "决策模型仍在限流；这批普通材料未判，留到补看，不启动助手" };
    }
    return { look: true, why: "预筛限流；这批材料照常交给助手" };
  }
  return { look: result.verdict !== "defer", why: result.why };
}

async function judgeGroup(app: App, watching: Item[], fresh: Fresh[], sent: { title: string }[], signal: AbortSignal | undefined,
  extra: Record<string, string>, ref?: string, allowed?: () => boolean): Promise<{ verdict: "look" | "defer" | "unknown" | "cooling"; why: string }> {
  const { decisionReady } = await import("../../kernel/asks/decision.ts");
  if (signal?.aborted || allowed?.() === false || !decisionReady(app)) return { verdict: "unknown", why: "" };
  try {
    const material = gateMaterial(app, watching, fresh, sent, extra);
    // A small number of sources need not mean a small request (watch lists, titles, prior notices).
    // In the pilot never truncate unseen input into a negative classification.
    if (allowed && Buffer.byteLength(JSON.stringify(material)) > 32 * 1024) return { verdict: "unknown", why: "" };
    const r = await decideScene(app, "heartbeat", material, { type: "yesno", instructions: INSTRUCTIONS, yes: "要看", no: "不用看" }, { signal, ref, sources: fresh.map((s) => s.id) });
    if (!r) return { verdict: "unknown", why: "" };
    const said = describeScene(r, { yes: "要看", no: "不用看" });
    return r.taken === "yes" ? { verdict: "look", why: `预筛：${said}` } : { verdict: "defer", why: `预筛：新材料和关注、等待的事项无关（${said}）` };
  } catch (e) {
    if (e instanceof DecisionCooling) return { verdict: "cooling", why: "" };
    return { verdict: "unknown", why: `预筛没成（${(e as Error).message.slice(0, 120)}），直接交给助手` };
  }
}

// Five light judgments at most for a 60-source tick. At high water, admit at most one group
// and drain at most two older groups even before their normal sweep is due.
export const GATE_GROUP = 12;
export const patrolPressure = (app: App) => skippedIds(app).length > KEEP - PATROL_BATCH;
export const canDefer = (app: App, sources: Fresh[]) => skippedWith(app, sources).length <= KEEP;

/** Only explicit watched source IDs bypass the classifier. Due sweep candidates bypass it at the caller. */
export async function batchHeartbeatGate(app: App, watching: Item[], current: Fresh[], sent: { title: string }[], signal: AbortSignal,
  extra: Record<string, string>, ref: string, allowed: () => boolean) {
  const refs = explicitRefs(watching);
  const look = current.filter(s => refs.has(s.id)), ordinary = current.filter(s => !refs.has(s.id));
  const direct = look.length;
  const later: Fresh[] = [];
  let unknown = 0;
  const budget = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  for (let i = 0; i < ordinary.length; i += GATE_GROUP) {
    signal.throwIfAborted();
    const group = ordinary.slice(i, i + GATE_GROUP);
    const { verdict } = budget.aborted ? { verdict: "unknown" } : await judgeGroup(app, watching, group, sent, budget, extra, ref, allowed);
    if (verdict === "unknown" || verdict === "cooling") {
      unknown = ordinary.length - i;
      later.push(...ordinary.slice(i)); // No further model calls this tick. Not a negative verdict.
      break;
    }
    (verdict === "look" ? look : later).push(...group);
  }
  signal.throwIfAborted();
  if (!allowed()) return null;
  const why = `巡检分批预筛：事项直接引用 ${direct} 份，要看 ${look.length - direct} 份，不用看 ${later.length - unknown} 份，未判定 ${unknown} 份`;
  return { look, later, why };
}

/** Serialize edits to both deferred KV values (SQLite writer transaction, PostgreSQL row lock). */
function lockSkipped(app: App) {
  setKv(app.db, SKIPPED, "[]", false);
  run(app.db, "update kv set value=value where key=?", SKIPPED);
}

/** Remember what a "no" skipped, for the next sweep. */
export function keepSkipped(app: App, fresh: Fresh[], since?: string): boolean {
  return tx(app.db, () => {
    lockSkipped(app);
    return keepSkippedLocked(app, fresh, since);
  });
}

function keepSkippedLocked(app: App, fresh: Fresh[], since?: string): boolean {
  const ids = skippedWith(app, fresh);
  // Never silently evict a deferred source. If full, read the current page now or retry it later.
  if (ids.length > KEEP) return false;
  setKv(app.db, SKIPPED, JSON.stringify(ids));
  if (since) {
    const starts = skippedSince(app);
    for (const s of fresh) if (!starts[s.id] || since < starts[s.id]) starts[s.id] = since;
    setKv(app.db, SKIPPED_SINCE, JSON.stringify(starts));
  }
  if (!kv(app, SWEEP_AT)) setKv(app.db, SWEEP_AT, now());
  return true;
}

const skippedWith = (app: App, fresh: Fresh[]) => [...new Set([...skippedIds(app), ...fresh.map(s => s.id)])];
const skippedSince = (app: App) => json<Record<string, string>>(kv(app, SKIPPED_SINCE) ?? "", {});

function skippedIds(app: App): string[] {
  try {
    const v = JSON.parse(kv(app, SKIPPED) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/**
 * The skipped sources a sweep is due for: those still there, once `sweepHours` have passed since the
 * last sweep (or since the first skip), or earlier if the caller needs queue space.
 */
export function sweepDue(app: App, pressure = false): Fresh[] {
  const due = () => {
    const at = Date.parse(kv(app, SWEEP_AT) ?? "");
    return pressure || !Number.isFinite(at) || Date.now() - at >= app.config.heartbeat.sweepHours * 3600_000;
  };
  if (!skippedIds(app).length || !due()) return [];
  return tx(app.db, () => {
    lockSkipped(app);
    if (!due()) return [];
    const starts = skippedSince(app);
    return liveSources(app, skippedIds(app)).map(({ snip: _snip, ...s }) => ({
      ...withRevision(s), ...(starts[s.id] ? { since: starts[s.id] } : {}),
    }));
  });
}

/**
 * Remove only the exact deferred version/window the Agent was offered. A later deferral or revision
 * stays in the queue, as do materials not handed to this batch. Deleted sources need no sweep.
 */
export function swept(app: App, handed: Fresh[], ref?: string, allowed?: () => boolean) {
  const done = tx(app.db, () => {
    lockSkipped(app);
    if (allowed?.() === false) return [];
    const { userId } = hostAccount(app);
    const ids = skippedIds(app);
    const starts = skippedSince(app);
    const live = new Map(liveSources(app, ids).map(r => [r.id, r]));
    const done = new Set(handed.filter(s => {
      const current = live.get(s.id);
      return current && starts[s.id] === s.since && sameRevision(current, s.revision) &&
        current.space_id === s.space_id && current.kind === s.kind && current.uri === s.uri &&
        sourceVisible(app, userId, s.id) === true;
    }).map(s => s.id));
    const left = ids.filter(id => live.has(id) && !done.has(id));
    setKv(app.db, SKIPPED, JSON.stringify(left));
    setKv(app.db, SKIPPED_SINCE, JSON.stringify(Object.fromEntries(left.filter(id => starts[id]).map(id => [id, starts[id]]))));
    if (!left.length) setKv(app.db, SWEEP_AT, now());
    return [...done];
  });
  if (ref && done.length) recordDecisionSweep(app, done, ref);
}
