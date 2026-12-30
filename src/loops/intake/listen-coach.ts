import { seqSome } from "../../core/seq.ts";
import { intakeEnabled, requireIntake } from "./enabled.ts";
import { beforeBehavior, noteBehavior } from "../improve/behavior-changes.ts";
import { situationCases } from "../situations/instances.ts";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { HttpError, now, truncate } from "../../core/util.ts";
import { hostAccount, requireHostAccount } from "../../kernel/identity/space-jobs.ts";
import { personalSpaceId } from "../../core/users.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { getRun } from "../../kernel/agent/runs/read.ts";
import { byHandRunInput } from "../../context/items/members/member-routine.ts";
import { requireListen, requireObservable } from "./listen-member.ts";
import { runReadScope, runUser } from "../../kernel/identity/run-subjects.ts";
import { createRun, type RunContext, runsInLane } from "../../kernel/agent/run/runs.ts";
import { workBase, writeWorkFile } from "../../context/sources/work.ts";
import { casesForMessage, casesText, demoLessonsDir, demoLessonsOf, playbookLocation, playbookOf, playbookPath, type CaseLite } from "./listen-cases.ts";
import { defaultContext, getContext, listContexts, requireContext, saveContext, type ListenContext } from "./listen.ts";
import { briefText } from "./watch-trial.ts";
import { declinedStandards, proposeStandard, tighterScenes } from "./watch-standard.ts";
// The group triage of 关注 kept by several people registers its run kind with the other 关注 jobs (agents/jobs.ts loads this module).
import "./listen-triage.ts";

/**
 * listen-coach: once a 「关注」 has gathered enough cases the owner had a say in (a decision, their own
 * reply, a correction), it files them into scenes and writes the 关注's lessons (a work file, read by the
 * handler, the screening and “someone looks for you”'s triage). A brief that no longer fits, and lessons that
 * would make it answer less, wait as a proposal for the owner (watch-standard.ts).
 */
export const COACH_AFTER = 5;
const COACH_GAP_MS = 12 * 3600_000;
const lane = (id: string) => `listen-coach:${id}`;

/** Cases the owner had a say in, since the last lessons (or all). */
async function freshCases(app: App, c: ListenContext) {
  const cases = (await one<{ n: number }>(app.db, "select count(*) n from reply_samples where context_id = ? and (decision in ('sent','edited','dropped','disliked') or owner_reply is not null or verdict is not null) and max(created_at, coalesce(decided_at, ''), coalesce(owner_reply_at, '')) > ?", c.id, c.playbookAt ?? ""))?.n ?? 0;
  // Problems followed to their end (listen-problems.ts) teach how far to follow: each counts as a case.
  const closed = (await one<{ n: number }>(app.db, "select count(*) n from listen_problems where context_id = ? and state = 'closed' and closed_at > ?", c.id, c.playbookAt ?? ""))?.n ?? 0;
  const ended = c.kind === "situation" ? (await one<{ n: number }>(app.db, "select count(*) n from situation_instances where context_id=? and user_id=? and status='ended' and ended_at>?", c.id, c.userId, c.playbookAt ?? ""))?.n ?? 0 : 0;
  return cases + closed + ended;
}

/** Problems it followed: how many rounds each took, what it waited for, how it ended (the newest first). */
async function problemsMaterial(app: App, c: ListenContext) {
  const rows = await all<{ title: string; state: string; known: string; awaiting: string; done_when: string; conclusion: string; rounds: number; created_at: string; updated_at: string; closed_at: string | null }>(app.db,
    `select title, state, known, awaiting, done_when, conclusion, rounds, created_at, updated_at, closed_at from listen_problems
      where context_id = ? and (state = 'closed' or updated_at < ?) order by coalesce(closed_at, updated_at) desc limit 30`,
    c.id, new Date(Date.now() - 2 * 86400_000).toISOString());
  const hours = (a: string, b: string) => Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 3600_000));
  return rows.map((p) => [
    `- ${p.state === "closed" ? `已结，跟了 ${p.rounds} 轮、${hours(p.created_at, p.closed_at ?? p.updated_at)} 小时` : `还没结（${p.state}），跟了 ${p.rounds} 轮，${hours(p.updated_at, new Date().toISOString())} 小时没有动静`}：${truncate(p.title, 80)}`,
    p.done_when ? `  当时定的“怎样算完”：${truncate(p.done_when, 160)}` : "",
    p.awaiting ? `  在等：${truncate(p.awaiting, 120)}` : "",
    p.conclusion ? `  结论：${truncate(p.conclusion, 200)}` : "",
  ].filter(Boolean).join("\n")).join("\n");
}

