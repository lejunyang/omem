import { seqEvery } from "../../../core/seq.ts";
import { hostAccount } from "../../../kernel/identity/space-jobs.ts";
import { canAccessRun, runAudience } from "../../../kernel/identity/permissions.ts";
import { runPredicate, type RunAudience } from "../../../kernel/identity/run-scope.ts";
import type { App } from "../../../core/app.ts";
import type { AgentProfile, ReplayAxis } from "../../../core/config.ts";
import { all, one } from "../../../core/db.ts";
import { json, truncate } from "../../../core/util.ts";
import { resolveRunProfile } from "../../../kernel/agent/run/runner.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import type { ArmCheck } from "./arms.ts";
import { AXIS_LABEL, VERDICT_LABEL, JUDGE_NOT_CHOSEN, judgeChoice, sameFamily, type AI } from "./questions.ts";

export type ReplayRow = { id: string; task_run_id: string | null; signal: string; task_type: string | null; axis: ReplayAxis; variant: string; as_of: string; base_run_id: string; baseline_run_id: string | null; arm_run_id: string | null; touched: string; checks: string; verdict: string | null; judge: string; cost: string; status: string; at: string; finished_at: string | null };

// ------------------------------------------------------------------ reading the results

export type ReplayView = {
  id: string; at: string; finishedAt: string | null; status: string; signal: string; axis: string; axisLabel: string; verdict: string | null; verdictLabel: string;
  taskType: string | null; question: string; reason: string; by: string | null; agree: boolean | null; sameFamily: boolean; baseRunId: string; runId: string | null;
  checks: { baseline: string[]; variant: string[] }; effects: { id: string; effect: string; targetKind: string; targetId: string | null; /** A skill's name, when it is known. */ targetName?: string; note: string; status: string }[];
};

type EffectRow = { replay_id: string; id: string; effect: string; target_kind: string; target_id: string | null; note: string; status: string };
function toView(r: ReplayRow, effects: EffectRow[] = []): ReplayView {
  const v = json<{ question?: string; skillName?: string; injection?: string }>(r.variant, {});
  const j = json<{ reason?: string; by?: string; agree?: boolean; sameFamily?: boolean }>(r.judge, {});
  const c = json<{ baseline?: ArmCheck; variant?: ArmCheck }>(r.checks, {});
  const issues = (x?: ArmCheck) => [...(x?.leaks ?? []), ...(x?.problems ?? [])];
  return {
    id: r.id, at: r.at, finishedAt: r.finished_at, status: r.status, signal: r.signal, axis: r.axis, axisLabel: `${AXIS_LABEL[r.axis] ?? r.axis}${v.skillName || v.injection ? `「${v.skillName ?? v.injection}」` : ""}`, verdict: r.verdict, verdictLabel: VERDICT_LABEL[r.verdict ?? ""] ?? "进行中",
    taskType: r.task_type, question: v.question ?? "", reason: j.reason ?? "", by: j.by ?? null, agree: j.agree ?? null, sameFamily: !!j.sameFamily, baseRunId: r.base_run_id, runId: r.task_run_id,
    checks: { baseline: issues(c.baseline), variant: issues(c.variant) },
    effects: effects.map((e) => ({ id: e.id, effect: e.effect, targetKind: e.target_kind, targetId: e.target_id, ...(e.target_kind === "skill" ? { targetName: v.skillName ?? /^skill:(.+)$/.exec(e.target_id ?? "")?.[1] } : {}), note: e.note, status: e.status })),
  };
}

const replayLinks = ["base_run_id", "task_run_id", "baseline_run_id", "arm_run_id"] as const;

function replayAccess(viewer: RunAudience | undefined) {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (viewer) {
    const access = runPredicate(viewer);
    for (const column of replayLinks) {
      where.push(`(r.${column} is null or exists (select 1 from runs where id=r.${column} and ${access.sql}))`);
      params.push(...access.params);
    }
  }
  return { where, params };
}

