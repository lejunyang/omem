import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { accessibleSpaces } from "../../core/users.ts";
import { spacePredicate } from "../../kernel/identity/permissions.ts";
import { profileChanges } from "./proposals/list.ts";
import { visibleRuns } from "../../kernel/identity/run-scope.ts";
import { runSpaceLimit } from "../../kernel/identity/run-subjects.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { listMemories } from "../memory/store.ts";
import { isBuiltinRole, roleHistory, roleOverrideText, roleSourceText, roleState } from "../../kernel/agent/prompt/builtin-roles.ts";
import { skillTally, skillDisplayTally } from "../../loops/improve/replay-skills.ts";
import { loadRole } from "../../kernel/agent/run/runner.ts";
import { runFeedbackHandlers, type FeedbackCounts } from "../../kernel/channels/points.ts";
import { agentSpecHistory, listSkills, readAgentSpec, readSkill } from "../../kernel/agent/prompt/specs.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";

export { canReadProfileDetails } from "./proposals/store.ts";

/** The library owns the profile, but each memory and example keeps its own space.
 * A scheduled review may also have a narrower scope than the current owner. */
export function profileReader(app: App, reviewId?: string) {
  const { userId } = hostAccount(app);
  const spaces = reviewId ? runSpaceLimit(app, reviewId) : accessibleSpaces(app, userId);
  const audience = spaces ? { userId, spaces, empty: true, ownUnscoped: false } : undefined;
  return { userId, spaces, audience };
}
export type ProfileReader = ReturnType<typeof profileReader>;

function addCounts(a: FeedbackCounts, b: FeedbackCounts): FeedbackCounts {
  return { positive: a.positive + b.positive, negative: a.negative + b.negative, ack: a.ack + b.ack, neutral: a.neutral + b.neutral };
}

/**
 * One view of a profile, whether an agent spec the owner made or a built-in role: what it is,
 * what it has learned (attached skills, its own memories), how it has been doing and its history.
 * The profile page and the coach read the same thing.
 */
export function profileDetail(app: App, name: string, reader = profileReader(app)) {
  const role = isBuiltinRole(name);
  const skillNames = role ? loadRole(name, app).skills : readAgentSpec(app, name).skills;
  const skills = skillNames.map((n) => {
    try {
      const s = readSkill(app, n);
      return { replay: skillDisplayTally(app, s.name), name: s.name, description: s.description, status: s.status as string, body: s.body, files: s.files };
    } catch {
      return { name: n, description: "（技能不存在）", status: "missing", body: "", files: [] as string[] };
    }
  });
  const availableSkills = listSkills(app, { includeDrafts: true }).map((s) => ({ replay: skillDisplayTally(app, s.name), name: s.name, description: s.description, status: s.status }));
  // Only memories that belong to this profile; shared ones live on the memory page.
  const memories = listMemories(app, { viewer: reader.userId, agent: name, agentScope: "own", spaceIds: reader.spaces ?? undefined, status: "active", limit: 200 });
  const proposals = profileChanges(app, reader, { target: name, limit: 50 })
    .map((p) => ({ replay: p.kind === "skill" ? skillTally(app, `proposal:${p.id}`) : undefined, id: p.id, kind: p.kind, title: p.title, body: p.body, reason: p.reason, status: p.status, createdAt: p.created_at, runId: p.run_id }));
  return {
    kind: role ? ("role" as const) : ("spec" as const),
    skills,
    availableSkills,
    memories,
    proposals,
    usage: profileUsage(app, name, reader),
    history: role ? roleHistory(app, name) : agentSpecHistory(app, name),
    ...(role ? { role: { ...roleState(app, name), source: roleSourceText(name), own: roleOverrideText(app, name) } } : {}),
  };
}

/** How a profile has been used lately: its runs (specs), recalls of its own memories and hits. */
export function profileUsage(app: App, name: string, reader?: ProfileReader) {
  const lastReview = one<{ value: string }>(app.db, "select value from kv where key = ?", `profile_review_at:${name}`)?.value ?? null;
  if (!moduleEnabled("profiles")) return {
    runs30d: {} as Record<string, number>,
    lastRun: null,
    recalls30d: 0,
    recallHits30d: 0,
    lastReviewAt: lastReview,
    feedback30d: null,
  };
  const scope = reader ?? profileReader(app);
  const allowed = visibleRuns(scope.audience);
  const memories = spacePredicate(scope.spaces, "m.space_id");
  const since = new Date(Date.now() - 30 * 86400_000).toISOString();
  const runs = all<{ status: string; n: number }>(
    app.db,
    `select status, count(*) n from runs where kind in ('agent', 'agent-followup') and json_extract(input, '$.spec') = ?
      and created_at > ? and ${allowed.sql} group by status`,
    name, since, ...allowed.params,
  );
  const last = one<{ id: string; created_at: string; status: string }>(
    app.db,
    `select id, created_at, status from runs where kind in ('agent', 'agent-followup') and json_extract(input, '$.spec') = ?
      and ${allowed.sql} order by created_at desc limit 1`,
    name, ...allowed.params,
  );
  const recall = one<{ recalls: number; used: number }>(
    app.db,
    `select count(*) recalls, coalesce(sum(r.used), 0) used from memory_recalls r join memories m on m.id = r.memory_id
      left join runs on runs.id=r.run_id
      where m.agent = ? and r.at > ? and ${memories.sql} and (r.run_id is null or ${allowed.sql})`,
    name, since, ...memories.params, ...allowed.params,
  );
  // Reactions on what its runs sent: the owner's, other users' and guests' apart.
  const [first, ...feedback] = runFeedbackHandlers().flatMap((handler) => {
    const stats = scope.audience ? handler.stats(app, 30, scope.audience) : handler.unrestrictedStats?.(app, 30);
    return stats?.byProfile.filter((r) => r.key === name) ?? [];
  });
  const feedback30d = first ? feedback.reduce((a, b) => ({
    owner: addCounts(a.owner, b.owner), others: addCounts(a.others, b.others), guests: addCounts(a.guests, b.guests),
  }), { owner: first.owner, others: first.others, guests: first.guests }) : null;
  return {
    runs30d: Object.fromEntries(runs.map((r) => [r.status, r.n])) as Record<string, number>,
    lastRun: last ? { id: last.id, at: last.created_at, status: last.status } : null,
    recalls30d: recall?.recalls ?? 0,
    recallHits30d: recall?.used ?? 0,
    lastReviewAt: lastReview,
    feedback30d,
  };
}
