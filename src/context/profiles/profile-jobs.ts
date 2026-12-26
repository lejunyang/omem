import { seqFind, seqFlatMap, seqMap, seqSome } from "../../core/seq.ts";
import { ownerCorrections } from "../items/work/requirements.ts";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { notify } from "../../kernel/asks/notify.ts";
import { personalSpaceId } from "../../core/users.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { canAccessRun, canReadRun } from "../../kernel/identity/permissions.ts";
import { conversationUserMessages } from "../../kernel/identity/context-ownership.ts";
import { visibleRuns } from "../../kernel/identity/run-scope.ts";
import { HttpError, json, now, truncate, localStamp } from "../../core/util.ts";
import { isBuiltinRole, listRoleStates, mergeRole, resolveRoleMerge, roleOverrideText, roleSourceText } from "../../kernel/agent/prompt/builtin-roles.ts";
import { askModel } from "../../kernel/agent/backends/oneshot.ts";
import { canReadProfileDetails, profileDetail, profileReader, type ProfileReader } from "./profiles.ts";
import { quietReason } from "../../loops/chat/quiet.ts";
import { loadRole, runRole } from "../../kernel/agent/run/runner.ts";
import { createRun, runsInLane, runUser, type RunContext } from "../../kernel/agent/run/runs.ts";
import { stageResult } from "../../loops/coding/tasks/stage-results.ts";
import { listAgentSpecs, readAgentSpec } from "../../kernel/agent/prompt/specs.ts";
import { runFeedbackHandlers } from "../../kernel/channels/points.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import { replayCoachText } from "../../loops/improve/replay.ts";
import { casesText, playbookOf, type CaseLite } from "../../loops/intake/listen-cases.ts";
import { contextOfConversation, DEFAULT_CONTEXT_ID, getContext } from "../../loops/intake/listen.ts";
import { briefText } from "../../loops/intake/watch-trial.ts";
import { todayOn } from "../items/today-time.ts";
import { decidedByCapability, notifyProfileDeciders } from "./proposals/deciders.ts";
import { profileChangeLink } from "./proposals/list.ts";

/**
 * Which runs show a built-in role at work (an agent spec's are its `agent` runs). The assistant's are
 * picked by assistantRuns: the owner's asks, someone looking for the owner, and the 关注 handlers.
 */
const ROLE_RUNS: Record<string, string[]> = {
  assistant: ["ask"],
  ingest: ["ingest"],
  heartbeat: ["heartbeat"],
  coder: ["code"],
  reviewer: ["code"],
  dreamer: ["dream"],
  "memory-reviewer": ["memory-review"],
  "note-reviewer": ["note-review"],
  "memory-organizer": ["memory-organize"],
  "skill-organizer": ["skill-organize"],
  "item-follow": ["item-follow", "item-settle"],
  "wiki-planner": ["wiki-plan"],
  "wiki-writer": ["wiki-write"],
  "wiki-linter": ["wiki-lint"],
  "wiki-organizer": ["wiki-organize"],
  "wiki-checker": ["wiki-write"],
  tutor: ["tutor"],
  brief: ["brief"],
  curator: ["curate"],
  gatekeeper: ["guest"],
  "front-desk": ["front"],
  guest: ["guest"],
  "kb-scout": ["kb-scout"],
  "req-splitter": ["req-split"],
  "tech-designer": ["design"],
  "mention-triage": ["mention"],
  "work-state": ["work-state"],
  "first-look": ["first-look"],
  "listen-triage": ["listen-triage"],
};

type EvidenceRun = { id: string; kind: string; status: string; title: string; error: string | null; created_at: string; finished_at: string | null; input: string; output: string | null; lane?: string | null; quiet?: number; corrected: number };

