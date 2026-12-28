import { seqFilter, seqFlatMap, seqMap } from "../../core/seq.ts";
import { missTasks, type MissContext } from "../../context/wiki/miss-leads.ts";
import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { listIgnoreRules, deleteIgnoreRule } from "../../kernel/asks/notify-lessons.ts";
import { userName } from "../../core/users.ts";
import { hostAccount, requireHostAccount } from "../../kernel/identity/space-jobs.ts";
import { canReadReplay } from "./replay/views.ts";
import { findThread } from "../../kernel/agent/session/threads.ts";
import { profileProposalKind, reviseProfileDraft } from "../../context/profiles/proposals/provider.ts";
import { can, canReadRun, requirePerm, runAudience } from "../../kernel/identity/permissions.ts";
import { runSubjects, runUser } from "../../kernel/identity/run-subjects.ts";
import { visibleRuns, type RunAudience } from "../../kernel/identity/run-scope.ts";
import { HttpError, json, localStamp, truncate } from "../../core/util.ts";
import { answerAsk } from "../../kernel/asks/asks.ts";
import { beforeBehavior, behaviorChangeView, noteBehavior, ORIGINS, originOf, recentChanges, targetLink, textComparison } from "./behavior-changes.ts";
import { isBuiltinRole } from "../../kernel/agent/prompt/builtin-roles.ts";
import { saveLesson } from "../coding/code-lessons.ts";
import { followLinks, followTopic } from "./evolution-follow.ts";
import { applyProposal, applyProposalContent, rejectProposal } from "../../context/profiles/proposals/apply.ts";
import { PROPOSAL_DAYS } from "./proposals/expiry.ts";
import { canReadProfileDetails, shareWhere, type ProposalKind, type SkillShare } from "../../context/profiles/proposals/store.ts";
import { canReviewShare } from "../../context/skills/share/review.ts";
import { loadRole } from "../../kernel/agent/run/runner.ts";
import { KIND_LABEL } from "../../kernel/agent/run/run-scope.ts";
import { findAgentSpec, findSkill } from "../../kernel/agent/prompt/specs.ts";
import type { ToolContext } from "../../kernel/tools/context.ts";

/**
 * 进化: every way omem changes how it works from what it saw — in one list, whatever table the
 * change lives in. Each source is read where it is kept and brought to the same shape here; nothing
 * is copied into a table of its own. An entry's `id` (`<source>:<id there>`), its `runs` and the
 * `replays` of its detail are stable references, so a later evaluation set can pick samples by them.
 *
 * Sources: what the assistant changed about skills, profiles, rules, 关注 and their experience
 * (behavior-changes.ts, whoever started it: a conversation, a profile's review, a nightly tidy-up,
 * a rule's handling); what was proposed and waits for the owner (profile_proposals); a repository's
 * conventions (repo_lessons); skills the nightly replay switched on (replay_effects, from when drafts
 * were tried out); the rungs of answering for the owner (audit_events of mentions/reply-ladder.ts);
 * the pace of new wiki pages by where they come from (audit_events of wiki/distill/page-sources.ts);
 * what not to be reminded of (notify-lessons.ts).
 *
 * `by` says who made or proposed an entry in the kinds the owner tells apart (BY): the list's
 * 来源 filter goes by its key.
 *
 * 接着改 (evolution-follow.ts): the owner keeps changing an entry in a conversation; what is changed
 * there is a new entry that names the one it continues (`follows`, and `followedBy` on that one).
 */
export type EvolutionState = "applied" | "pending" | "undone" | "auto-undone" | "expired" | "rejected" | /** A proposal that gave way to a newer version of itself. */ "superseded";
export type EvolutionEntry = {
  id: string;
  at: string;
  /** Who made or proposed it, by a name the owner knows. */
  by: { key: keyof typeof BY; name: string };
  /** What was changed: its kind, its name, and where it is shown now. */
  object: { type: "skill" | "profile" | "rule" | "watch" | "playbook" | "skill-groups" | "repo-lesson" | "reply-level" | "notify-rule" | "search-miss" | "page-source"; label: string; name: string; link: string | null };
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
  /** Retrieval investigations, with the conclusion beside its queries and evidence. */
  /** Not one a conversation keeps changing (接着改): a person's skill offered to the team is adopted, with changes or not, or declined. */
  fixed?: true;
  learning?: { leadId: string; runId: string; spaceId: string; outcome: string | null; note: string; nomination: string | null;
    queries: MissContext["queries"]; tasks: MissContext["tasks"]; askTarget: string | null };
};
/** Another entry, as the one that points to it names it. */
export type EvolutionRef = { id: string; at: string; by: string; what: string; state: EvolutionState };
/** An entry as it is listed: with whether a conversation can keep changing it (接着改), and the entries it continues or that continue it. */
export type EvolutionRow = EvolutionEntry & { revise: boolean; follows: EvolutionRef | null; followedBy: EvolutionRef[] };
export type ReplaySample = { id: string; at: string; axis: string; verdict: string | null; question: string; baseRunId: string; baselineRunId: string | null; armRunId: string | null; reason: string | null };
export type EvolutionFilter = { days?: number; profile?: string; skill?: string };