/** 原题、复盘任务和两次重答都可能被引用。先筛范围再取最近几题，避免被看不到的题占满。 */
async function replayRows(app: App, viewer: RunAudience | undefined,
  opts: { since?: string; limit: number; profile?: string } | { finishedAfter: string }) {
  const { where, params } = replayAccess(viewer);
  let join = "";
  const digest = "finishedAfter" in opts;
  if (digest) {
    where.push("r.finished_at > ? and r.status in ('done', 'failed')");
    params.push(opts.finishedAfter);
  } else {
    if (opts.since) {
      where.push("r.at > ?");
      params.push(opts.since);
    }
    if (opts.profile !== undefined) {
      join = "join runs b on b.id = r.base_run_id";
      where.push("r.verdict in ('win', 'loss', 'tie')");
      where.push(opts.profile === "assistant" ? "b.kind = 'ask'" : "b.kind = 'agent' and json_extract(b.input, '$.spec') = ?");
      if (opts.profile !== "assistant") params.push(opts.profile);
    }
    params.push(opts.limit);
  }
  return all<ReplayRow>(app.db, `select r.* from replays r ${join} ${where.length ? "where " + where.join(" and ") : ""}
    order by r.at ${digest ? "asc" : "desc limit ?"}`, ...params);
}

async function replayViews(app: App, rows: ReplayRow[]) {
  const effects = new Map<string, EffectRow[]>();
  for (let i = 0; i < rows.length; i += 200) {
    const ids = rows.slice(i, i + 200).map(r => r.id);
    for (const e of await all<EffectRow>(app.db, `select replay_id, id, effect, target_kind, target_id, note, status from replay_effects
      where replay_id in (${ids.map(() => "?").join(",")}) order by at`, ...ids)) {
      const list = effects.get(e.replay_id) ?? [];
      list.push(e);
      effects.set(e.replay_id, list);
    }
  }
  return rows.map(r => toView(r, effects.get(r.id)));
}

export async function listReplays(app: App, opts: { limit?: number; since?: string } = {}): Promise<ReplayView[]> {
  const viewer = await runAudience(app, (await hostAccount(app)).userId);
  return replayViews(app, await replayRows(app, viewer, { since: opts.since, limit: Math.min(opts.limit ?? 30, 200) }));
}

/** For the settings page, the Agent page and `peer call <id> replays`: is it on, who judges, what happened last. */
export async function replayStatus(app: App) {
  const judge = await judgeChoice(app);
  const { userId } = await hostAccount(app);
  const { where, params } = replayAccess(await runAudience(app, userId));
  const schedule = await one<{ enabled: number; cron: string; last_run_at: string | null }>(app.db, "select enabled, cron, last_run_at from schedules where id = 'replay'");
  let assistant: AgentProfile | null = null;
  try { assistant = await resolveRunProfile(app, { userId, actor: { role: "assistant" } }); } catch {}
  const since = new Date(Date.now() - 28 * 86400_000).toISOString();
  const counts = await all<{ verdict: string; n: number }>(app.db, "select coalesce(verdict, 'running') verdict, count(*) n from replays where at > ? group by verdict", since);
  const agree = (await one<{ n: number; a: number }>(app.db, "select count(*) n, coalesce(sum(json_extract(judge, '$.agree') = 1), 0) a from replays where at > ? and json_extract(judge, '$.by') = 'judge'", since))!;
  return {
    enabled: !!schedule?.enabled,
    cron: schedule?.cron ?? null,
    lastRunAt: schedule?.last_run_at ?? null,
    judge: judge.chosen && judge.profile ? { profile: judge.profile.id, model: judge.profile.model ?? null, effort: judge.profile.effort ?? null, error: judge.error ?? null, sameFamilyAsAssistant: !!assistant && sameFamily(app, judge.profile, assistant) } : null,
    notice: !judge.chosen ? JUDGE_NOT_CHOSEN : judge.error ?? null,
    last: json<Record<string, unknown> | null>((await one<{ value: string }>(app.db, "select value from kv where key = 'replay_last'"))?.value, null),
    max: app.config.replay.max,
    days28: { verdicts: Object.fromEntries(counts.map((c) => [c.verdict, c.n])), judged: agree.n, agreed: agree.a },
    pendingEffects: (await one<{ n: number }>(app.db, `select count(*) n from replay_effects e join replays r on r.id = e.replay_id
      where e.status = 'pending' ${where.length ? "and " + where.join(" and ") : ""}`, ...params))!.n,
  };
}

