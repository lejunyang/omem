import type { App } from "../core/app.ts";
import { all, one } from "../core/db.ts";
import { listIgnoreRules, deleteIgnoreRule } from "../core/notify-lessons.ts";
import { OWNER } from "../core/users.ts";
import { HttpError, json, truncate } from "../core/util.ts";
import { answerAsk } from "./asks.ts";
import { recentChanges, targetLink } from "./behavior-changes.ts";
import { isBuiltinRole } from "./builtin-roles.ts";
import { saveLesson } from "./code-lessons.ts";
import { applyProposal, PROPOSAL_DAYS, rejectProposal } from "./proposals.ts";
import { loadRole } from "./runner.ts";
import { findAgentSpec } from "./specs.ts";

/**
 * 进化: every way omem changes how it works from what it saw — in one list, whatever table the
 * change lives in. Each source is read where it is kept and brought to the same shape here; nothing
 * is copied into a table of its own. An entry's `id` (`<source>:<id there>`), its `runs` and the
 * `replays` of its detail are stable references, so a later evaluation set can pick samples by them.
 *
 * Sources: what the assistant changed about skills, profiles, rules, 关注 and their experience
 * (behavior-changes.ts, whoever started it: a conversation, a profile's review, a rule's handling);
 * what a review proposed and waits for the owner (profile_proposals); a repository's conventions
 * (repo_lessons); draft skills the nightly replay switched on (replay_effects); the rungs of answering
 * for the owner (audit_events of mentions/reply-ladder.ts); what not to be reminded of (notify-lessons.ts).
 */
export type EvolutionState = "applied" | "pending" | "undone" | "auto-undone" | "expired" | "rejected";
export type EvolutionEntry = {
  id: string;
  at: string;
  /** Who made or proposed it, by a name the owner knows. */
  by: { key: "review" | "chat" | "rule" | "background" | "replay" | "feedback" | "owner"; name: string };
  /** What was changed: its kind, its name, and where it is shown now. */
  object: { type: "skill" | "profile" | "rule" | "watch" | "playbook" | "skill-groups" | "repo-lesson" | "reply-level" | "notify-rule"; label: string; name: string; link: string | null };
  /** What will differ from now on, in a sentence or two. */
  effect: string;
  reason: string | null;
  state: EvolutionState;
  actions: ("undo" | "adopt" | "reject")[];
  /** Days left to take it back (applied) or before it expires (pending); null when neither applies. */
  daysLeft: number | null;
  /** The full before/after, when there is one. */
  compare: string | null;
  /** The runs it came from. */
  runs: string[];
  /** Replays that tried it: how many said better, how many worse. */
  tally: { wins: number; losses: number } | null;
};
export type ReplaySample = { id: string; at: string; axis: string; verdict: string | null; question: string; baseRunId: string; baselineRunId: string | null; armRunId: string | null; reason: string | null };
export type EvolutionFilter = { days?: number; profile?: string; skill?: string };

const BY = {
  review: "复盘", chat: "对话里的助手", rule: "规则触发的处理", background: "后台整理", replay: "夜间回放", feedback: "你的反馈", owner: "你自己",
} as const;
const by = (key: keyof typeof BY, name?: string) => ({ key, name: name ?? BY[key] });
const dayMs = 86400_000;
const left = (from: string, days: number) => Math.max(Math.ceil((Date.parse(from) + days * dayMs - Date.now()) / dayMs), 0);
const oneline = (s: string, n: number) => truncate(s.replace(/\s+/g, " ").trim(), n);

function tallyOf(app: App, targets: string[]) {
  if (!targets.length) return null;
  const r = one<{ wins: number; losses: number }>(app.db, `select coalesce(sum(effect = 'helped'), 0) wins, coalesce(sum(effect = 'hurt'), 0) losses from replay_effects
    where target_kind = 'skill' and status = 'applied' and target_id in (${targets.map(() => "?").join(",")})`, ...targets)!;
  return r.wins + r.losses ? r : null;
}