const BY = { ...ORIGINS, coding: "编码与评审", replay: "夜间回放", feedback: "你的反馈", owner: "你自己" } as const;
const by = (key: keyof typeof BY, name?: string) => ({ key, name: name ?? BY[key] });
const dayMs = 86400_000;
const left = (from: string, days: number) => Math.max(Math.ceil((Date.parse(from) + days * dayMs - Date.now()) / dayMs), 0);
const oneline = (s: string, n: number) => truncate(s.replace(/\s+/g, " ").trim(), n);

async function tallyOf(app: App, targets: string[]) {
  if (!targets.length) return null;
  const r = (await one<{ wins: number; losses: number }>(app.db, `select coalesce(sum(effect = 'helped'), 0) wins, coalesce(sum(effect = 'hurt'), 0) losses from replay_effects
    where target_kind = 'skill' and status = 'applied' and target_id in (${targets.map(() => "?").join(",")})`, ...targets))!;
  return r.wins + r.losses ? r : null;
}

async function changes(app: App, f: EvolutionFilter, since: string | undefined, askId?: string): Promise<EvolutionEntry[]> {
  const scope = askId ? { askId } : f.profile ? { profile: f.profile } : f.skill ? { kind: "skill" as const, id: f.skill } : {};
  return (await recentChanges(app, { ...scope, since }, 300)).map((c) => ({
    id: `change:${c.askId}`, at: c.at,
    by: c.by,
    object: { type: c.target.kind === "agent" || c.target.kind === "role" ? "profile" : c.target.kind, label: c.target.label, name: c.target.name, link: targetLink(c.target.kind, c.target.id) },
    effect: c.effect || c.title, reason: c.reason ? `${c.reason}${c.source ? `（${c.source}）` : ""}` : c.source,
    // `auto-undone` waits for a check that takes a change back by itself; one the assistant later wrote back counts as taken back.
    state: c.state === "open" || c.state === "kept" ? "applied" : "undone",
    actions: c.state === "open" ? ["undo"] : [], daysLeft: c.state === "open" ? c.daysLeft : null,
    compare: `#/ui/${c.askId}`, runs: c.runs, tally: null,
  }));
}

type ProposalRow = { id: string; target: string; kind: ProposalKind; title: string; body: string; reason: string; status: string; run_id: string | null; created_at: string; resolved_by: string | null; run_kind: string | null; via: string | null };
async function proposals(app: App, f: EvolutionFilter, since: string | undefined, id?: string): Promise<EvolutionEntry[]> {
  const { userId } = await hostAccount(app);
  const where = ["1=1"], args: string[] = [];
  // A review's skill change that took effect by itself is listed as the change it made (changes()).
  if (id) { where.push("p.id = ?"); args.push(id); }
  else {
    where.push("coalesce(p.resolved_by, '') not in ('review', 'undo')");
    if (since) { where.push("(p.created_at >= ? or p.status = 'pending')"); args.push(since); }
    if (f.profile) { where.push("p.target = ?"); args.push(f.profile); }
    if (f.skill) { where.push("p.kind = 'skill' and json_extract(p.body, '$.name') = ?"); args.push(f.skill); }
  }
  return seqMap(await all<ProposalRow>(app.db, `select p.id, p.target, p.kind, p.title, p.body, coalesce(p.reason, '') reason, p.status, p.run_id, p.created_at, p.resolved_by,
    (select r.kind from runs r where r.id = p.run_id) run_kind, (select json_extract(r.trigger,'$.via') from runs r where r.id = p.run_id) via from profile_proposals p where ${where.join(" and ")} order by p.created_at desc limit 300`, ...args), async (p) => {
    const skill = p.kind === "skill" ? String(json<{ name?: string }>(p.body, {}).name ?? "") : "";
    // A member's change to a team skill (tools.ts save_skill): said as theirs.
    const from = p.kind === "skill" ? json<{ from?: string }>(p.body, {}).from : undefined;
    // A person's own skill offered to the team (skill-share.ts): theirs to name, the team's once adopted.
    const share = p.kind === "share" ? json<Partial<SkillShare>>(p.body, {}) : null;
    if (share) return {
      id: `proposal:${p.id}`, at: p.created_at, by: by("owner", await userName(app, share.from ?? "")),
      object: { type: "skill", label: "提给团队的技能", name: share.name ?? "", link: p.status === "applied" ? targetLink("skill", share.name ?? "") : null },
      effect: `${await userName(app, share.from ?? "")} 自己的技能，提给${await shareWhere(app, share.to ?? "*")}：${oneline(share.description ?? "", 200)}`, reason: p.reason || null,
      state: p.status === "pending" ? "pending" : p.status === "applied" ? "applied" : p.status === "expired" ? "expired" : "rejected",
      actions: p.status === "pending" && share.to && await canReviewShare(app, p.id, share.to, userId) ? ["adopt", "reject"] : [],
      daysLeft: p.status === "pending" ? left(p.created_at, PROPOSAL_DAYS) : null,
      compare: null, runs: [], tally: null, fixed: true,
    } satisfies EvolutionEntry;
    return {
      // Reviews are who mostly proposes (also the ones whose run is gone); another run's proposal says whose it is.
      id: `proposal:${p.id}`, at: p.created_at, by: from ? by("owner", await userName(app, from)) : p.run_kind ? originOf(p.run_kind, p.via) : by("review"),
      object: p.kind === "skill" ? { type: "skill", label: "技能", name: skill, link: targetLink("skill", skill) }
        : { type: "profile", label: p.kind === "prompt" ? "提示词" : "工具和技能的设置", name: p.target, link: targetLink(isBuiltinRole(p.target) ? "role" : "agent", p.target) },
      effect: p.kind === "skill" ? (from ? `${await userName(app, from)} 提的改动：${oneline(p.title, 200)}` : `${oneline(p.title, 200)}（给 ${p.target} 用）`) : oneline(p.title, 200), reason: p.reason || null,
      // Closed because a newer version of it took its place: another proposal's text, or the one the owner asked for in conversation.
      state: p.status === "pending" ? "pending" : p.resolved_by === "revised" || p.resolved_by === "superseded" ? "superseded" : p.status === "applied" ? "applied" : p.status === "expired" ? "expired" : "rejected",
      actions: p.status === "pending" ? ["adopt", "reject"] : [], daysLeft: p.status === "pending" ? left(p.created_at, PROPOSAL_DAYS) : null,
      compare: null, runs: p.run_id ? [p.run_id] : [], tally: p.kind === "skill" ? await tallyOf(app, [`proposal:${p.id}`]) : null,
    } satisfies EvolutionEntry;
  });
}