/**
 * Routing evidence for list_ai_backends: model-axis replays of the last 28 days per model, by task type
 * and the model it was compared with (wins / ties / losses from that model's side, context peak ratio).
 * Fewer than 3 comparisons are left out.
 */
export async function replayModelEvidence(app: App): Promise<Map<string, { type: string; vs: string; w: number; t: number; l: number; tokens: number | null }[]>> {
  const since = new Date(Date.now() - 28 * 86400_000).toISOString();
  const rows = await all<{ verdict: string; task_type: string | null; variant: string; cost: string; base_ai: string | null }>(
    app.db,
    `select r.verdict, r.task_type, r.variant, r.cost, b.ai base_ai from replays r left join runs b on b.id = r.baseline_run_id
      where r.at > ? and r.axis in ('A1', 'A2') and r.verdict in ('win', 'loss', 'tie')`,
    since,
  );
  const groups = new Map<string, { key: string; type: string; vs: string; w: number; t: number; l: number; ratios: number[] }>();
  const add = (model: string, vs: string, type: string, result: "w" | "t" | "l", ratio: number | null) => {
    const k = `${model}#${type}#${vs}`;
    const g = groups.get(k) ?? { key: model, type, vs, w: 0, t: 0, l: 0, ratios: [] };
    g[result]++;
    if (ratio !== null && Number.isFinite(ratio)) g.ratios.push(ratio);
    groups.set(k, g);
  };
  const label = (a: AI) => `${a.profile}|${a.model ?? ""}`;
  for (const r of rows) {
    const variant = json<{ ai?: AI }>(r.variant, {}).ai;
    const base = json<AI | null>(r.base_ai, null);
    if (!variant || !base) continue;
    const cost = json<{ baseline?: { peak?: number }; variant?: { peak?: number } }>(r.cost, {});
    const ratio = cost.baseline?.peak && cost.variant?.peak ? cost.variant.peak / cost.baseline.peak : null;
    const type = r.task_type ?? "未标";
    const vs = (a: AI) => [a.profile, a.model, a.effort].filter(Boolean).join(" · ");
    add(label(variant), vs(base), type, r.verdict === "win" ? "w" : r.verdict === "loss" ? "l" : "t", ratio);
    add(label(base), vs(variant), type, r.verdict === "win" ? "l" : r.verdict === "loss" ? "w" : "t", ratio ? 1 / ratio : null);
  }
  const out = new Map<string, { type: string; vs: string; w: number; t: number; l: number; tokens: number | null }[]>();
  for (const g of groups.values()) {
    if (g.w + g.t + g.l < 3) continue;
    const tokens = g.ratios.length ? Math.round((g.ratios.reduce((a, b) => a + b, 0) / g.ratios.length) * 100) / 100 : null;
    out.set(g.key, [...(out.get(g.key) ?? []), { type: g.type, vs: g.vs, w: g.w, t: g.t, l: g.l, tokens }]);
  }
  return out;
}

/**
 * The “昨晚复盘” section of the 9:30 item digest: one line per replay since the last digest, then the
 * suggestions waiting for the owner (each with adopt / ignore buttons). Null when no replay ran, or the module is off.
 */