function changes(app: App, f: EvolutionFilter, since: string | undefined, askId?: string): EvolutionEntry[] {
  const scope = askId ? { askId } : f.profile ? { profile: f.profile } : f.skill ? { kind: "skill" as const, id: f.skill } : {};
  return recentChanges(app, { ...scope, since }, 300).map((c) => ({
    id: `change:${c.askId}`, at: c.at,
    by: c.runKind === "profile-review" ? by("review") : c.via === "rule" ? by("rule") : c.via === "chat" || c.runKind === "ask" ? by("chat") : by("background"),
    object: { type: c.target.kind === "agent" || c.target.kind === "role" ? "profile" : c.target.kind, label: c.target.label, name: c.target.name, link: targetLink(c.target.kind, c.target.id) },
    effect: c.effect || c.title, reason: c.reason ? `${c.reason}${c.source ? `（${c.source}）` : ""}` : c.source,
    // `auto-undone` waits for a check that takes a change back by itself; one the assistant later wrote back counts as taken back.
    state: c.state === "open" || c.state === "kept" ? "applied" : "undone",
    actions: c.state === "open" ? ["undo"] : [], daysLeft: c.state === "open" ? c.daysLeft : null,
    compare: `#/ui/${c.askId}`, runs: c.runs, tally: null,
  }));
}

type ProposalRow = { id: string; target: string; kind: "prompt" | "skill" | "settings"; title: string; body: string; reason: string; status: string; run_id: string | null; created_at: string; resolved_by: string | null; run_kind: string | null };
function proposals(app: App, f: EvolutionFilter, since: string | undefined, id?: string): EvolutionEntry[] {
  const where = ["1=1"], args: string[] = [];
  // A review's skill change that took effect by itself is listed as the change it made (changes()).
  if (id) { where.push("p.id = ?"); args.push(id); }
  else {
    where.push("coalesce(p.resolved_by, '') not in ('review', 'undo')");
    if (since) { where.push("(p.created_at >= ? or p.status = 'pending')"); args.push(since); }
    if (f.profile) { where.push("p.target = ?"); args.push(f.profile); }
    if (f.skill) { where.push("p.kind = 'skill' and json_extract(p.body, '$.name') = ?"); args.push(f.skill); }
  }
  return all<ProposalRow>(app.db, `select p.id, p.target, p.kind, p.title, p.body, coalesce(p.reason, '') reason, p.status, p.run_id, p.created_at, p.resolved_by,
    (select r.kind from runs r where r.id = p.run_id) run_kind from profile_proposals p where ${where.join(" and ")} order by p.created_at desc limit 300`, ...args).map((p) => {
    const skill = p.kind === "skill" ? String(json<{ name?: string }>(p.body, {}).name ?? "") : "";
    return {
      // Reviews are who proposes; one made in a conversation says so.
      id: `proposal:${p.id}`, at: p.created_at, by: p.run_kind === "ask" ? by("chat") : by("review"),
      object: p.kind === "skill" ? { type: "skill", label: "技能", name: skill, link: targetLink("skill", skill) }
        : { type: "profile", label: p.kind === "prompt" ? "提示词" : "工具和技能的设置", name: p.target, link: targetLink(isBuiltinRole(p.target) ? "role" : "agent", p.target) },
      effect: p.kind === "skill" ? `${oneline(p.title, 200)}（给 ${p.target} 用）` : oneline(p.title, 200), reason: p.reason || null,
      state: p.status === "pending" ? "pending" : p.status === "applied" ? "applied" : p.status === "expired" ? "expired" : "rejected",
      actions: p.status === "pending" ? ["adopt", "reject"] : [], daysLeft: p.status === "pending" ? left(p.created_at, PROPOSAL_DAYS) : null,
      compare: null, runs: p.run_id ? [p.run_id] : [], tally: p.kind === "skill" ? tallyOf(app, [`proposal:${p.id}`]) : null,
    } satisfies EvolutionEntry;
  });
}

type LessonRow = { id: string; space_id: string; space: string; text: string; state: "proposed" | "on" | "off"; evidence: string; created_by: string; created_at: string };
function lessons(app: App, f: EvolutionFilter, since: string | undefined, id?: string): EvolutionEntry[] {
  if (!id && (f.profile || f.skill)) return [];
  return all<LessonRow>(app.db, `select l.id, l.space_id, s.name space, l.text, l.state, l.evidence, l.created_by, l.created_at from repo_lessons l join spaces s on s.id = l.space_id
    where ${id ? "l.id = ?" : since ? "(l.created_at >= ? or l.state = 'proposed')" : "? is null"} order by l.created_at desc limit 300`, id ?? since ?? null).map((l) => ({
    id: `lesson:${l.id}`, at: l.created_at, by: l.created_by === "owner" ? by("owner") : l.created_by === "coach" ? by("review") : by("background", "编码与评审"),
    object: { type: "repo-lesson", label: "仓库约定", name: l.space, link: `#/spaces/${encodeURIComponent(l.space_id)}` },
    effect: l.text, reason: null, state: l.state === "proposed" ? "pending" : l.state === "on" ? "applied" : "rejected",
    actions: l.state === "proposed" ? ["adopt", "reject"] : [], daysLeft: null, compare: null,
    runs: [...new Set(json<{ run?: string }[]>(l.evidence, []).map((e) => e.run).filter((r): r is string => !!r))], tally: null,
  }));
}