// A member's examples and lessons stay with the watch creator. Never learn from the host's inbox.
async function coachAccount(app: App, c: ListenContext, runId?: string) {
  const spaceId = c.spaceId ?? personalSpaceId(c.userId);
  const fileSpace = playbookLocation(c);
  if (runId && await runUser(app, runId) !== c.userId) throw new HttpError(403, "只能整理自己的关注");
  if (c.userId !== (await hostAccount(app)).userId) {
    await requireListen(app, c.userId);
    if (c.kind === "default" || !await can(app, c.userId, "sources.view", spaceId) || !await can(app, c.userId, "sources.edit", fileSpace))
      throw new HttpError(403, "不能整理这个关注的经验");
    await requireObservable(app, c.userId, c.chats);
  }
  if (runId) {
    const runSpace = (await getRun(app, runId)).spaceId;
    const allowed = await runReadScope(app, runId, [spaceId, fileSpace]);
    if ((runSpace !== null && runSpace !== spaceId) || !allowed.includes(spaceId) || !allowed.includes(fileSpace))
      throw new HttpError(403, "关注的空间已变化，不能沿用上一次整理");
  }
  return { userId: c.userId, spaceId, fileSpace };
}

/** Queue listen-coach for a 关注 (by hand, or when it is due). Returns the run, or null when one is waiting. */
export async function queueCoach(app: App, contextId: string) {
  if (!intakeEnabled()) return null;
  const c = await requireContext(app, contextId);
  const { userId, spaceId, fileSpace } = await coachAccount(app, c);
  if (await seqSome(await runsInLane(app, lane(c.id)), async r => r.kind === "listen-coach" && await runUser(app, r.id) === userId && (!r.spaceId || r.spaceId === spaceId))) return null;
  return createRun(app, { kind: "listen-coach", userId, spaceId, lane: lane(c.id), title: `整理关注「${c.name}」的经验`, input: { contextId: c.id, playbookBase: await workBase(app, fileSpace, playbookPath(c)), ...byHandRunInput(app, userId) } });
}

/** Heartbeat: 关注 with enough new cases and no lessons for a while get their coach run. */
export async function coachDue(app: App) {
  if (!intakeEnabled()) return;
  await defaultContext(app);
  let n = 0;
  // The scheduled job uses the local account. Members request their own coaching explicitly.
  for (const c of await listContexts(app, { userId: (await hostAccount(app)).userId })) {
    if (c.status !== "active") continue;
    if (c.playbookAt && Date.now() - Date.parse(c.playbookAt) < COACH_GAP_MS) continue;
    if (await freshCases(app, c) < COACH_AFTER) continue;
    if (await queueCoach(app, c.id)) n++;
  }
  return n;
}

export async function coachTask(app: App, c: ListenContext) {
  const rows = await all<CaseLite>(
    app.db,
    `select id, context_id, chat_id, chat_kind, chat_name, settled_at, asker_id, asker_name, ask, draft, decision, final, reason, owner_reply, verdict, note, scene, checked, created_at
     from reply_samples where context_id = ? and (decision is not null or owner_reply is not null or verdict is not null) order by created_at desc limit 80`,
    c.id,
  );
  const playbook = await playbookOf(app, c, 12000, { demos: false });
  const shown = await demoLessonsOf(app, c, 6000);
  const problems = await problemsMaterial(app, c);
  const situations = c.kind === "situation" ? await situationCases(app, c, 30) : [];
  const declined = await declinedStandards(app, c.id);
  return [
    `# 关注「${c.name}」（${c.id}）`,
    "",
    c.kind === "situation" ? "这是一条持续跟进的规则：一类会反复发生的事，每次命中开一次跟进。整理每次的查证、取舍与如何收尾，不建议在群里回话。" : c.kind === "default" ? "这是内置的“有人找你”：所有私聊和 @ 本人的消息。" : `${c.kind === "item" ? "事情型" : "地方型"}关注，${c.chats.length} 个群。`,
    c.note ? `本人要的：${c.note}` : "",
    briefText(c) || "（还没有关注说明）",
    "",
    `## 现在的经验\n\n${playbook || "（还没有，这是第一次整理）"}`,
    "",
    ...(shown ? [`## 本人演示过的做法（${demoLessonsDir(c)}/ 下的文件，单独保存，宿主会和经验一起给处理的助手看）\n\n${shown}`, ""] : []),
    `## 最近的案例（新的在前，共 ${rows.length} 个；[id] 是案例 id）`,
    "",
    casesText(rows) || "（没有）",
    "",
    ...(problems ? ["## 跟过的问题（助手回完以后接着跟的，新的在前）", "", problems, ""] : []),
    ...(situations.length ? ["## 已收尾的各次跟进", ...situations.map(i => `- ${i.title}（事项 ${i.itemId}）：${truncate(i.summary, 400)}`)] : []),
    ...(declined ? ["## 本人没采纳过的改法（不要再提一样的）", "", declined, ""] : []),
    "按角色说明整理成场景，用 submit_playbook 交完整的新版本；案例不够看出规律就 stay_quiet。",
  ].filter((x) => x !== "").join("\n");
}

