import type { RunRow } from "./replay.ts";
import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { OWNER } from "../../core/users.ts";
import { HttpError, json, localStamp, truncate } from "../../core/util.ts";
import { canAccessRun, runAudience } from "../../kernel/identity/permissions.ts";
import { runSubjects, runUser } from "../../kernel/identity/run-subjects.ts";

export type HistoryRow = RunRow & { user_id: string | null; beneficiary_id: string | null };

type Example = Pick<HistoryRow, "id" | "user_id" | "beneficiary_id">;

/** 一批候选共用当前可读范围。自己的旧问答也可能读过现在无权查看的空间。 */
export async function exampleReader(app: App, userId: string) {
  const viewer = await runAudience(app, userId);
  return async (row: Example) => {
    if ((row.user_id ?? await runUser(app, row.id)) !== userId || (row.beneficiary_id ?? userId) !== userId) return false;
    return !viewer || await canAccessRun(app, userId, row.id, "runs.view", viewer);
  };
}

export async function ownsExample(app: App, row: Example, userId: string) {
  return (await exampleReader(app, userId))(row);
}

export async function exampleRun(app: App, id: string, userId: string) {
  const row = await one<HistoryRow>(app.db, "select * from runs where id=?", id);
  if (!row || !await ownsExample(app, row, userId)) throw new HttpError(404, `没有这次运行：${id}`);
  return row;
}

// Replay uses private recall and the evaluation can retry recorded reads with the instance login.
export function privateStudyUser(userId: string) {
  if (userId !== OWNER) throw new HttpError(403, "只有本人可以使用本人的复盘和评测");
  return userId;
}

export async function studyRunUser(app: App, id: string) {
  const userId = privateStudyUser(await runUser(app, id));
  if ((await runSubjects(app, id)).beneficiaryId !== userId) throw new HttpError(403, "运行受益人与复盘或评测不匹配");
  return userId;
}

export type HistoryMessage = { role: string; text: string; meta: string; created_at: string };

/** A saved suggestion can outlive the job. Check the original and both answers again before writing. */
export async function replayEvidence(app: App, row: {
  task_run_id: string | null; base_run_id: string; baseline_run_id: string | null; arm_run_id: string | null;
}, userId: string) {
  const base = await exampleRun(app, row.base_run_id, userId);
  for (const id of [row.task_run_id, row.baseline_run_id]) if (id) await exampleRun(app, id, userId);
  return { base, arm: row.arm_run_id ? await exampleRun(app, row.arm_run_id, userId) : undefined };
}

/** Stop before another person's turn, including its attachments. Keep earlier context only within that boundary. */
export async function precedingMessages(app: App, conversation: string, asOf: string, turns: number, userId: string | undefined,
  speaker: (m: HistoryMessage) => string | Promise<string>, textOf: (m: HistoryMessage) => string | Promise<string>) {
  const rows = await all<HistoryMessage & { run_id: string | null; user_id: string | null; beneficiary_id: string | null }>(app.db,
    `select m.role,m.text,m.meta,m.created_at,m.run_id,r.user_id,r.beneficiary_id from messages m left join runs r on r.id=m.run_id
      where m.conversation_id=? and m.created_at<? and json_extract(m.meta,'$.command') is null order by m.created_at desc,m.rowid desc limit ?`,
    conversation, asOf, turns * 2);
  const readable = userId && rows.length ? await exampleReader(app, userId) : undefined;
  const context: string[] = [];
  let left = 32_000;
  for (const m of rows) {
    const sender = json<{ userId?: string }>(m.meta, {}).userId;
    if (readable && ((sender && sender !== userId) || (m.run_id && !await readable({ ...m, id: m.run_id })))) break;
    const label = `${await speaker(m)}（${localStamp(m.created_at, app.config.timezone)}）：`;
    if (left <= label.length + 1) break;
    context.unshift(label + truncate(await textOf(m), left - label.length - 1));
    left -= context[0].length + 1;
  }
  return context.join("\n");
}