function adoptions(app: App, f: EvolutionFilter, since: string | undefined, id?: string): EvolutionEntry[] {
  if (!id && f.profile) return [];
  const where = ["e.effect = 'adopt'", "e.target_kind = 'skill'", "e.target_id like 'skill:%'"], args: string[] = [];
  if (id) { where.push("e.id = ?"); args.push(id); }
  if (since) { where.push("e.at >= ?"); args.push(since); }
  if (f.skill) { where.push("e.target_id = ?"); args.push(`skill:${f.skill}`); }
  return all<{ id: string; target_id: string; at: string }>(app.db, `select e.id, e.target_id, e.at from replay_effects e where ${where.join(" and ")} order by e.at desc limit 300`, ...args).map((e) => {
    const name = e.target_id.slice(6);
    return {
      id: `replay:${e.id}`, at: e.at, by: by("replay"), object: { type: "skill", label: "技能", name, link: targetLink("skill", name) },
      effect: `草稿技能「${name}」在回放里让过去的回答变好，已经自动启用。`, reason: null, state: "applied", actions: [], daysLeft: null, compare: null, runs: [], tally: tallyOf(app, [e.target_id]),
    };
  });
}

const CHAT_KIND: Record<string, string> = { p2p: "私聊里找你的人", group: "群里找你的人" };
function replyLevels(app: App, f: EvolutionFilter, since: string | undefined, id?: string): EvolutionEntry[] {
  if (!id && (f.profile || f.skill)) return [];
  return all<{ id: number; at: string; action: string; target: string; detail: string }>(app.db, `select id, at, action, target, detail from audit_events
    where action in ('mention-reply.promote', 'mention-reply.demote') and ${id ? "id = ?" : since ? "at >= ?" : "? is null"} order by at desc limit 100`, id ?? since ?? null).map((a) => {
    const who = CHAT_KIND[a.target.slice(a.target.lastIndexOf(":") + 1)] ?? "找你的人", up = a.action.endsWith("promote");
    const run = json<{ runId?: string }>(a.detail, {}).runId;
    return {
      id: `reply-level:${a.id}`, at: a.at, by: up ? by("owner", "你点的同意") : by("feedback", "你的负面表情"),
      object: { type: "reply-level", label: "代你回复的档位", name: who, link: "#/settings" },
      effect: up ? `给${who}的回复，不用你拍板的直接发，发完告诉你。` : `给${who}的回复退回草稿：每次先给你看，你点了才发。`,
      reason: up ? "连续几次草稿你都原样发了，问过你之后改的" : "你给一条自动回复的提醒回了负面表情", state: "applied", actions: [], daysLeft: null, compare: null, runs: run ? [run] : [], tally: null,
    };
  });
}

function notifyRules(app: App, f: EvolutionFilter, since: string | undefined, id?: string): EvolutionEntry[] {
  if (!id && (f.profile || f.skill)) return [];
  return listIgnoreRules(app).filter((r) => (id ? r.id === id : !since || r.createdAt >= since)).map((r) => ({
    id: `notify-rule:${r.id}`, at: r.createdAt, by: by("feedback", "你点的“忽略”"), object: { type: "notify-rule", label: "免提醒规则", name: oneline(r.rule, 30), link: null },
    effect: `这类通知不再推到飞书：${r.rule}`, reason: r.example ? `从这条通知学的：${oneline(r.example, 80)}` : null, state: "applied", actions: ["undo"], daysLeft: null, compare: null, runs: [], tally: null,
  }));
}

const SOURCES = { change: changes, proposal: proposals, lesson: lessons, replay: adoptions, "reply-level": replyLevels, "notify-rule": notifyRules };

