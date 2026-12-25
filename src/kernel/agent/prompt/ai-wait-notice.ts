import { seqFlatMap, seqMap, seqSome } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { allProfiles, type AgentProfile } from "../../../core/config.ts";
import { one, setKv, oneAtATime } from "../../../core/db.ts";
import { json, localStamp, truncate } from "../../../core/util.ts";
import { markReadIds, notify } from "../../asks/notify.ts";
import { can } from "../../identity/permissions.ts";
import { modelDisplayName } from "../ai/ai-keys.ts";
import { backendAvailable } from "../backends/availability.ts";
import { downReason, excludedReason, hasRoom } from "../backends/capacity.ts";
import { runClasses, type RunClass } from "../run/run-classes.ts";
import { usedProfiles, type PolicyScope } from "./ai-policy.ts";

/**
 * Runs that waited for the AIs they are kept to and gave up (`waitForPolicy`). One AI being full or
 * out for an hour fails dozens of background runs, so the person is told per AI, not per run: the first
 * one rings, later ones are counted on the same card (edited in place, no ping), and once the AI can be
 * used again and nothing has given up on it for a while the card says so and counts as read.
 * Kept in kv: a restart in the middle neither rings again nor loses the count.
 */
const KEY = "ai_wait_notices";
const MINUTE = 60_000;
/** The card's numbers are brought up to date at most this often. */
export const UPDATE_MS = 10 * MINUTE;
/** Nothing gave up for this long, and the AI is usable: it is over. */
export const QUIET_MS = 30 * MINUTE;
/** The same AI rings at most once in this long: a night that comes and goes is one ping. */
export const RING_MS = 12 * 60 * MINUTE;
/** Nothing has waited for it for this long (its rule changed, the backend was removed): closed as well. */
const IDLE_MS = 24 * 60 * MINUTE;
const RUNS_KEPT = 200;

type Wait = {
  id: string; userId: string; use: string[];
  /** When it last rang; when this stretch began, the latest time a run gave up, and when the card was last written. */
  rung: number; since: number; last: number; told: number;
  classes: Partial<Record<RunClass, number>>; latest: RunClass; runs: string[]; why: string;
  settled?: boolean;
};
const load = async (app: App): Promise<Record<string, Wait>> => JSON.parse((await one<{ value: string }>(app.db, "select value from kv where key = ?", KEY))?.value ?? "{}");
const save = (app: App, waits: Record<string, Wait>) => setKv(app.db, KEY, JSON.stringify(waits));
async function noticeOf(app: App, id: string) {
  const row = await one<{ read_at: string | null; context: string | null }>(app.db, "select read_at, context from notifications where id = ?", id);
  if (!row) return null;
  const { deferred, pushed, quiet } = json<{ deferred?: number; pushed?: unknown; quiet?: string }>(row.context, {});
  return { read: !!row.read_at, deferred: !!deferred, sent: !!(pushed || quiet) };
}

const blocked = async (app: App, userId: string, p: AgentProfile) =>
  await excludedReason(app, p) ?? await downReason(app, p) ?? (await backendAvailable(p, app.home, app, userId) ? null : "没装好或没登录");

async function namesOf(app: App, use: string[]) {
  const profiles = allProfiles(app.config);
  return seqMap(use, async ref => {
    if (!ref.startsWith("ai:")) return `“${app.config.agents.groups.find(g => g.id === ref)?.name ?? ref}”组`;
    const [id, model, effort] = ref.slice(3).split("·").map(x => x.trim());
    return [profiles.find(p => p.id === id)?.name ?? id, model && await modelDisplayName(model), effort].filter(Boolean).join(" · ");
  });
}
const shortName = (names: string[]) => names.length > 1 ? `${names[0]} 等 ${names.length} 个` : names[0]!;
const stampOf = (app: App, t: number) => localStamp(t, app.config.timezone, { short: true });
const total = (w: Wait) => Object.values(w.classes).reduce((a, n) => a + n, 0);
const breakdown = (w: Wait) => {
  const parts = Object.entries(w.classes).map(([id, n]) => `${runClasses[id as RunClass].name} ${n} 次`);
  return parts.length > 1 ? `（${parts.join("、")}）` : "";
};

async function reasons(app: App, use: string[], userId: string) {
  return (await seqFlatMap(usedProfiles(app, use), async p => {
    const why = await blocked(app, userId, p) ?? (await hasRoom(app, p) ? null : "同时能跑的名额占满了");
    return why ? [`${[p.name ?? p.id, p.model && await modelDisplayName(p.model)].filter(Boolean).join(" · ")}：${why}`] : [];
  })).slice(0, 3).join("；");
}