export async function replayDigest(app: App, since: string): Promise<{ text: string; effects: { id: string; label: string }[] } | null> {
  if (!moduleEnabled("improve")) return null;
  const viewer = await runAudience(app, (await hostAccount(app)).userId);
  const views = await replayViews(app, await replayRows(app, viewer, { finishedAfter: since }));
  if (!views.length) return null;
  const decided = views.filter((v) => v.verdict && v.verdict !== "failed");
  const lines = decided.length && decided.every((v) => v.verdict === "tie")
    ? [`${decided.length} 题都持平${views.length > decided.length ? `（另有 ${views.length - decided.length} 题没跑完）` : ""}`]
    : views.map((v) => `- 「${truncate(v.question, 40)}」· ${v.axisLabel} · ${v.verdictLabel}${v.reason ? `：${truncate(v.reason, 60)}` : v.checks.baseline.length || v.checks.variant.length ? `：${truncate([...v.checks.baseline.map((x) => `基线 ${x}`), ...v.checks.variant.map((x) => `变体 ${x}`)][0], 60)}` : ""}`);
  const pending = views.flatMap((v) => v.effects.filter((e) => e.status === "pending").map((e) => ({ id: e.id, label: `${e.targetId ? `${e.targetId}：` : ""}${e.note}` })));
  const done = views.flatMap((v) => v.effects.filter((e) => e.status === "applied"));
  return {
    text: [
      `**昨晚复盘（${views.length} 题）**`,
      lines.join("\n"),
      done.length ? `已自动处理：${done.length} 项（记忆重新复核、帮上忙的计数、页面检查、空间关联候选）` : "",
      pending.length ? `**需要你决定（${pending.length}）**\n${pending.map((p) => `- ${truncate(p.label, 120)}`).join("\n")}` : "",
    ].filter(Boolean).join("\n"),
    effects: pending,
  };
}

/** For the dreamer and memory review: how often replays found a memory helpful (it was taken away and the answer got worse). */
export async function helpedCounts(app: App, ids: string[]): Promise<Map<string, number>> {
  if (!ids.length) return new Map();
  return new Map((await all<{ target_id: string; n: number }>(app.db, "select target_id, count(*) n from replay_effects where target_kind = 'memory' and effect = 'helped' and target_id in (select value from json_each(?)) group by target_id", JSON.stringify(ids))).map((r) => [r.target_id, r.n]));
}

/** What the dreamer is told about replays: memories that helped, whether digest-written experience keeps misleading. */
export async function replayDreamText(app: App, memoryIds: string[]) {
  const since = new Date(Date.now() - 28 * 86400_000).toISOString();
  const helped = await helpedCounts(app, memoryIds);
  const noise = (await one<{ n: number }>(app.db, "select count(*) n from replay_effects where effect = 'digest-noise' and at > ?", since))!.n;
  const parts = [
    helped.size ? `夜间复盘里帮上过忙的记忆（去掉后答得更差；合并重复时优先保留它们）：${[...helped].map(([id, n]) => `${id}（${n} 次）`).join("、")}` : "",
    noise >= 2 ? `近 28 天的夜间复盘里，去掉存量整理（digest）写的经验记忆后有 ${noise} 次答得更好：这批经验噪声大，优先归并或撤回重复、空泛的。` : "",
  ].filter(Boolean);
  return parts.join("\n\n");
}

/** A comparison can quote any of the original, baseline or trial answers. */
export async function canReadReplay(app: App, viewer: RunAudience | undefined,
  r: Pick<ReplayRow, "task_run_id" | "base_run_id" | "baseline_run_id" | "arm_run_id">) {
  return !viewer || await seqEvery(replayLinks.map(k => r[k]), async id => !id || await canAccessRun(app, viewer.userId, id, "runs.view", viewer));
}

/** What the coach is told about a profile's replays (its runs that were replayed, the last 28 days). */
export async function replayCoachText(app: App, profile: string, viewer?: RunAudience) {
  const since = new Date(Date.now() - 28 * 86400_000).toISOString();
  const rows = await replayRows(app, viewer, { since, profile, limit: 20 });
  return rows.map((r) => {
    const v = toView(r);
    return `- ${v.id}（${v.taskType ?? "未标题型"}）「${truncate(v.question, 60)}」：${v.axisLabel} → ${v.verdictLabel}${v.reason ? `：${truncate(v.reason, 100)}` : ""}`;
  }).join("\n");
}