export async function runListenCoach(ctx: RunContext) {
  const { runRole } = await import("../../kernel/agent/run/runner.ts");
  const c = await getContext(ctx.app, String(ctx.run.input.contextId));
  if (!c) return { quiet: true, summary: "关注已删除" };
  const { userId, spaceId } = await coachAccount(ctx.app, c, ctx.run.id);
  const r = await runRole(ctx.app, { role: "listen-coach", spaceId, task: await coachTask(ctx.app, c), runId: ctx.run.id, userId, signal: ctx.signal, onEvent: (e) => ctx.event(e.type, e) });
  return { quiet: true, text: r.text };
}

export type Scene = { name: string; when: string; reply: "yes" | "no" | "depends"; check?: string; answer?: string; follow?: string; avoid?: string; cases?: string[] };

function renderScene(s: Scene, cases: Map<string, CaseLite>) {
  const replyWord = { yes: "要回", no: "不回", depends: "看情况" } as const;
  const example = (id: string) => {
    const x = cases.get(id);
    return x ? `[${id}] ${x.asker_name || "有人"}：${truncate(x.ask.replace(/\s+/g, " "), 60)}${x.owner_reply ? ` → 本人：${truncate(x.owner_reply.replace(/\s+/g, " "), 60)}` : x.decision ? ` → ${x.decision}` : ""}` : `[${id}]`;
  };
  return [
    `## ${s.name}`,
    "",
    `- 什么时候：${s.when}`,
    `- 要不要回：${replyWord[s.reply]}`,
    ...(s.check ? [`- 查什么：${s.check}`] : []),
    ...(s.answer ? [`- 怎么回：${s.answer}`] : []),
    ...(s.follow ? [`- 回完怎么跟：${s.follow}`] : []),
    ...(s.avoid ? [`- 别这样：${s.avoid}`] : []),
    ...(s.cases?.length ? [`- 例子：${s.cases.slice(0, 5).map(example).join("；")}`] : []),
  ].join("\n");
}
const render = (c: ListenContext, scenes: string[], notes?: string) => [
  `# 关注「${c.name}」的经验`,
  `listen-coach 按以往的案例整理，${now().slice(0, 10)}。和本人这次的话冲突时以本人为准。`,
  ...(notes ? [notes.trim()] : []),
  ...scenes,
].join("\n\n");

