import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import { firedBySchedule } from "../../../kernel/runs/run-trigger.ts";
import { noteReviewCandidates, NOTE_LABELS } from "../../sources/intake/attention.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { relatedIds } from "../../../core/spaces.ts";
import { HttpError, json, now, truncate } from "../../../core/util.ts";
import { can, requirePerm } from "../../../kernel/identity/permissions.ts";
import { runReadScope } from "../../../kernel/identity/run-subjects.ts";
import { spaceJobUser } from "../../../kernel/identity/space-jobs.ts";
import { sourceVisible } from "../../../kernel/identity/visibility.ts";
import { citeChanges, citeChangesText, citedForReview, type CiteChange } from "../../sources/links/cite-anchors.ts";
import { runRole } from "../../../kernel/agent/run/runner.ts";
import { createRun, listRuns, runUser, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { markReviewed, similarMemories, spacesWithUnreviewed, unreviewedMemories } from "../quality.ts";
import { getMemory } from "../store.ts";
import { agent, quietOf } from "../../../kernel/agent/jobs/role.ts";

const access = {
  "note-review": ["sources.view", "sources.edit"],
  "memory-review": ["memories.view", "memory.write"],
  "memory-organize": ["memories.view", "memory.write"],
} as const;

function scheduledUser(app: App, kind: keyof typeof access, spaceId: string) {
  const userId = spaceJobUser(app, spaceId);
  return userId && access[kind].every(p => can(app, userId, p, spaceId)) ? userId : null;
}

/** Review is always automatic. Folder upkeep can also be requested by an editor. Older automatic
 * runs have neither a marker nor an explicit user, so they must still match the space's owner. */
function maintenance(ctx: RunContext, kind: keyof typeof access) {
  const { app, run } = ctx;
  const spaceId = run.spaceId;
  if (!spaceId) throw new HttpError(403, "缺少要维护的空间");
  const userId = runUser(app, run.id);
  const auto = kind !== "memory-organize" || !!run.input.auto ||
    !one(app.db, "select 1 from runs where id=? and user_id is not null", run.id);
  if (auto && userId !== spaceJobUser(app, spaceId)) throw new HttpError(403, "这次自动维护不属于当前空间的主人");
  for (const p of access[kind]) requirePerm(app, userId, p, spaceId);
  if (!runReadScope(app, run.id, [spaceId]).length) throw new HttpError(403, "要维护的空间不在这次运行的范围内");
  return { userId, spaceId, auto };
}

// ------------------------------------------------------------- source note review

/**
 * Whether a space's hourly review is due: `minBatch` waiting, or some waiting and `maxWaitHours` since
 * its last finished review (never reviewed: since the oldest waiting one). A review a few records at a
 * time starts the reviewer each hour for little. “Run now” on the settings page does not wait.
 */
function reviewDue(app: App, kind: string, spaceId: string, n: number, oldest: string | null, cfg: { minBatch: number; maxWaitHours: number }) {
  if (n <= 0) return false;
  if (n >= cfg.minBatch || !firedBySchedule()) return true;
  const last = one<{ at: string | null }>(app.db, "select max(coalesce(finished_at, created_at)) at from runs where kind = ? and space_id = ? and status = 'done'", kind, spaceId)?.at ?? oldest;
  return !last || Date.now() - Date.parse(last) >= cfg.maxWaitHours * 3600_000;
}

export function scheduleNoteReview(app: App) {
  const cfg = app.config.notes.review;
  if (!cfg.enabled) return [];
  if (one(app.db, "select 1 from runs where kind = 'note-review' and status in ('queued','running') limit 1")) return [];
  const spaces = all<{ space_id: string; n: number; oldest: string }>(app.db, `select s.space_id, count(*) n, min(n.created_at) oldest from source_notes n join sources s on s.id = n.source_id
    where n.by != 'owner' and n.status = 'pending' and n.reviewed_at is null and n.stale_at is null and s.deleted_at is null group by s.space_id`);
  return spaces
    .filter((s) => reviewDue(app, "note-review", s.space_id, s.n, s.oldest, cfg))
    .flatMap((s) => {
      const userId = scheduledUser(app, "note-review", s.space_id);
      return userId ? [createRun(app, { kind: "note-review", spaceId: s.space_id, userId, title: `复核材料标注（${s.n}）` })] : [];
    });
}

export async function reviewNotes(ctx: RunContext) {
  const app = ctx.app;
  const { userId, spaceId } = maintenance(ctx, "note-review");
  const notes = noteReviewCandidates(app, spaceId, app.config.notes.review.batch, id => sourceVisible(app, userId, id) === true);
  if (!notes.length) return { quiet: true, summary: "没有待复核的材料标注" };
  const task = [`空间 ${spaceId} 待复核的 ${notes.length} 条材料标注：`, ...notes.map((n) =>
    `## 标注 ${n.id} · ${NOTE_LABELS[n.kind]}\n材料：${n.title}（${n.sourceId}）\n行号：${n.lineStart === null ? "整份" : `L${n.lineStart}-L${n.lineEnd ?? n.lineStart}`}\n原文：${n.passage}\n标注：${n.note}\nref：${n.ref ?? "（无）"}`)].join("\n\n");
  const r = await runRole(app, { role: "note-reviewer", userId, spaceId, spaces: [spaceId], readScope: [spaceId], ownAI: true, task, runId: ctx.run.id,
    signal: ctx.signal, onEvent: (e) => ctx.event(e.type, e), reuseSession: true });
  run(app.db, "update runs set profile_id = ? where id = ?", r.profileId, ctx.run.id);
  // An omitted verdict stays eligible for a later batch.
  return { reviewed: notes.filter((n) => one(app.db, "select 1 from source_notes where id = ? and reviewed_at is not null", n.id)).length, summary: r.text.trim() };
}

// ------------------------------------------------------------- memory review

/** Queue review runs for spaces with unreviewed agent memories (or ungraded shadow proposals). */
export function scheduleMemoryReview(app: App) {
  if (!moduleEnabled("memory")) return [];
  const cfg = app.config.memory.review;
  if (!cfg.enabled) return [];
  if (listRuns(app, { kind: "memory-review", status: "queued" }).length || listRuns(app, { kind: "memory-review", status: "running" }).length) return [];
  const spaces = new Map<string, { n: number; oldest: string | null }>();
  const add = (space: string, n: number, oldest: string | null) => {
    const had = spaces.get(space);
    spaces.set(space, { n: (had?.n ?? 0) + n, oldest: [had?.oldest, oldest].filter((x): x is string => !!x).sort()[0] ?? null });
  };
  for (const r of spacesWithUnreviewed(app))
    add(r.space_id, r.n, one<{ at: string | null }>(app.db, "select min(created_at) at from memories where status = 'active' and created_by = 'agent' and reviewed_at is null and space_id = ?", r.space_id)?.at ?? null);
  for (const r of all<{ space_id: string; n: number; oldest: string | null }>(app.db, "select space_id, count(*) n, min(at) oldest from shadow_writes where verdict is null and tool in ('remember','supersede') and space_id is not null group by space_id"))
    add(r.space_id, r.n, r.oldest);
  // Memories whose cited passage changed (docs/v2/context/cite-anchors.md §4), within the day's allowance. Chosen
  // here and named in the run's input, so runs queued together cannot overrun the allowance.
  const cited = new Map<string, string[]>();
  for (const c of citedForReview(app, cfg.citedPerDay - citedToday(app))) {
    cited.set(c.spaceId, [...(cited.get(c.spaceId) ?? []), c.id]);
    // A new one not reviewed yet is counted above already.
    if (!one(app.db, "select 1 from memories where id = ? and created_by = 'agent' and reviewed_at is null", c.id)) add(c.spaceId, 1, c.at);
  }
  return [...spaces]
    .filter(([spaceId, s]) => reviewDue(app, "memory-review", spaceId, s.n, s.oldest, cfg))
    .flatMap(([spaceId, s]) => {
      const userId = scheduledUser(app, "memory-review", spaceId);
      if (!userId) return [];
      const ids = cited.get(spaceId) ?? [];
      return [createRun(app, { kind: "memory-review", spaceId, userId, title: ids.length ? `复核记忆（${s.n}，其中 ${ids.length} 条引用的材料变了）` : `复核新记忆（${s.n}）`, input: ids.length ? { cited: ids } : {} })];
    });
}

/** How many memories were sent back to review in the last 24 hours because what they cite changed. */
function citedToday(app: App) {
  const since = new Date(Date.now() - 86_400_000).toISOString();
  return all<{ input: string }>(app.db, "select input from runs where kind = 'memory-review' and created_at >= ?", since)
    .reduce((n, r) => n + (json<{ cited?: string[] }>(r.input, {}).cited?.length ?? 0), 0);
}

export async function reviewMemories(ctx: RunContext, helpedCounts: (app: App, ids: string[]) => Map<string, number>) {
  if (!moduleEnabled("memory")) return { quiet: true, summary: "模块 memory 已关闭" };
  const app = ctx.app;
  const cfg = app.config.memory.review;
  const { userId, spaceId } = maintenance(ctx, "memory-review");
  // Memories part of whose evidence was deleted, written again from the rest alone (context/erasure/rewrite.ts).
  const { erased } = ctx.run.input as { erased?: string[] };
  if (erased) {
    const task = (await import("../../erasure/memories.ts")).erasedTask(app, spaceId, erased);
    if (!task) return { quiet: true, summary: "没有等着重写的记忆" };
    const r = await runRole(app, { role: "memory-reviewer", userId, readScope: [spaceId], requiredTools: ["review_memories"], spaceId, spaces: [spaceId], task, runId: ctx.run.id,
      signal: ctx.signal, onEvent: (e) => ctx.event(e.type, e), profileId: cfg.profile, model: cfg.model, effort: cfg.effort, reuseSession: true });
    run(app.db, "update runs set profile_id = ? where id = ?", r.profileId, ctx.run.id);
    return { quiet: true, reviewed: erased.length, summary: r.text.trim() };
  }
  const related = runReadScope(app, ctx.run.id, relatedIds(app, spaceId)).filter(id => can(app, userId, "memories.view", id));
  const readScope = [spaceId, ...related];
  const visible = new Map<string, boolean>();
  const canSee = (id: string) => {
    if (!visible.has(id)) {
      const source = one<{ space_id: string }>(app.db, "select space_id from sources where id=?", id);
      visible.set(id, !!source && readScope.includes(source.space_id) && sourceVisible(app, userId, id) === true);
    }
    return visible.get(id)!;
  };
  const refs = (values: string[]) => values.filter(ref => {
    const id = /^src:([A-Za-z0-9_-]+)/.exec(ref)?.[1];
    return !id || canSee(id);
  });
  // Memories sent back because a passage they cite changed (scheduleMemoryReview chose them): those still so.
  const named = new Set((ctx.run.input as { cited?: string[] }).cited ?? []);
  const cited = named.size ? citedForReview(app, 500, spaceId).filter((c) => named.has(c.id)).map((c) => getMemory(app, c.id)) : [];
  const citedIds = new Set(cited.map((m) => m.id));
  const mems = [...cited, ...unreviewedMemories(app, spaceId, cfg.batch).filter((m) => !citedIds.has(m.id)).slice(0, Math.max(0, cfg.batch - cited.length))];
  const proposals = all<{ id: string; tool: string; args: string }>(
    app.db,
    "select id, tool, args from shadow_writes where verdict is null and tool in ('remember','supersede') and space_id = ? order by at limit ?",
    spaceId,
    Math.max(0, cfg.batch - mems.length),
  );
  if (!mems.length && !proposals.length) return { quiet: true, summary: "没有待复核的记忆" };
  const startedAt = now();
  // Blind and mixed: the reviewer must not know which backend/model wrote what.
  // What nightly replay found about them (agents/replay.ts): taken away and the answer got better (sent
  // back for review, review_note says so) or worse (helped). The reviewer sees it before retracting.
  const helped = helpedCounts(app, mems.map((m) => m.id));
  const replayNote = (id: string) => {
    const note = one<{ review_note: string | null }>(app.db, "select review_note from memories where id = ?", id)?.review_note;
    return [note?.startsWith("复盘 ") ? `夜间复盘：${note}` : note?.startsWith("回扫 ") ? note : "", helped.get(id) ? `夜间复盘里帮上过忙 ${helped.get(id)} 次（去掉后答得更差）` : ""].filter(Boolean).join("；");
  };
  const entries = [
    ...mems.map((m) => ({ id: m.id, kind: m.kind, subject: m.subject, content: m.content, refs: refs(m.sourceRefs), replaces: m.supersedes, replay: replayNote(m.id), changes: citedIds.has(m.id) ? citeChanges(app, `mem:${m.id}`, canSee) : [] })),
    ...proposals.map((p) => {
      const a = json<Record<string, any>>(p.args, {});
      return { id: p.id, kind: a.kind ?? "(更正)", subject: a.subject ?? "", content: String(a.content ?? ""), refs: refs(Array.isArray(a.source_refs) ? a.source_refs : []), replaces: a.memory_id ?? null, replay: "", changes: [] as CiteChange[] };
    }),
  ].sort(() => Math.random() - 0.5);
  // Related spaces: the reviewer may read them and sees what they already hold on the same thing.
  const alikeIn = (e: { content: string; subject: string }) => {
    const alike = similarMemories(app, related, e.content, e.subject, 2, userId);
    return alike.length ? `\n  相关空间里相近的：${alike.map((x) => `${x.id}（${x.space_id}）「${truncate(x.content, 80)}」`).join("；")}` : "";
  };
  const task = [
    `空间 ${spaceId} 里待复核的 ${entries.length} 条：`,
    ...entries.map(
      (e) =>
        `- ${e.id} [${e.kind}]${e.subject ? ` ${e.subject}：` : " "}${e.content}\n  来源：${e.refs.join(", ") || "（无）"}${e.replaces ? `；更正自 ${e.replaces}` : ""}${e.content.length > app.config.memory.longChars ? `；${e.content.length} 字，较长：看是否是几条独立结论（split）` : ""}${e.replay ? `\n  ${e.replay}` : ""}${alikeIn(e)}${e.changes.length ? `\n  复核过，现在送回来是因为引用的材料变了（照现在的材料判断：仍成立 keep，说法要改 rewrite，不再成立 retract）：\n${citeChangesText(e.changes, "  ")}` : ""}`,
    ),
    ...(related.length ? [`\n相关空间：${related.join("、")}。可以用 recall / search 查它们，但只能处理本空间的这几条。`] : []),
  ].join("\n");
  const r = await runRole(app, {
    role: "memory-reviewer",
    userId,
    readScope,
    requiredTools: ["review_memories"],
    spaceId,
    spaces: [spaceId],
    task,
    runId: ctx.run.id,
    signal: ctx.signal,
    onEvent: (e) => ctx.event(e.type, e),
    profileId: cfg.profile,
    model: cfg.model,
    effort: cfg.effort,
    reuseSession: true,
  });
  run(app.db, "update runs set profile_id = ? where id = ?", r.profileId, ctx.run.id);
  // Whatever the reviewer left without a verdict is not picked up again and again.
  maintenance(ctx, "memory-review");
  let skipped = 0;
  for (const m of mems)
    if (!one(app.db, "select 1 from memories where id = ? and reviewed_at >= ?", m.id, startedAt)) {
      markReviewed(app, m.id, "unclear", "复核没有给出结论", { agentProfile: r.profileId });
      skipped++;
    }
  for (const p of proposals) run(app.db, "update shadow_writes set verdict = 'unclear' where id = ? and verdict is null", p.id);
  return { reviewed: entries.length, skipped, ...(cited.length ? { cited: cited.length } : {}), summary: r.text.trim() };
}

// ------------------------------------------------------------ memory folders

const ORGANIZE_BATCH = 60;
const CROWDED_FOLDER = 30;
const RESHAPE_DAYS = 7;

function lastOrganized(app: App, spaceId: string) {
  return one<{ at: string }>(app.db, "select max(coalesce(started_at, created_at)) at from runs where kind = 'memory-organize' and space_id = ? and status = 'done'", spaceId)?.at ?? null;
}

/**
 * Queue folder upkeep for spaces that have memories filed nowhere since the last pass, or whose
 * folders have not been looked over for a week (then the organizer may split, merge or rename).
 */
export function scheduleMemoryOrganize(app: App) {
  if (!moduleEnabled("memory")) return [];
  if (listRuns(app, { kind: "memory-organize", status: "queued" }).length || listRuns(app, { kind: "memory-organize", status: "running" }).length) return [];
  const weekAgo = new Date(Date.now() - RESHAPE_DAYS * 86_400_000).toISOString();
  const out = [];
  for (const s of all<{ space_id: string; n: number }>(app.db, "select space_id, count(*) n from memories where status = 'active' group by space_id")) {
    const userId = scheduledUser(app, "memory-organize", s.space_id);
    if (!userId) continue;
    const last = lastOrganized(app, s.space_id);
    const fresh = one<{ n: number }>(app.db, "select count(*) n from memories where status = 'active' and folder = '' and space_id = ? and created_at > ?", s.space_id, last ?? "")!.n;
    const reshape = s.n >= 10 && (!last || last < weekAgo);
    if (fresh || reshape) out.push(createRun(app, { kind: "memory-organize", spaceId: s.space_id, userId, input: { auto: true }, title: fresh ? `整理记忆目录（${fresh} 条未归档）` : "调整记忆目录" }));
  }
  return out;
}

export async function organizeMemories(ctx: RunContext) {
  if (!moduleEnabled("memory")) return { quiet: true, summary: "模块 memory 已关闭" };
  const app = ctx.app;
  const { userId, spaceId, auto } = maintenance(ctx, "memory-organize");
  const input = ctx.run.input as { after?: string; round?: number };
  const unfiled = all<{ id: string; kind: string; subject: string; content: string; tags: string; agent: string | null; created_at: string }>(
    app.db,
    "select id, kind, subject, content, tags, agent, created_at from memories where status = 'active' and folder = '' and space_id = ? and created_at > ? order by created_at limit ?",
    spaceId,
    input.after ?? "",
    ORGANIZE_BATCH,
  );
  const { listFolders, folderTreeText } = await import("../folders.ts");
  const crowded = listFolders(app, spaceId).filter((f) => f.count > CROWDED_FOLDER);
  const last = lastOrganized(app, spaceId);
  const reshape = !last || last < new Date(Date.now() - RESHAPE_DAYS * 86_400_000).toISOString();
  if (!unfiled.length && !reshape) return { quiet: true, summary: "没有未归档的记忆" };
  const task = [
    folderTreeText(app, spaceId),
    unfiled.length
      ? `这一批未归档的记忆（${unfiled.length} 条）：\n${unfiled.map((m) => `- ${m.id} [${m.kind}${m.agent ? `，${m.agent} 专用` : ""}${json<string[]>(m.tags, []).length ? `，#${json<string[]>(m.tags, []).join(" #")}` : ""}] ${m.subject ? m.subject + "：" : ""}${truncate(m.content, 160)}`).join("\n")}`
      : "",
    crowded.length ? `直接放了很多条的目录（看是否该拆）：${crowded.map((f) => `${f.path}（${f.count}）`).join("、")}。用 recall(folder=…) 读其中的记忆。` : "",
    reshape ? "这次也看一遍整体结构：只有一两条且长期不会再增加的目录并到上一层或相近目录；名字含糊、彼此重叠的改名或合并；缺说明的补上。" : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  const r = await agent(ctx, "memory-organizer", spaceId, task, [spaceId], [spaceId]);
  // A long backlog (the first pass over old memories) continues in the next run.
  const more = unfiled.length === ORGANIZE_BATCH && (input.round ?? 1) < 20;
  if (more) {
    maintenance(ctx, "memory-organize");
    createRun(app, { kind: "memory-organize", spaceId, userId, title: "整理记忆目录（续）", input: { auto, after: unfiled[unfiled.length - 1].created_at, round: (input.round ?? 1) + 1 } });
  }
  const left = unfiled.filter((m) => one(app.db, "select 1 from memories where id = ? and folder = ''", m.id)).length;
  return { ...quietOf(ctx, r.text), filed: unfiled.length - left, left };
}
