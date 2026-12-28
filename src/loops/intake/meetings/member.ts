import type { App } from "../../../core/app.ts";
import { one, withinTx } from "../../../core/db.ts";
import { activeUser, findUser } from "../../../core/users.ts";
import { HttpError, json } from "../../../core/util.ts";
import { routineRunInput } from "../../../context/items/members/member-routine.ts";
import { createRun, getRun, setRunOutput, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { runSpaceLimit, runSubjects, runUser } from "../../../kernel/identity/run-subjects.ts";
import { sourceVisible } from "../../../kernel/identity/visibility.ts";
import { isToolOwner } from "../../../kernel/identity/tools.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { intakeEnabled } from "../enabled.ts";
import { mayListen, memberRunBlock } from "../listen-member.ts";
import { meetingChannel } from "../listen-meetings.ts";
import { answerSettings, answerState, clip, type AnswerPlan } from "../meeting-answers.ts";

type Finding = { point: string; basis: string; answer: string };

/** An attendee may check an already shared transcript. Never join a meeting or fetch it on the host's behalf. */
export async function meetingForMember(app: App, userId: string, sourceId: string) {
  if (!intakeEnabled() || !contextActive("sources") || isToolOwner(userId)) return null;
  const user = await findUser(app, userId);
  if (!activeUser(user) || user.kind !== "person" || user.role === "viewer" || user.role === "observer" ||
      !await mayListen(app, userId) || !await can(app, userId, "ask.send")) return null;
  const source = await one<{ space_id: string }>(app.db, `select s.space_id from sources s join spaces p on p.id=s.space_id
    where s.id=? and s.kind='meeting' and s.deleted_at is null and p.kind not in ('personal','worktree')`, sourceId);
  if (!source || !await can(app, userId, "sources.view", source.space_id) ||
      await sourceVisible(app, userId, sourceId) !== true) return null;
  const row = await meetingChannel()?.attendedMeeting?.(app, userId, sourceId);
  if (!row || row.status !== "listening" || row.ended_at || row.source_id !== sourceId ||
      row.space_id !== source.space_id || answerState(row).paused) return null;
  const plan = json<AnswerPlan>(row.plan ?? "{}", { answer: false });
  if (!plan.proactive || answerSettings(plan).proactiveMax < 1) return null;
  return { meetingId: row.meeting_id, sourceId, spaceId: source.space_id, max: answerSettings(plan).proactiveMax };
}

export async function queueMemberMeeting(app: App, userId: string, sourceId: string) {
  return withinTx(app.db, async () => {
    const t = await meetingForMember(app, userId, sourceId);
    if (!t) throw new HttpError(403, "当前不能查证这场会议，请检查旁听设置、参会身份和材料权限");
    const lane = `meeting-check:${userId}:${sourceId}`;
    const busy = await one<{ id: string }>(app.db, "select id from runs where lane=? and status in ('queued','running')", lane);
    if (busy) return { runId: busy.id };
    const why = await memberRunBlock(app, { userId, kind: "place" });
    if (why) throw new HttpError(403, why);
    const job = await createRun(app, { userId, spaceId: t.spaceId, kind: "intake-meeting-check", lane, title: "查证会议中的问题",
      input: { memberMeeting: sourceId, meeting: { id: t.meetingId, suggest: true }, spaces: [t.spaceId], ...routineRunInput(app, userId) } });
    return { runId: job.id };
  });
}

async function assigned(app: App, id: string, userId: string) {
  const job = await getRun(app, id);
  const source = job.input.memberMeeting;
  const t = typeof source === "string" && await meetingForMember(app, userId, source);
  const scope = await runSpaceLimit(app, id), subjects = await runSubjects(app, id);
  const meeting = job.input.meeting as { id?: string; suggest?: boolean } | undefined;
  const uses = job.input.accountUses, current = routineRunInput(app, userId).accountUses;
  if (!t || job.kind !== "intake-meeting-check" || job.status !== "running" || job.input.routine !== true ||
      meeting?.id !== t.meetingId || !meeting.suggest || job.spaceId !== t.spaceId || scope?.length !== 1 || scope[0] !== t.spaceId ||
      subjects.identityId !== userId || subjects.beneficiaryId !== userId || await runUser(app, id) !== userId ||
      !Array.isArray(uses) || !uses.length || !uses.every(u => current?.includes(u)) ||
      await memberRunBlock(app, { userId, kind: "place" }, { joining: true }))
    throw new HttpError(403, "本轮会议查证已结束，或参会身份、账号和材料权限已变化");
  return { ...t, findings: (job.output.meetingFindings ?? []) as Finding[] };
}

export async function runMemberMeeting(ctx: RunContext) {
  const { app, run } = ctx, userId = await runUser(app, run.id);
  const { sourceId, spaceId } = await assigned(app, run.id, userId);
  const { runRole } = await import("../../../kernel/agent/run/runner.ts");
  const result = await runRole(app, {
    role: "intake-meeting-check", userId, runId: run.id, spaceId, spaces: [spaceId], readScope: [spaceId], signal: ctx.signal,
    requiredTools: ["meeting_suggest"], investigationTools: ["read_source", "search", "meeting_suggest"],
    noExtraMcp: true, fullAccess: false, reuseSession: false,
    task: `查证这场会刚才讨论的问题。会议材料 ${sourceId}。`,
    onEvent: e => ctx.event(e.type, e),
  });
  const { findings } = await assigned(app, run.id, userId);
  return { summary: findings.length ? findings.map(f => [f.point, f.answer, f.basis].join("\n")).join("\n\n") : result.text.trim() };
}

/** A member's notes never go into the host's meeting summary, bot outbox or shared answer budget. */
export async function submitMeetingCheck(app: App, runId: string, userId: string, f: Finding) {
  return withinTx(app.db, async () => {
    const { findings, max } = await assigned(app, runId, userId);
    const point = f.point.trim();
    if (findings.some(v => v.point === point)) return "这一点已经交过了。";
    if (findings.length >= max) return "已到本轮会议查证上限。";
    await setRunOutput(app, runId, { meetingFindings: [...findings, { point, basis: f.basis, answer: clip(f.answer) }] });
    return "已记在本次运行，没有发到会议。";
  });
}