/** listen-coach's hand-in (tool submit_playbook): write the lessons, file the cases; a new brief and lessons that make it answer less are proposed. */
export async function submitPlaybook(app: App, runId: string | null, input: { scenes: Scene[]; case_scenes?: { case: string; scene: string }[]; brief?: { handle: string[]; skip: string[]; valid: string }; notes?: string; change_effect?: string; change_reason?: string }, actor: "agent" | "user" = "agent") {
  requireIntake();
  const contextId = runId ? ((await one<{ c: string | null }>(app.db, "select json_extract(input, '$.contextId') c from runs where id = ? and kind = 'listen-coach'", runId))?.c ?? null) : null;
  if (!runId || !contextId) throw new HttpError(403, "只有整理关注经验的运行可以交经验");
  const c = await requireContext(app, contextId);
  const { fileSpace } = await coachAccount(app, c, runId);
  const ids = [...new Set([...input.scenes.flatMap((s) => s.cases ?? []), ...(input.case_scenes ?? []).map((x) => x.case)])];
  const known = new Map(
    (ids.length ? await all<CaseLite>(app.db, `select * from reply_samples where context_id = ? and id in (${ids.map(() => "?").join(",")})`, c.id, ...ids) : []).map((x) => [x.id, x]),
  );
  const tracking = { app, runId, actor };
  const lessons = { kind: "playbook", id: c.id } as const;
  const beforeLessons = c.userId === (await hostAccount(app)).userId ? await beforeBehavior(tracking, lessons) : undefined;
  const scenes = input.scenes.map((s) => ({ name: s.name, text: renderScene(s, known) }));
  const tighter = await tighterScenes(app, c, scenes), held = new Map(tighter.map((x) => [x.name, x.before]));
  // 让它少回的几段先不写进去：原来有的照原来的留着。
  const text = render(c, scenes.flatMap((x) => held.has(x.name) ? held.get(x.name) ?? [] : [x.text]), input.notes);
  const path = playbookPath(c);
  const base = (await getRun(app, runId)).input.playbookBase;
  const r = await writeWorkFile(app, { base: typeof base === "string" ? base : null, spaceId: fileSpace, path, title: `关注「${c.name}」的经验`, text, runId });
  for (const s of input.scenes) for (const id of s.cases ?? []) if (known.has(id)) await run(app.db, "update reply_samples set scene = ? where id = ?", s.name, id);
  for (const x of input.case_scenes ?? []) if (known.has(x.case)) await run(app.db, "update reply_samples set scene = ? where id = ?", x.scene, x.case);
  await saveContext(app, { id: c.id, kind: c.kind, playbookAt: now(), playbookFile: path });
  // 改判断说明、让它少回的放成提议等本人定；这里的通知只说已经写进去的。
  const brief = c.kind === "default" || c.kind === "situation" ? null : input.brief ?? null;
  const proposed = await proposeStandard(app, c, runId, fileSpace, { brief, scenes: tighter, why: input.change_reason ?? "整理了近期的案例" });
  await noteBehavior(tracking, lessons, c.name, beforeLessons, { change_effect: proposed ? "按近期案例补充了经验：什么时候算、查什么、怎么回。会让它少回少提醒的部分没有直接生效。" : input.change_effect, change_reason: input.change_reason ?? "整理了近期的案例" });
  const unknown = ids.filter((id) => !known.has(id));
  return `已写好 ${path}（${input.scenes.length} 个场景，${r.lines} 行），${known.size} 个案例标了场景。${unknown.length ? `这些 id 不是这个关注的案例，没有标：${unknown.join("、")}。` : ""}${proposed}`;
}

/**
 * The owner's own answers in a 关注's groups are cases too, also where the handler never looked (the
 * screening skipped the batch): a reply or quote of someone else's message, by the owner, since the last
 * pass. A case that already holds the asked message gets the owner's words instead of a new one.
 */
/**
 * The case id of the owner's message `messageId` in 关注 `contextId`: `rs_own_<message>`, or with the
 * 关注 appended when another 关注 holding the same group already took that one.
 */
async function ownCaseId(app: App, messageId: string, contextId: string) {
  const base = `rs_own_${messageId}`;
  const held = await one<{ context_id: string | null }>(app.db, "select context_id from reply_samples where id = ?", base);
  return !held || held.context_id === contextId ? base : `${base}_${contextId}`;
}

/**
 * Learn from history (the owner asks once, e.g. right after making a 关注 for oncall groups): in the given
 * chats — often closed ones the 关注 no longer watches — every answer the owner wrote in the last `days`
 * becomes a case of this 关注, paired with what it answered (the quoted message, else the latest message
 * from someone else shortly before). Read-only towards Feishu; the coach is queued when it found enough.
 */