type LessonRow = { id: string; space_id: string; space: string; text: string; state: "proposed" | "on" | "off"; evidence: string; created_by: string; created_at: string };
async function lessons(app: App, f: EvolutionFilter, since: string | undefined, id?: string): Promise<EvolutionEntry[]> {
  if (!id && (f.profile || f.skill)) return [];
  return (await all<LessonRow>(app.db, `select l.id, l.space_id, s.name space, l.text, l.state, l.evidence, l.created_by, l.created_at from repo_lessons l join spaces s on s.id = l.space_id
    where ${id ? "l.id = ?" : since ? "(l.created_at >= ? or l.state = 'proposed')" : "? is null"} order by l.created_at desc limit 300`, id ?? since ?? null)).map((l) => ({
    id: `lesson:${l.id}`, at: l.created_at, by: l.created_by === "owner" ? by("owner") : l.created_by === "coach" ? by("review") : by("coding"),
    object: { type: "repo-lesson", label: "仓库约定", name: l.space, link: `#/spaces/${encodeURIComponent(l.space_id)}` },
    effect: l.text, reason: null, state: l.state === "proposed" ? "pending" : l.state === "on" ? "applied" : "rejected",
    actions: l.state === "proposed" ? ["adopt", "reject"] : [], daysLeft: null, compare: null,
    runs: [...new Set(json<{ run?: string }[]>(l.evidence, []).map((e) => e.run).filter((r): r is string => !!r))], tally: null,
  }));
}

async function adoptions(app: App, f: EvolutionFilter, since: string | undefined, id?: string): Promise<EvolutionEntry[]> {
  if (!id && f.profile) return [];
  const where = ["e.effect = 'adopt'", "e.target_kind = 'skill'", "e.target_id like 'skill:%'"], args: string[] = [];
  if (id) { where.push("e.id = ?"); args.push(id); }
  if (since) { where.push("e.at >= ?"); args.push(since); }
  if (f.skill) { where.push("e.target_id = ?"); args.push(`skill:${f.skill}`); }
  return seqMap(await all<{ id: string; target_id: string; at: string }>(app.db, `select e.id, e.target_id, e.at from replay_effects e where ${where.join(" and ")} order by e.at desc limit 300`, ...args), async (e) => {
    const name = e.target_id.slice(6);
    return {
      id: `replay:${e.id}`, at: e.at, by: by("replay"), object: { type: "skill", label: "技能", name, link: targetLink("skill", name) },
      effect: `草稿技能「${name}」在回放里让过去的回答变好，已经自动启用。`, reason: null, state: "applied", actions: [], daysLeft: null, compare: null, runs: [], tally: await tallyOf(app, [e.target_id]),
    };
  });
}