const COLS = "id, kind, status, title, error, created_at, finished_at, input, output, lane, quiet";
const NEGATIVE = "(select count(*) from feedback f where f.run_id = runs.id and f.polarity = 'negative' and f.removed_at is null and f.on_bot = 1)";
/** The run's case (reply_samples.handle_run) shows the owner having a say against it: not sent, edited, disliked, marked, or answered by themselves. */
const CASE_SIGNAL = "exists (select 1 from reply_samples s where s.handle_run = runs.id and (s.decision in ('edited','dropped','disliked') or s.owner_reply is not null or s.verdict is not null))";
/** A turn of a 「关注」's handling conversation (channels/listen.ts): its lane is the conversation. */
const LISTEN_LANE = "lane in (select id from conversations where channel = 'listen')";

/**
 * Select only readable evidence before applying any quota. Reserve part of
 * the assistant's sample for mentions and watched chats that needed a correction.
 */
async function recentRuns(app: App, name: string, since: string, reader: ProfileReader, limit = 12): Promise<EvidenceRun[]> {
  const visible = visibleRuns(reader.audience);
  const kinds = ROLE_RUNS[name] ?? [];
  const handled = `(quiet = 0 or ${CASE_SIGNAL})`;
  const filters = {
    mentions: `kind = 'agent' and json_extract(input, '$.mention') is not null and ${handled}`,
    listen: `kind = 'ask' and ${LISTEN_LANE} and ${handled}`,
    asks: `kind = 'ask' and not coalesce(${LISTEN_LANE}, 0) and quiet = 0`,
    role: `kind in (${kinds.map(() => "?").join(",")}) and quiet = 0`,
    spec: "kind = 'agent' and json_extract(input, '$.spec') = ?",
  };
  async function take(group: keyof typeof filters, count: number) {
    if (group === "role" && !kinds.length) return [];
    const args = group === "role" ? kinds : group === "spec" ? [name] : [];
    const first = group === "mentions" || group === "listen" ? CASE_SIGNAL + " desc," : "";
    return all<EvidenceRun>(app.db, `select ${COLS}, ${CASE_SIGNAL} corrected from runs where ${filters[group]} and created_at > ? and status in ('done','failed')
      and ${visible.sql} order by ${first} ${NEGATIVE} > 0 desc, created_at desc limit ?`,
      ...args, since, ...visible.params, count);
  }
  let rows: EvidenceRun[];
  if (name === "assistant") {
    const share = Math.max(1, Math.ceil(limit / 4));
    const mentions = await take("mentions", share);
    const listen = await take("listen", share);
    const asks = await take("asks", Math.max(1, limit - mentions.length - listen.length));
    rows = [...asks, ...mentions, ...listen];
  } else {
    rows = await take(isBuiltinRole(name) ? "role" : "spec", limit);
  }
  return rows.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

/** Which of the assistant's kinds of work a run was: someone looking for the owner, a 关注's handling, or neither. */
async function workOf(app: App, r: EvidenceRun): Promise<{ label: string; contextId: string | null } | null> {
  if (r.kind === "agent" && json<{ mention?: unknown }>(r.input, {}).mention) return { label: "有人找你", contextId: DEFAULT_CONTEXT_ID };
  if (r.kind !== "ask" || !r.lane) return null;
  const c = await contextOfConversation(app, r.lane);
  return c ? { label: `关注「${c.name}」的处理`, contextId: c.id } : null;
}

/** The cases a run handled (reply_samples.handle_run): what was asked, what it did, what the owner made of it. */
async function runCases(app: App, runId: string) {
  return all<CaseLite>(
    app.db,
    `select id, context_id, chat_id, chat_kind, chat_name, settled_at, asker_id, asker_name, ask, draft, decision, final, reason, owner_reply, verdict, note, scene, checked, created_at
     from reply_samples where handle_run = ? order by created_at limit 6`,
    runId,
  );
}

/** What the run produced that this profile is answerable for. */
function resultOf(name: string, r: EvidenceRun) {
  const out = (r.output ? JSON.parse(r.output) : {}) as Record<string, unknown>;
  if (name === "reviewer") return `评审结论 ${out.verdict ?? "?"}：${String(out.review ?? "")}${out.appliedAt ? "\n（本人应用了这次改动）" : out.discardedAt ? "\n（本人丢弃了这次改动）" : ""}`;
  if (name === "coder") return `${String(out.coderSummary ?? out.summary ?? "")}\n评审 ${out.verdict ?? "?"}${out.appliedAt ? "，本人已应用" : out.discardedAt ? "，本人丢弃" : ""}`;
  return String(out.answer ?? out.summary ?? "");
}

/** The conversation a run answered in, and what the owner said there afterwards. */
async function ownerAfter(app: App, r: EvidenceRun, reader: ProfileReader) {
  const input = JSON.parse(r.input) as { conversationId?: string; threadId?: string };
  let conv = input.conversationId ?? input.threadId;
  if (!conv) {
    const parent = await one<{ id: string; input: string }>(app.db, "select p.id, p.input from runs c join runs p on p.id = c.parent_id where c.id = ?", r.id);
    if (parent && reader.audience && !await canAccessRun(app, reader.userId, parent.id, "runs.view", reader.audience)) return [];
    conv = parent ? (JSON.parse(parent.input) as { conversationId?: string }).conversationId : undefined;
  }
  if (!conv || !r.finished_at) return [];
  const thread = await one<{ space_id: string; user_id: string }>(app.db, "select space_id,user_id from conversations where id=?", conv);
  if (!thread || thread.user_id !== reader.userId || (reader.spaces && !reader.spaces.includes(thread.space_id))) return [];
  const until = new Date(Date.parse(r.finished_at) + 6 * 3600_000).toISOString();
  // A correction made in the same millisecond the run was marked done still counts (timestamps are
  // millisecond ISO strings; under load they can be equal even though the message came after).
  return conversationUserMessages(app, reader.userId, conv, { since: r.finished_at, before: until, limit: 4 });
}

/** A split's nodes as the owner left them: what was corrected or deleted, how many confirmed as written. */
async function reqFixesText(app: App, runId: string) {
  const f = await ownerCorrections(app, { runId, limit: 12 });
  if (!f.lines.length && !f.confirmed) return "它写的需求点本人还没有处理";
  return `之后本人对它写的需求点：确认 ${f.confirmed} 个${f.lines.length ? `；修改或删除：\n${f.lines.join("\n")}` : "，没有修改"}`;
}

/** The task for the coach: who the profile is, what it knows, and the evidence since last time. */
export async function reviewTask(app: App, name: string, since: string, reviewId?: string) {
  const reader = await profileReader(app, reviewId);
  const d = await profileDetail(app, name, reader);
  const identity = isBuiltinRole(name) ? (() => { const r = loadRole(name, app); return `内置角色 ${name}${r.customized ? "（本人自定义过）" : ""}：${r.description}\n工具：${r.tools.join(", ") || "无"}\n\n${r.body.trim()}`; })() : (() => { const s = readAgentSpec(app, name); return `Agent 档案 ${name}：${s.description}\n工具：${s.tools.join(", ") || "默认只读"}\n\n${s.prompt}`; })();
  const runs = await recentRuns(app, name, since, reader);
  // The 关注 the assistant's runs worked for: their lessons go along once, to check the runs against.
  const contexts = new Set<string>();
  const feedback = runFeedbackHandlers();
  const evidence = await seqMap(runs, async (r) => {
    const work = name === "assistant" ? await workOf(app, r) : null;
    if (work?.contextId) contexts.add(work.contextId);
    // A 关注's conversation is the group's messages: what the owner made of the run is in its cases.
    const inGroup = !!work && work.contextId !== DEFAULT_CONTEXT_ID;
    const said = inGroup ? [] : await ownerAfter(app, r, reader);
    const cases = work ? await runCases(app, r.id) : [];
    return [
      `### ${r.id}（${r.kind}/${r.status}${work ? ` · ${work.label}` : ""}，${localStamp(r.created_at, app.config.timezone)}）${r.title}`,
      r.error ? `错误：${truncate(r.error, 300)}` : "",
      `产出：${truncate(resultOf(name, r).trim() || (r.quiet ? "（没有回复，stay_quiet）" : "（无）"), 1500)}`,
      ...(name === "req-splitter" ? [await reqFixesText(app, r.id)] : []),
      ...(work ? [cases.length ? `它处理的案例（本人的取舍、自己回的话、在网页上的纠正）：\n${casesText(cases)}` : "它处理的消息还没有记成案例"] : []),
      said.length ? `之后本人说：\n${said.map((m) => `- msg:${m.id}（${localStamp(m.created_at, app.config.timezone)}）${truncate(m.text.replace(/\s+/g, " "), 400)}`).join("\n")}` : inGroup ? "" : "之后本人没有说什么",
      await (async () => {
        const reactions = (await seqMap(feedback, async (handler) => await handler.textOfRun(app, r.id))).filter(Boolean).join("、");
        return reactions ? `飞书里对它的回复加的表情：${reactions}（确认收到类表情只表示看到了，不算好坏）` : "";
      })(),
    ].filter(Boolean).join("\n");
  });
  // Nightly replay's single-variable comparisons on its questions (agents/replay.ts): reference, small samples.
  const replayed = await replayCoachText(app, name, reader.audience);
  const lessons = await seqFlatMap([...contexts].slice(0, 4), async (id) => {
    const c = await getContext(app, id);
    if (!c) return [];
    const text = await playbookOf(app, c, 1500);
    return [`## 「${c.name}」${c.id}\n\n${[briefText(c), text ? `经验（listen-coach 按案例写的）：\n${text}` : "（还没有经验）"].filter(Boolean).join("\n\n")}`];
  });
  return {
    runs: runs.length,
    task: [
      `# 复盘对象\n\n${identity}`,
      ...(replayed ? [`# 夜间复盘（近 28 天，只换了一处的重答对比；样本小，同一结论反复出现才算数）\n\n${replayed}`] : []),
      ...(lessons.length ? [`# 这些运行所在关注的说明和经验（对照看运行有没有照着做、本人的取舍和经验有没有矛盾）\n\n${lessons.join("\n\n")}`] : []),
      `# 挂的技能\n\n${d.skills.map((s) => `- ${s.name}：${s.description}`).join("\n") || "（没有）"}`,
      `# 专属记忆\n\n${d.memories.map((m) => `- ${m.id} [${m.kind}] ${truncate(m.content, 200)}`).join("\n") || "（没有）"}`,
      `# 待本人确认的建议\n\n${d.proposals.filter((p) => p.status === "pending").map((p) => `- ${p.id} [${p.kind}] ${p.title}`).join("\n") || "（没有）"}`,
      `# ${since.slice(0, 10)} 以来的运行（${runs.length}）\n\n${evidence.join("\n\n") || "（没有）"}`,
    ].join("\n\n"),
  };
}

// Both jobs read the private copy of the role or its learning history. Check retries too,
// before reading the files or reusing a saved review prompt.
async function privateProfileUser(app: App, runId: string) {
  const userId = await runUser(app, runId);
  if (!canReadProfileDetails(userId)) throw new HttpError(403, "只有本人能合并内置角色或复盘档案");
  return userId;
}

export async function runProfileReview(ctx: RunContext) {
  const userId = await privateProfileUser(ctx.app, ctx.run.id);
  if (!await canReadRun(ctx.app, userId, ctx.run.id)) throw new HttpError(403, "档案复盘的读取权限已变化，请重新发起");
  const { target } = ctx.run.input as { target: string };
  const key = `profile_review_at:${target}`;
  const prepared = await stageResult(ctx, "profile/review/input", "档案复盘材料", async () => {
    const since = (await one<{ value: string }>(ctx.app.db, "select value from kv where key = ?", key))?.value ?? new Date(Date.now() - 14 * 86400_000).toISOString();
    const { runs, task } = await reviewTask(ctx.app, target, since, ctx.run.id);
    return { runs, task, at: now() };
  });
  const { runs, task } = prepared;
  if (!runs) return { quiet: true, summary: "上次复盘以来没有它的运行" };
  const before = (await one<{ n: number }>(ctx.app.db, "select count(*) n from profile_proposals where target = ? and status = 'pending'", target))!.n;
  // Reviewing a profile is not the place to redraft a flow definition (loops/flows/review.ts does that, with the flow's reviews).
  const r = await runRole(ctx.app, { role: "coach", stageKey: "profile/review", spaceId: personalSpaceId(userId), task, runId: ctx.run.id, signal: ctx.signal, denyTools: ["save_flow", "read_flow_reviews"], onEvent: (e) => ctx.event(e.type, e) });
  await run(ctx.app.db, "insert into kv(key, value) values(?, ?) on conflict(key) do update set value = excluded.value", key, prepared.at);
  await run(ctx.app.db, "update runs set profile_id = ? where id = ?", r.profileId, ctx.run.id);
  const reason = await quietReason(ctx.app, ctx.run.id);
  const summary = r.text.trim() || reason || "";
  const after = (await one<{ n: number }>(ctx.app.db, "select count(*) n from profile_proposals where target = ? and status = 'pending'", target))!.n;
  // With 今天 on, the proposals wait for the morning card (items/today.ts profilePart).
  if (after > before && !todayOn(ctx.app)) await notify(ctx.app, { userId, runId: ctx.run.id, title: `${target} 有 ${after - before} 条改进建议待确认`, body: truncate(summary, 600), link: `#/agents?tab=agents&name=${target}`, urgency: "later" });
  // Whoever else decides prompt and settings changes hears of this review's, whatever 今天 says: the titles and a link
  // to the unified detail, not the review's summary or its run (the profile's learning history stays the owner's).
  const fresh = after > before ? (await all<{ id: string; kind: string; title: string }>(ctx.app.db,
    "select id, kind, title from profile_proposals where target = ? and status = 'pending' and run_id = ? order by created_at, id", target, ctx.run.id))
    .filter((p) => decidedByCapability(p.kind)) : [];
  if (fresh.length) await notifyProfileDeciders(ctx.app, { owner: null, others: {
    title: `${target} 有 ${fresh.length} 条档案改动提议等决定`,
    body: [...fresh.slice(0, 12).map((p) => `- ${p.kind === "prompt" ? "提示词" : "设置"}：${p.title}`), ...(fresh.length > 12 ? [`- 另有 ${fresh.length - 12} 条`] : []),
      "", "打开提议看改动前后的差异，再采纳或不采纳。"].join("\n"),
    link: profileChangeLink(fresh.map((p) => p.id)), urgency: "later",
  } });
  return { quiet: !!reason, summary };
}

/** Queue a review of one profile (the page's button, or the nightly pass). */
export async function scheduleProfileReview(app: App, target: string) {
  const lane = `profile-review:${target}`;
  const { userId } = await hostAccount(app);
  const queued = await seqFind(await runsInLane(app, lane), async r => await runUser(app, r.id) === userId && await canReadRun(app, userId, r.id));
  if (queued) return queued;
  return createRun(app, { kind: "profile-review", userId, spaceId: personalSpaceId(userId), title: `复盘 ${target}`, lane, input: { target } });
}

/**
 * Nightly: profiles with at least three runs since their last review (and an owner reaction
 * or a failure among them) get one; at most three a night.
 */
export async function nightlyProfileReviews(app: App) {
  if (!moduleEnabled("profiles")) return 0;
  const names = [...listAgentSpecs(app).map((s) => s.name), ...listRoleStates(app).map((r) => r.name).filter((n) => ROLE_RUNS[n])];
  const reader = await profileReader(app);
  const feedback = runFeedbackHandlers();
  let queued = 0;
  for (const name of names) {
    if (queued >= 3) break;
    const since = (await one<{ value: string }>(app.db, "select value from kv where key = ?", `profile_review_at:${name}`))?.value ?? new Date(Date.now() - 14 * 86400_000).toISOString();
    const runs = await recentRuns(app, name, since, reader, 30);
    if (runs.length < 3) continue;
    if (!await seqSome(runs, async (r) => r.status === "failed" || (await ownerAfter(app, r, reader)).length || r.corrected ||
      await seqSome(feedback, async (handler) => (await handler.ofRun(app, r.id)).some((x) => x.actor_kind === "owner" && (x.polarity === "negative" || x.polarity === "positive"))))) continue;
    await scheduleProfileReview(app, name);
    queued++;
  }
  return queued;
}

export async function scheduleRoleMerge(app: App, role: string) {
  if (!moduleEnabled("profiles")) throw new HttpError(409, "档案复盘已关闭，有冲突的合并要打开后再做");
  const { userId } = await hostAccount(app);
  return createRun(app, { kind: "role-merge", userId, spaceId: personalSpaceId(userId), title: `合并内置角色 ${role} 的源码更新`, lane: `role-merge:${role}`, input: { role } });
}

/**
 * Merge a customized built-in role with a changed source when `git merge-file` left conflicts:
 * the model reads the owner's copy, the source it was copied from and the new source, and
 * writes the merged file. Checked like any role edit before it is saved.
 */
export async function runRoleMerge(ctx: RunContext) {
  const userId = await privateProfileUser(ctx.app, ctx.run.id);
  const { role } = ctx.run.input as { role: string };
  const first = mergeRole(ctx.app, role);
  if (!first.conflicts) return { summary: `${role} 已自动合并源码更新，没有冲突` };
  ctx.event("status", { text: `${first.conflicts} 处冲突，交给模型合并` });
  const prompt = [
    `omem 的内置角色 ${role} 被本人自定义过，之后 omem 更新了这个角色的源码。下面是 git 三方合并的结果，冲突处用 <<<<<<< 自定义 / ||||||| 原版本 / ======= / >>>>>>> 新源码 标出（没有冲突的地方已经合并好）。`,
    "",
    "合并原则：本人有意改动的内容（措辞、偏好、增加的要求）保留；源码新增的能力和规则采用；源码删掉或改写的段落，本人没有改过的就按源码，不要把旧写法和新写法并排留着；两边都改了同一处时把两边的意思合成一段，矛盾时以本人的为准。frontmatter 已经按字段合并好，原样保留，不要改。",
    "",
    "只输出合并后的完整文件内容，从 --- 开始，不要解释，不要代码块围栏，不能留下任何冲突标记。",
    "",
    "## 合并结果（含冲突）",
    "",
    first.text!,
    "",
    "## 参考：本人的自定义版本",
    "",
    roleOverrideText(ctx.app, role) ?? "",
    "",
    "## 参考：新源码",
    "",
    roleSourceText(role),
  ].join("\n");
  const out = await askModel(ctx.app, prompt, { task: "role-merge", userId, timeoutMs: 10 * 60_000, signal: ctx.signal });
  if (!out) throw new Error("模型没有给出合并结果；可以在 Agent 页手动编辑，或恢复源码版本");
  const text = out.replace(/^```[a-z]*\n?/i, "").replace(/\n?```\s*$/, "").trim();
  resolveRoleMerge(ctx.app, role, `${text}\n`, "agent");
  await notify(ctx.app, { userId, runId: ctx.run.id, title: `内置角色 ${role} 已合并源码更新`, body: `有 ${first.conflicts} 处冲突由模型合并，请在 Agent 页核对（知识库 Git 里有合并前的版本）。`, link: `#/agents?tab=agents&name=${role}`, urgency: "later" });
  return { summary: `${first.conflicts} 处冲突已由模型合并`, merged: true };
}