export async function learnFromHistory(app: App, contextId: string, opts: { chats: string[]; days: number }) {
  requireIntake();
  const c = await requireContext(app, contextId);
  // This historical source is the machine holder's replies, even in a group the member also reads.
  await requireHostAccount(app, c.userId);
  const since = Date.now() - Math.min(Math.max(opts.days, 1), 60) * 86400_000;
  const chats = [...new Set(opts.chats)].slice(0, 300);
  let added = 0, seen = 0;
  for (const chatId of chats) {
    const name = (await one<{ name: string }>(app.db, "select name from lark_cursors where chat_id = ?", chatId))?.name ?? chatId;
    const mine = await all<{ message_id: string; parent_id: string | null; content: string; create_ms: number }>(
      app.db,
      "select message_id, parent_id, content, create_ms from lark_messages where chat_id = ? and create_ms > ? and sender_kind = 'owner' and msg_type in ('text','post') and trim(content) != '' order by create_ms limit 100",
      chatId, since,
    );
    for (const m of mine) {
      seen++;
      type Asked = { message_id: string; sender_name: string; sender_kind: string; content: string };
      const quoted = m.parent_id ? await one<Asked>(app.db, "select message_id, sender_name, sender_kind, content from lark_messages where message_id = ?", m.parent_id) : undefined;
      // Unquoted, it answers the latest thing someone else said shortly before (two hours at most).
      const asked = quoted && quoted.sender_kind !== "owner" && quoted.sender_kind !== "app"
        ? quoted
        : await one<Asked>(app.db, "select message_id, sender_name, sender_kind, content from lark_messages where chat_id = ? and create_ms < ? and create_ms > ? and sender_kind = 'user' and trim(content) != '' order by create_ms desc limit 1", chatId, m.create_ms, m.create_ms - 2 * 3600_000);
      if (!asked) continue;
      const id = await ownCaseId(app, m.message_id, c.id);
      if ((await casesForMessage(app, c.id, asked.message_id, id)).length) continue;
      const at = new Date(m.create_ms).toISOString();
      await run(
        app.db,
        `insert into reply_samples(id,channel,chat_id,chat_kind,chat_name,asker_name,ask,message_ids,last_ms,owner_reply,owner_reply_at,settled_at,created_at,context_id,source,user_id)
         values(?,'lark',?,'group',?,?,?,?,?,?,?,?,?,?,?,?)`,
        id, chatId, name, asked.sender_name, truncate(asked.content, 800), JSON.stringify([asked.message_id]), m.create_ms,
        truncate(m.content, 800), at, at, at, c.id, c.kind === "item" ? "item" : "watch", c.userId,
      );
      added++;
    }
  }
  const coach = added >= COACH_AFTER ? await queueCoach(app, c.id) : null;
  return { chats: chats.length, ownerMessages: seen, added, coachRunId: coach?.id ?? null };
}

export async function collectOwnerReplies(app: App) {
  const key = "listen_owner_replies_ms";
  const from = Number((await one<{ value: string }>(app.db, "select value from kv where key = ?", key))?.value ?? Date.now() - 3600_000);
  let latest = from;
  let through = Infinity;
  let n = 0;
  // The owner's replies teach the owner's 关注 only.
  for (const c of await listContexts(app, { activeOnly: true, userId: (await hostAccount(app)).userId })) {
    if (!c.chats.length) continue;
    type Reply = { message_id: string; chat_id: string; parent_id: string; content: string; create_ms: number };
    const pageSize = 200;
    const replies = (tail?: Reply) => all<Reply>(app.db,
      `select message_id, chat_id, parent_id, content, create_ms from lark_messages
       where sender_kind = 'owner' and parent_id is not null and chat_id in (${c.chats.map(() => "?").join(",")})
         and ${tail ? "create_ms = ? and message_id > ? order by message_id" : "create_ms > ? order by create_ms, message_id limit ?"}`,
      ...c.chats, ...(tail ? [tail.create_ms, tail.message_id] : [from, pageSize]));
    const mine = await replies();
    // 各关注共用时间游标。满一页时收齐最后一毫秒，游标不能越过任何一个关注的页尾。
    if (mine.length === pageSize) {
      const last = mine.at(-1)!;
      through = Math.min(through, last.create_ms);
      mine.push(...await replies(last));
    }
    for (const m of mine) {
      latest = Math.max(latest, m.create_ms);
      const asked = await one<{ sender_name: string; sender_kind: string; content: string }>(app.db, "select sender_name, sender_kind, content from lark_messages where message_id = ?", m.parent_id);
      if (!asked || asked.sender_kind === "owner" || asked.sender_kind === "app") continue;
      const [existing] = await casesForMessage(app, c.id, m.parent_id);
      if (existing) {
        await run(app.db, "update reply_samples set owner_reply = coalesce(owner_reply, ?), owner_reply_at = coalesce(owner_reply_at, ?) where id = ?", truncate(m.content, 800), new Date(m.create_ms).toISOString(), existing.id);
        continue;
      }
      const at = now();
      const name = (await one<{ name: string }>(app.db, "select name from lark_cursors where chat_id = ?", m.chat_id))?.name ?? m.chat_id;
      await run(
        app.db,
        `insert into reply_samples(id,channel,chat_id,chat_kind,chat_name,asker_name,ask,message_ids,last_ms,owner_reply,owner_reply_at,settled_at,created_at,context_id,source,user_id)
         values(?,'lark',?,'group',?,?,?,?,?,?,?,?,?,?,?,?) on conflict(id) do nothing`,
        await ownCaseId(app, m.message_id, c.id), m.chat_id, name, asked.sender_name, truncate(asked.content, 800), JSON.stringify([m.parent_id]), m.create_ms,
        truncate(m.content, 800), new Date(m.create_ms).toISOString(), at, at, c.id, c.kind === "item" ? "item" : "watch", c.userId,
      );
      n++;
    }
  }
  await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", key, String(Math.min(latest, through)));
  return n;
}