const CHAT_KIND: Record<string, string> = { p2p: "私聊里找你的人", group: "群里找你的人" };
async function replyLevels(app: App, f: EvolutionFilter, since: string | undefined, id?: string): Promise<EvolutionEntry[]> {
  if (!id && (f.profile || f.skill)) return [];
  return (await all<{ id: number; at: string; action: string; target: string; detail: string }>(app.db, `select id, at, action, target, detail from audit_events
    where action in ('mention-reply.promote', 'mention-reply.demote') and ${id ? "id = ?" : since ? "at >= ?" : "? is null"} order by at desc limit 100`, id ?? since ?? null)).map((a) => {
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

/** 收紧和放开新页面的名额（context/wiki/distill/page-sources.ts）。改回去在数据页那张表上，这里只记发生过什么。 */
async function pageSourceChanges(app: App, f: EvolutionFilter, since: string | undefined, id?: string): Promise<EvolutionEntry[]> {
  if (!id && (f.profile || f.skill)) return [];
  return (await all<{ id: number; at: string; actor: string; action: string; target: string; detail: string }>(app.db, `select id, at, actor, action, target, detail from audit_events
    where action in ('wiki.source.tighten', 'wiki.source.loosen') and (? is null or id = ?) and at >= ? order by at desc limit 100`, id ?? null, id ?? null, since ?? "")).map((a) => {
    const kind = a.target.slice(0, a.target.lastIndexOf("/")), tighten = a.action.endsWith("tighten");
    return {
      id: `page-source:${a.id}`, at: a.at, by: a.actor === "omem" ? by("background", "每天看写成的页面有没有人用") : by("owner"),
      object: { type: "page-source", label: "新页面的名额", name: `${KIND_LABEL[kind] ?? kind} · 推测会用到`, link: "#/insights?tab=omem&section=distill" },
      effect: tighten ? "这类来源提名的新页面排到后面，一天最多占一半的写作批数；夜里补写重点文档也减半，只挑分数更高的。" : "这类来源的新页面照原来的名额写。",
      reason: json<{ why: string }>(a.detail, { why: "" }).why, state: "applied", actions: [], daysLeft: null, compare: null, runs: [], tally: null,
    };
  });
}

async function notifyRules(app: App, f: EvolutionFilter, since: string | undefined, id?: string): Promise<EvolutionEntry[]> {
  if (!id && (f.profile || f.skill)) return [];
  return (await listIgnoreRules(app, (await hostAccount(app)).userId)).filter((r) => (id ? r.id === id : !since || r.createdAt >= since)).map((r) => ({
    id: `notify-rule:${r.id}`, at: r.createdAt, by: by("feedback", "你点的“忽略”"), object: { type: "notify-rule", label: "免提醒规则", name: oneline(r.rule, 30), link: null },
    effect: `这类通知不再推到飞书：${r.rule}`, reason: r.example ? `从这条通知学的：${oneline(r.example, 80)}` : null, state: "applied", actions: ["undo"], daysLeft: null, compare: null, runs: [], tally: null,
  }));
}

/** Search misses are learning records; they have no behavior-change undo or revise action. */
async function searchMissLearning(app: App, f: EvolutionFilter, since: string | undefined, id?: string): Promise<EvolutionEntry[]> {
  if (!id && (f.skill || (f.profile && f.profile !== "miss-scout"))) return [];
  const where = id ? "id=?" : since ? "settled_at>=?" : "1=1";
  const args = id ? [id] : since ? [since] : [];
  const leads = await all<{ id: string; ref_id: string; space_id: string; object: string; outcome: string | null; note: string; nomination: string | null;
    run_id: string | null; created_at: string; settled_at: string | null; miss: string }>(app.db,
    `select id,ref_id,space_id,object,outcome,note,nomination,run_id,created_at,settled_at,miss from distill_leads
      where kind='miss' and (outcome='nothing' or (outcome='nominated' and nomination is not null)
        or (outcome='covered' and json_extract(miss,'$.asksAdded')>0))
        and ${where} order by settled_at desc,id limit 200`, ...args);
  const tasks = await missTasks(app, leads.map(l => l.ref_id));
  return leads.map(l => {
    const context = json<MissContext & { askTarget?: string }>(l.miss, {} as MissContext);
    return {
      id: `search-miss:${l.id}`, at: l.settled_at ?? l.created_at, by: by("background", "没搜到问题的核查"),
      object: { type: "search-miss", label: "检索核查", name: l.object, link: `#/runs/${l.run_id ?? l.ref_id}` },
      effect: l.outcome === "nothing" ? "确认库里缺资料" : l.outcome === "covered" ? `已有知识覆盖${context.askTarget ? `，问法补到 ${context.askTarget}` : ""}` : "已提名",
      reason: l.note || null, state: "applied", actions: [], daysLeft: null, compare: null,
      runs: [l.ref_id, ...(l.run_id ? [l.run_id] : [])], tally: null,
      learning: { leadId: l.id, runId: l.ref_id, spaceId: l.space_id, outcome: l.outcome, note: l.note, nomination: l.nomination,
        queries: context.queries, tasks: tasks.get(l.ref_id)!, askTarget: context.askTarget ?? null },
    };
  });
}

const SOURCES = { change: changes, proposal: proposals, lesson: lessons, replay: adoptions, "reply-level": replyLevels, "notify-rule": notifyRules, "search-miss": searchMissLearning, "page-source": pageSourceChanges };

/** What the assistant has tools to change (save_skill, save_agent, save_rule, the 关注's own, revise_proposal): the rest is the owner's own setting or kept elsewhere. */
const REVISABLE = new Set<EvolutionEntry["object"]["type"]>(["skill", "profile", "rule", "watch", "playbook", "skill-groups"]);
const refOf = (e: EvolutionEntry): EvolutionRef => ({ id: e.id, at: e.at, by: e.by.name, what: `${e.object.label}「${e.object.name}」`, state: e.state });
/** The history is kept by the host. Never expose a hidden run via the
 * title of a change, a replay, or a link to an earlier revision. */
async function linkedRuns(app: App, ids: string[], viewer?: RunAudience) {
  if (!ids.length) return [];
  const visible = visibleRuns(viewer);
  return all<{ id: string; title: string; kind: string }>(app.db,
    `select id, title, kind from runs where id in (${ids.map(() => "?").join(",")}) and ${visible.sql}`, ...ids, ...visible.params);
}
async function readableEntries(app: App, entries: EvolutionEntry[], viewer?: RunAudience) {
  if (!viewer) return entries;
  const ids = [...new Set(entries.flatMap(e => e.runs))];
  const visible = new Set((await linkedRuns(app, ids, viewer)).map(r => r.id));
  return entries.filter(e => (!e.learning || viewer.spaces.includes(e.learning.spaceId)) && e.runs.every(id => visible.has(id)));
}

/** Each entry with 接着改 and its links. Entries outside the list (older than its days) are read one by one. */
async function rows(app: App, raw: EvolutionEntry[]): Promise<EvolutionRow[]> {
  const viewer = await runAudience(app, (await hostAccount(app)).userId);
  const entries = await readableEntries(app, raw, viewer);
  const links = await followLinks(app);
  const known = new Map(entries.map((e) => [e.id, e]));
  const ref = async (id: string) => {
    const cached = known.get(id);
    if (cached) return refOf(cached);
    const e = await read(app, id);
    if (!e || !(await readableEntries(app, [e], viewer)).length) return null;
    known.set(id, e);
    return refOf(e);
  };
  return seqMap(entries, async (e) => ({
    ...e, revise: (e.state === "applied" || e.state === "pending") && REVISABLE.has(e.object.type) && !e.fixed,
    follows: (await seqMap(links.filter((l) => l.id === e.id), (l) => ref(l.follows)))[0] ?? null,
    followedBy: await seqFlatMap(links.filter((l) => l.follows === e.id), async (l) => await ref(l.id) ?? []),
  }));
}

/** The list, newest first, and how many of it took effect, were taken back and wait for the owner. `days`: 0 for everything kept. */
export async function listEvolution(app: App, filter: EvolutionFilter = {}) {
  const days = filter.days ?? 30;
  const since = days > 0 ? new Date(Date.now() - days * dayMs).toISOString() : undefined;
  const entries = await rows(app, (await seqFlatMap(Object.values(SOURCES), (read) => read(app, filter, since))).sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id)));
  const count = (...s: EvolutionState[]) => entries.filter((e) => s.includes(e.state)).length;
  return { days, entries, summary: { applied: count("applied"), undone: count("undone", "auto-undone"), pending: count("pending") } };
}

async function read(app: App, id: string): Promise<EvolutionEntry | undefined> {
  const at = id.indexOf(":"), source = id.slice(0, at) as keyof typeof SOURCES, raw = id.slice(at + 1);
  return at > 0 && Object.hasOwn(SOURCES, source) && raw ? (await SOURCES[source](app, {}, undefined, raw))[0] : undefined;
}
async function entryOf(app: App, id: string) {
  const at = id.indexOf(":"), source = id.slice(0, at) as keyof typeof SOURCES, raw = id.slice(at + 1);
  const e = await read(app, id);
  const entry = e && (await rows(app, [e]))[0];
  if (!entry) throw new HttpError(404, "没有这条记录");
  return { entry, source, raw };
}

/** One entry opened: what it proposed in full (for what has no comparison page), and the replays that tried it — the past run, the two answers, the verdict. */
export async function evolutionDetail(app: App, id: string) {
  const { entry, source, raw } = await entryOf(app, id);
  const p = source === "proposal" ? await one<{ kind: string; body: string; target: string }>(app.db, "select kind, body, target from profile_proposals where id = ?", raw) : undefined;
  const refs = source === "change" ? json<{ id: string }[]>((await one<{ refs: string | null }>(app.db, "select json_extract(context,'$.proposals') refs from asks where id = ?", raw))?.refs ?? null, []).map((r) => `proposal:${r.id}`) : [];
  const targets = source === "proposal" ? [`proposal:${raw}`] : source === "replay" ? [(await one<{ target_id: string }>(app.db, "select target_id from replay_effects where id = ?", raw))!.target_id] : refs;
  const viewer = await runAudience(app, (await hostAccount(app)).userId);
  const replays: ReplaySample[] = !targets.length ? [] : (await seqFilter(await all<{ id: string; at: string; axis: string; verdict: string | null; variant: string; judge: string | null; task_run_id: string | null; base_run_id: string; baseline_run_id: string | null; arm_run_id: string | null }>(app.db,
    `select distinct r.id, r.at, r.axis, r.verdict, r.variant, r.judge, r.task_run_id, r.base_run_id, r.baseline_run_id, r.arm_run_id from replay_effects e join replays r on r.id = e.replay_id
     where e.target_kind = 'skill' and e.effect in ('helped', 'hurt') and e.target_id in (${targets.map(() => "?").join(",")}) order by r.at desc limit 50`, ...targets), r => canReadReplay(app, viewer, r)))
    .map((r) => ({ id: r.id, at: r.at, axis: r.axis, verdict: r.verdict, question: json<{ question?: string }>(r.variant, {}).question ?? "", baseRunId: r.base_run_id, baselineRunId: r.baseline_run_id, armRunId: r.arm_run_id, reason: json<{ reason?: string }>(r.judge, {}).reason ?? null }));
  const runs = await linkedRuns(app, entry.runs, viewer);
  // A proposed prompt is read against the one in use now.
  const current = p?.kind === "prompt" ? (isBuiltinRole(p.target) ? loadRole(p.target, app).body : findAgentSpec(app, p.target)?.prompt ?? null) : null;
  const content = p ? json<Record<string, unknown>>(p.body, {}) : {};
  // What a proposed text would replace, paragraph by paragraph, as the comparison of a change shows it (settings are a short list: no comparison).
  const compare = p?.kind === "prompt" ? [textComparison("提示词", current, String(content.prompt ?? ""))]
    : p?.kind === "skill" || p?.kind === "share" ? [textComparison("技能正文", findSkill(app, String(content.name ?? ""))?.body ?? null, String(content.body ?? ""))] : null;
  return { entry, proposal: p ? { kind: p.kind, target: p.target, content, current } : null, runs, replays, compare };
}

/** The owner's word on one entry: take it back, adopt it, or decline it — each through what its source already does with that word. */
export async function actOnEvolution(app: App, id: string, action: "undo" | "adopt" | "reject", by: string) {
  // A shared skill has its own signed-off text and recipients. Never open
  // the host's history to look up a member's action. The final write also
  // checks the original card, the version and today's permissions.
  if (id.startsWith("proposal:") && action !== "undo") {
    const proposal = id.slice("proposal:".length);
    const share = await one<{ body: string }>(app.db, "select body from profile_proposals where id=? and kind='share' and status='pending'", proposal);
    if (share) {
      const { to } = json<Partial<SkillShare>>(share.body, {});
      if (!to || !await canReviewShare(app, proposal, to, by)) throw new HttpError(403, "你不能决定这份技能提议");
      return action === "adopt" ? await applyProposal(app, proposal, by) : await rejectProposal(app, proposal, by);
    }
  }
  await requireHostAccount(app, by);
  const { entry, source, raw } = await entryOf(app, id);
  if (!entry.actions.includes(action)) throw new HttpError(409, "这条现在不能这样处理");
  if (source === "change") {
    const undo = json<{ label: string }[]>((await one<{ options: string }>(app.db, "select options from asks where id = ?", raw))!.options, []).findIndex((o) => o.label === "撤回");
    await answerAsk(app, raw, { choice: undo, by });
  } else if (source === "proposal") action === "adopt" ? await applyProposal(app, raw, by) : await rejectProposal(app, raw, by);
  else if (source === "lesson") {
    const l = (await one<{ space_id: string; text: string; pattern: string | null; paths: string | null }>(app.db, "select space_id, text, pattern, paths from repo_lessons where id = ?", raw))!;
    await saveLesson(app, l.space_id, { id: raw, text: l.text, pattern: l.pattern, paths: l.paths, state: action === "adopt" ? "on" : "off" });
  } else if (source === "notify-rule") await deleteIgnoreRule(app, (await hostAccount(app)).userId, raw);
  return { ok: true };
}

// ---- 接着改: the owner keeps changing one entry in a conversation (evolution-follow.ts) ----------------

const STATE_WORDS: Record<EvolutionState, string> = { applied: "已经生效", pending: "还在等本人定，没有生效", undone: "已撤回", "auto-undone": "已自动撤回", expired: "已过期", rejected: "本人没采用", superseded: "已有新版本" };
const day = (app: App, at: string) => localStamp(at, app.config.timezone).slice(0, 10);

/**
 * What rides with the owner's message when they open a conversation from an entry (POST /api/ask
 * `evolution`): which thing it is about, what the entry did and why, and where the rest is read.
 * Material for the assistant, a few lines; the texts themselves are read with tools.
 */
export async function reviseNote(app: App, id: string) {
  const { entry, source, raw } = await entryOf(app, id);
  if (!entry.revise) throw new HttpError(409, "这条现在不能接着改");
  const pending = entry.state === "pending";
  const now = entry.object.type === "skill" ? `现在在用的全文用 read_skill("${entry.object.name}") 读。` : "";
  // A profile's prompt or settings still waiting: only the host can put the revised version into use, also for a built-in role.
  const kind = source === "proposal" ? (await one<{ kind: ProposalKind }>(app.db, "select kind from profile_proposals where id = ?", raw))?.kind : undefined;
  const how = !pending ? "按本人说的改完照常保存：新的改动会记成接着这一条改的，本人可以单独撤回它。"
    : kind && kind !== "skill" ? `本人说了怎么改之后，用 revise_proposal("${raw}", …) 把改好的版本直接用上；原提议会标成“已有新版本”，不用本人再点采纳。`
    : "本人说了怎么改之后，用 save_skill 保存改好的全文并挂到它该给的档案上；原提议会标成“已有新版本”，不用本人再点采纳。";
  return [
    `本人在进化页对一条记录点了“接着改”，这句话说的是它：${entry.object.label}「${entry.object.name}」，${day(app, entry.at)} ${entry.by.name}${pending ? "提的" : "改的"}，${STATE_WORDS[entry.state]}。`,
    `当时写的变化：${oneline(entry.effect, 300)}`,
    ...(entry.reason ? [`为什么：${oneline(entry.reason, 200)}`] : []),
    `这条记录的全部内容（${pending ? "提议的全文、和现在在用的差在哪" : "改动前后各段"}）用 read_change("${id}") 读。${now}`,
    how,
  ].join("\n");
}
/** What the message that opens such a conversation keeps (`meta.evolution`, beside the entry's id): the note for the assistant, and a few words for the person reading the conversation later. */
export async function reviseTopic(app: App, id: string, userId: string, version?: string) {
  await requirePerm(app, userId, "profiles.proposals.edit");
  await requirePerm(app, userId, "agents.manage");
  if (version || !canReadProfileDetails(userId)) {
    if (!id.startsWith("proposal:")) throw new HttpError(403, "只能接着改获准的档案提议");
    const { proposal } = await profileProposalKind.read(app, id.slice(9), { userId, runId: null });
    const { target, kind } = proposal.change as { target: string; kind: string };
    if (!["prompt", "settings"].includes(kind) || proposal.state !== "pending") throw new HttpError(409, "只能修改待定的提示词或设置提议");
    if (version && version !== proposal.version) throw new HttpError(409, "提议有变化，请重新打开");
    if (!canReadProfileDetails(userId)) {
      const read = await can(app, userId, "profiles.changes.view") ? `用 read_change("${id}") 了解改动。` : "需要原稿时请提问人提供。";
      return { version: proposal.version, label: `档案「${target}」`,
        note: `提问人要修改档案「${target}」的待定提议。${read}按这次要求用 revise_proposal("${proposal.ref.id}", …) 保存草稿，确认采纳后才生效。` };
    }
  }
  const { entry } = await entryOf(app, id);
  return { ...(version && { version }), note: await reviseNote(app, id), label: `${entry.object.label}「${entry.object.name}」` };
}

/** Paragraphs of one compared file for an agent to read: `-` went, `+` came, unchanged runs are counted, not repeated. */
function blockText(blocks: { kind: "same" | "del" | "add"; text: string }[]) {
  const out: string[] = [];
  let same = 0;
  const flush = () => { if (same) out.push(`（${same} 段没变）`); same = 0; };
  for (const b of blocks) {
    if (b.kind === "same") { same++; continue; }
    flush();
    out.push(b.text.split("\n").map((l) => `${b.kind === "del" ? "-" : "+"} ${l}`).join("\n"));
  }
  flush();
  return out.join("\n\n");
}
/** Use the same projection as the proposal detail. Never follow links into someone else's learning history. */
export async function readChangeFor(ctx: ToolContext, id: string) {
  const { app, userId, runId } = ctx;
  await requirePerm(app, userId, "profiles.changes.view");
  if (canReadProfileDetails(userId)) return readChange(app, id);
  if (id.startsWith("proposal:")) {
    const { proposal, diff } = await profileProposalKind.read(app, id.slice(9), { userId, runId });
    return truncate(JSON.stringify({ title: proposal.title, state: proposal.state, change: proposal.change, diff }), 24_000);
  }
  const view = id.startsWith("change:") && await behaviorChangeView(app, id.slice(7), ctx);
  if (!view) throw new HttpError(404, "没有这条改动记录");
  return truncate([view.title, ...view.files.map(f => `## ${f.name}\n${blockText(f.blocks)}`)].join("\n\n"), 24_000);
}

/** One entry in full, as text for the assistant (the `read_change` tool): what it is and its state, then what changed paragraph by paragraph, or the proposed text against what is in use. */
export async function readChange(app: App, id: string) {
  const d = await evolutionDetail(app, id), e = d.entry;
  const note = e.state === "applied" && e.daysLeft !== null ? `（还能撤回 ${e.daysLeft} 天）` : e.state === "pending" && e.daysLeft !== null ? `（${e.daysLeft} 天后过期）` : "";
  const head = [
    `${e.object.label}「${e.object.name}」 · ${STATE_WORDS[e.state]}${note} · ${day(app, e.at)} ${e.by.name}`,
    `以后会有什么不同：${e.effect}`,
    ...(e.reason ? [`为什么：${e.reason}`] : []),
    ...(e.follows ? [`它是接着 ${day(app, e.follows.at)} ${e.follows.by}对${e.follows.what}的那条（${e.follows.id}）改的。`] : []),
    ...(e.followedBy.length ? [`之后接着它改过 ${e.followedBy.length} 次：${e.followedBy.map((f) => `${day(app, f.at)}（${f.id}，${STATE_WORDS[f.state]}）`).join("、")}。`] : []),
  ];
  const view = id.startsWith("change:") ? await behaviorChangeView(app, id.slice(7)) : null;
  const files = view?.files ?? d.compare ?? [];
  const body: string[] = [];
  if (d.proposal?.kind === "prompt") body.push(`## 提议的提示词全文\n\n${String(d.proposal.content.prompt ?? "")}`);
  if (d.proposal?.kind === "skill") body.push(`## 提议的技能 ${String(d.proposal.content.name ?? "")}：${String(d.proposal.content.description ?? "")}\n\n${String(d.proposal.content.body ?? "")}`);
  if (d.proposal?.kind === "settings") body.push(`## 提议的设置改动\n\n${JSON.stringify(d.proposal.content)}`);
  for (const f of files) {
    const what = f.status === "added" ? (d.proposal ? "现在还没有，全部是新加的" : "新建") : f.status === "removed" ? "删除" : d.proposal ? "和现在在用的相比" : "改动前后";
    body.push(`## ${f.name}（${what}；- 是去掉的，+ 是加上的）\n\n${blockText(f.blocks) || "（没有文字上的变化）"}`);
  }
  return truncate([head.join("\n"), ...body].join("\n\n"), 24_000);
}

export type ReviseInput = { change_effect?: string; change_reason?: string; owner_request?: string; prompt?: string; add_tools?: string[]; remove_tools?: string[]; add_skills?: string[]; remove_skills?: string[] };
/**
 * The owner said how a waiting proposal for a profile (its prompt or settings) should read, in the
 * conversation they opened from it: that version goes into use, as a change of its own that is told
 * and can be taken back (noteBehavior), and the proposal gives way to it. Only in that conversation:
 * nothing else may put a waiting proposal into use but the owner's 采纳.
 */
export async function reviseProposal(ctx: Pick<ToolContext, "app" | "runId" | "actor" | "shadow" | "userId">, id: string, input: ReviseInput) {
  const { app, userId, runId } = ctx;
  await requirePerm(app, userId, "profiles.proposals.edit");
  await requirePerm(app, userId, "agents.manage");
  const follow = await followTopic(app, runId);
  const subjects = runId && await runSubjects(app, runId);
  if (!runId || !subjects || ctx.actor !== "agent" || ctx.shadow || await runUser(app, runId) !== userId ||
      subjects.beneficiaryId !== userId || subjects.identityId !== userId || !await canReadRun(app, userId, runId) ||
      follow?.id !== `proposal:${id}` || (await findThread(app, follow.conversation))?.userId !== userId)
    throw new HttpError(403, "只能在对这条提议点“接着改”打开的本人对话里用");
  const { change_effect, change_reason, owner_request, prompt, ...settings } = input;
  if (!canReadProfileDetails(userId)) {
    if (!follow.version) throw new HttpError(409, "请重新打开待定提议");
    return reviseProfileDraft(app, id, { userId, runId }, follow.version, prompt === undefined ? settings : { prompt }, change_reason);
  }
  if (follow.version) {
    const { proposal } = await profileProposalKind.read(app, id, { userId, runId });
    if (proposal.version !== follow.version) throw new HttpError(409, "提议有变化，请重新打开");
  }
  const p = await one<{ target: string; kind: ProposalKind; status: string; run_id: string | null }>(app.db, "select target, kind, status, run_id from profile_proposals where id = ?", id);
  if (!p || (p.run_id && !await canReadRun(app, userId, p.run_id))) throw new HttpError(404, "没有这条提议");
  if (p.kind === "share") throw new HttpError(403, "个人技能提议只能由提议人修改");
  if (p.status !== "pending") throw new HttpError(409, "这条提议已经处理过");
  if (p.kind === "skill") throw new HttpError(400, "技能的提议不用这个工具：用 save_skill 保存改好的全文，原提议会自动标成已有新版本");
  if (p.kind === "prompt" && !prompt) throw new HttpError(400, "这是一条提示词的提议：prompt 填改好的提示词全文");
  const target = { kind: isBuiltinRole(p.target) ? "role" : "agent", id: p.target } as const;
  const before = await beforeBehavior(ctx, target);
  if (!before) throw new HttpError(409, "这次运行不能改档案");
  await applyProposalContent(app, p.target, p.kind, p.kind === "prompt" ? { prompt } : settings);
  // Recorded as a change that continues the proposal, which closes it (behavior-changes.ts noteBehavior).
  const askId = await noteBehavior(ctx, target, p.target, before, { change_effect, change_reason, owner_request });
  if (!askId) throw new HttpError(409, "改完和现在在用的一样，没有变化；提议还在等本人定");
  return { askId, target: p.target, pending: false };
}