async function openBody(app: App, w: Wait) {
  const several = w.use.length > 1, rule = app.config.agents.policy.classes[w.latest];
  const title = (await one<{ title: string }>(app.db, "select title from runs where id = ?", w.runs.at(-1)!))?.title;
  const byRule = rule?.strict && JSON.stringify([...rule.use].sort()) === JSON.stringify([...w.use].sort());
  return [
    `只能用${several ? "这几个 AI" : "这个 AI"}的任务，排队到时限也没轮到。${stampOf(app, w.since)} 起 ${total(w)} 次没做成${breakdown(w)}。`,
    several ? `能用的：${(await namesOf(app, w.use)).join("、")}` : "",
    w.why && `原因：${w.why}`,
    title && `最近一次：${truncate(title, 80)}`,
    `又能用了以后，这条会自己收起。${await can(app, w.userId, "settings.ai.edit")
      ? `不想让它们干等，可以多给几个 AI 或关掉“只用这些”：${byRule ? `设置 → 后端与模型 → 规则 →“${runClasses[w.latest].name}”` : "Agent 页里这个 Agent 的“能用的 AI”"}。` : ""}`,
  ].filter(Boolean).join("\n");
}

async function tell(app: App, w: Wait, now: number, ring: boolean) {
  const old = ring ? null : await noticeOf(app, w.id);
  // Held for the morning, it has not rung yet: the newer state waits in its place. Nowhere but on the web
  // and not read there: still unread. Otherwise the card it went out as is edited, without a ping.
  const waiting = !!old && !old.read && !old.sent;
  const n = await notify(app, {
    userId: w.userId, title: `等不到 AI：${shortName(await namesOf(app, w.use))}`, body: await openBody(app, w), link: `#/runs/${w.runs.at(-1)}`, plain: true, tone: "warning",
    ...(ring ? {} : { replaces: w.id, urgency: waiting ? "normal" as const : "silent" as const }),
  }, { push: !waiting || old.deferred });
  w.id = n.id;
  w.told = now;
  if (ring) w.rung = now;
}

/** A run gave up waiting for the AIs of its range. */
export async function reportAiTimeout(app: App, scope: Pick<PolicyScope, "classId" | "use">, runId: string, userId: string, now = Date.now()) {
  const waits = await load(app), key = JSON.stringify([userId, [...scope.use].sort()]);
  const prior = waits[key], live = prior && now - prior.rung < RING_MS && await noticeOf(app, prior.id) ? prior : undefined;
  const w: Wait = live && !live.settled ? live
    : { id: live?.id ?? "", userId, use: scope.use, rung: live?.rung ?? now, since: now, last: now, told: 0, classes: {}, latest: scope.classId, runs: [], why: "" };
  if (w.runs.includes(runId)) return;
  w.last = now;
  w.latest = scope.classId;
  w.classes[scope.classId] = (w.classes[scope.classId] ?? 0) + 1;
  w.runs = [...w.runs, runId].slice(-RUNS_KEPT);
  w.why = await reasons(app, scope.use, userId);
  if (!live) {
    // A stretch that outlasted the last ring is said again; the old card is history.
    if (prior) await markReadIds(app, [prior.id]);
    await tell(app, w, now, true);
  } else if (now - w.told >= UPDATE_MS) await tell(app, w, now, false);
  waits[key] = w;
  await save(app, waits);
}

async function settle(app: App, w: Wait, usable: boolean) {
  const name = shortName(await namesOf(app, w.use));
  const span = [...new Set([stampOf(app, w.since), stampOf(app, w.last)])].join(" 到 ");
  const n = await notify(app, {
    userId: w.userId, title: usable ? `又能用了：${name}` : `没有任务再等它了：${name}`, link: "#/runs", plain: true, tone: "done",
    body: `${span} 有 ${total(w)} 次没做成${breakdown(w)}。有的会自动重来，要补的在运行记录里重试。`,
    replaces: w.id, urgency: "silent",
  });
  await markReadIds(app, [n.id]);
  w.id = n.id;
  w.settled = true;
}

/** Every minute in the service: brings the counts up to date and closes what is over. */
export async function sweepAiWaits(app: App, now = Date.now()) {
  const waits = await load(app), before = JSON.stringify(waits);
  for (const [key, w] of Object.entries(waits)) {
    try {
      if (!await noticeOf(app, w.id) || (w.settled && now - w.rung >= RING_MS)) { delete waits[key]; continue; }
      if (w.settled) continue;
      const quiet = now - w.last, usable = quiet >= QUIET_MS && await seqSome(usedProfiles(app, w.use), async p => !await blocked(app, w.userId, p));
      if (usable || quiet >= IDLE_MS) await settle(app, w, usable);
      else if (w.last > w.told && now - w.told >= UPDATE_MS) await tell(app, w, now, false);
    } catch (e) { console.warn(`[omem] 等不到 AI 的提醒没有更新：${(e as Error).message}`); }
  }
  if (JSON.stringify(waits) !== before) await save(app, waits);
}

export function startAiWaitNotices(app: App) {
  const timer = setInterval(oneAtATime(() => sweepAiWaits(app)), MINUTE);
  timer.unref();
  app.events.once("close", () => clearInterval(timer));
}