/** The list, newest first, and how many of it took effect, were taken back and wait for the owner. `days`: 0 for everything kept. */
export function listEvolution(app: App, filter: EvolutionFilter = {}) {
  const days = filter.days ?? 30;
  const since = days > 0 ? new Date(Date.now() - days * dayMs).toISOString() : undefined;
  const entries = Object.values(SOURCES).flatMap((read) => read(app, filter, since)).sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
  const count = (...s: EvolutionState[]) => entries.filter((e) => s.includes(e.state)).length;
  return { days, entries, summary: { applied: count("applied"), undone: count("undone", "auto-undone"), pending: count("pending") } };
}

function entryOf(app: App, id: string) {
  const at = id.indexOf(":"), source = id.slice(0, at) as keyof typeof SOURCES, raw = id.slice(at + 1);
  const e = at > 0 && source in SOURCES && raw ? SOURCES[source](app, {}, undefined, raw)[0] : undefined;
  if (!e) throw new HttpError(404, "没有这条记录");
  return { entry: e, source, raw };
}

/** One entry opened: what it proposed in full (for what has no comparison page), and the replays that tried it — the past run, the two answers, the verdict. */
export function evolutionDetail(app: App, id: string) {
  const { entry, source, raw } = entryOf(app, id);
  const p = source === "proposal" ? one<{ kind: string; body: string; target: string }>(app.db, "select kind, body, target from profile_proposals where id = ?", raw) : undefined;
  const refs = source === "change" ? json<{ id: string }[]>(one<{ refs: string | null }>(app.db, "select json_extract(context,'$.proposals') refs from asks where id = ?", raw)?.refs ?? null, []).map((r) => `proposal:${r.id}`) : [];
  const targets = source === "proposal" ? [`proposal:${raw}`] : source === "replay" ? [one<{ target_id: string }>(app.db, "select target_id from replay_effects where id = ?", raw)!.target_id] : refs;
  const replays: ReplaySample[] = !targets.length ? [] : all<{ id: string; at: string; axis: string; verdict: string | null; variant: string; judge: string | null; base_run_id: string; baseline_run_id: string | null; arm_run_id: string | null }>(app.db,
    `select distinct r.id, r.at, r.axis, r.verdict, r.variant, r.judge, r.base_run_id, r.baseline_run_id, r.arm_run_id from replay_effects e join replays r on r.id = e.replay_id
     where e.target_kind = 'skill' and e.effect in ('helped', 'hurt') and e.target_id in (${targets.map(() => "?").join(",")}) order by r.at desc limit 50`, ...targets)
    .map((r) => ({ id: r.id, at: r.at, axis: r.axis, verdict: r.verdict, question: json<{ question?: string }>(r.variant, {}).question ?? "", baseRunId: r.base_run_id, baselineRunId: r.baseline_run_id, armRunId: r.arm_run_id, reason: json<{ reason?: string }>(r.judge, {}).reason ?? null }));
  const runs = entry.runs.length ? all<{ id: string; title: string; kind: string }>(app.db, `select id, title, kind from runs where id in (${entry.runs.map(() => "?").join(",")})`, ...entry.runs) : [];
  // A proposed prompt is read against the one in use now.
  const current = p?.kind === "prompt" ? (isBuiltinRole(p.target) ? loadRole(p.target, app).body : findAgentSpec(app, p.target)?.prompt ?? null) : null;
  return { entry, proposal: p ? { kind: p.kind, target: p.target, content: json<Record<string, unknown>>(p.body, {}), current } : null, runs, replays };
}

/** The owner's word on one entry: take it back, adopt it, or decline it — each through what its source already does with that word. */
export async function actOnEvolution(app: App, id: string, action: "undo" | "adopt" | "reject") {
  const { entry, source, raw } = entryOf(app, id);
  if (!entry.actions.includes(action)) throw new HttpError(409, "这条现在不能这样处理");
  if (source === "change") {
    const undo = json<{ label: string }[]>(one<{ options: string }>(app.db, "select options from asks where id = ?", raw)!.options, []).findIndex((o) => o.label === "撤回");
    await answerAsk(app, raw, { choice: undo, by: OWNER });
  } else if (source === "proposal") action === "adopt" ? applyProposal(app, raw) : rejectProposal(app, raw);
  else if (source === "lesson") {
    const l = one<{ space_id: string; text: string; pattern: string | null; paths: string | null }>(app.db, "select space_id, text, pattern, paths from repo_lessons where id = ?", raw)!;
    saveLesson(app, l.space_id, { id: raw, text: l.text, pattern: l.pattern, paths: l.paths, state: action === "adopt" ? "on" : "off" });
  } else if (source === "notify-rule") deleteIgnoreRule(app, raw);
  return { ok: true };
}
