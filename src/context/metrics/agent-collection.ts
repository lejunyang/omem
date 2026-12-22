import type { App } from "../../core/app.ts";
import { one, run } from "../../core/db.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { personalSpaceId } from "../../core/users.ts";
import { HttpError, sha256 } from "../../core/util.ts";
import { runReadScope, runSubjects, runUser } from "../../kernel/identity/run-subjects.ts";
import { spaceJobUser } from "../../kernel/identity/space-jobs.ts";
import type { Run } from "../../kernel/agent/run/runs.ts";
import type { Metric } from "./metrics.ts";

/** Older metrics have only the defining run, or just the space. Never reassign a lost account. */
export function metricAccount(app: App, m: Metric) {
  if (m.providerId) return m.providerUserId;
  if (m.collectorUserId) return m.collectorUserId;
  if (m.definedRun) {
    if (!one(app.db, "select 1 from runs where id=?", m.definedRun)) return null;
    return runSubjects(app, m.definedRun).beneficiaryId;
  }
  return spaceJobUser(app, m.spaceId);
}

const binding = (ms: Metric[]) => sha256(JSON.stringify(ms.map(m => [m.id, m.spaceId, m.name, m.query, m.source, m.unit])));
const spacesFor = (space: string, userId: string) => [...new Set([space, personalSpaceId(userId)])];
type Lookup = (app: App, id: string) => Metric | null;

/** The saved prompt contains the queries themselves. Check each binding before the assistant sees it. */
export function collectionScope(app: App, job: Run, lookup: Lookup) {
  const userId = runUser(app, job.id);
  const space = one<{ space_id: string | null }>(app.db, "select space_id from runs where id=?", job.id)?.space_id;
  const ids = job.input.metricCollect;
  const scope = job.input.assistantScope as { userId?: string; spaces?: string[]; readScope?: string[] } | undefined;
  if (!space || space !== job.spaceId || !Array.isArray(ids) || !ids.length || scope?.userId !== userId || !can(app, userId, "metrics.edit", space))
    throw new HttpError(403, "指标采集账号或空间权限已变化");
  const allowed = runReadScope(app, job.id, spacesFor(space, userId));
  if (!scope.spaces?.includes(space) || scope.spaces.some(id => !allowed.includes(id)) ||
      (scope.readScope && !scope.readScope.includes(space)))
    throw new HttpError(403, "指标采集范围已变化");
  const ms = ids.map(id => {
    const m = lookup(app, id);
    if (!m || m.id !== id || m.spaceId !== space || m.providerId || m.schedule === "none" ||
        !["active", "proposed"].includes(m.status) || metricAccount(app, m) !== userId)
      throw new HttpError(403, "指标已更换空间、采集人或采集方式");
    return m;
  });
  if (job.input.metricBinding && binding(ms) !== job.input.metricBinding) throw new HttpError(409, "指标查法已变化，等下次重新采集");
  return allowed.filter(id => (scope.readScope ?? scope.spaces!).includes(id));
}

const COLLECT_PER_DAY = 40;
export async function queueAgentMetrics(app: App, metrics: Metric[], at: number, lookup: Lookup) {
  if (!metrics.length) return [];
  const { createRun, runsInLane } = await import("../../kernel/agent/run/runs.ts");
  const start = new Date(at);
  start.setHours(0, 0, 0, 0);
  const today = one<{ n: number }>(app.db, "select count(*) n from runs where kind = 'agent' and json_extract(input, '$.metricCollect') is not null and created_at >= ?", start.toISOString())?.n ?? 0;
  if (today >= COLLECT_PER_DAY) return [];
  const created: string[] = [];
  const batches = new Map<string, { space: string; userId: string; ms: Metric[] }>();
  for (const old of metrics) {
    const m = lookup(app, old.id);
    if (!m || m.updatedAt !== old.updatedAt || m.providerId) continue;
    const userId = metricAccount(app, m);
    const space = m.spaceId;
    if (!userId || !can(app, userId, "metrics.edit", space)) continue;
    const key = JSON.stringify([space, userId]);
    const batch = batches.get(key);
    if (batch) batch.ms.push(m);
    else batches.set(key, { space, userId, ms: [m] });
  }
  for (const { space, userId, ms } of batches.values()) {
    if (today + created.length >= COLLECT_PER_DAY) break;
    const lane = `metric-collect:${space}:${userId}`;
    if (runsInLane(app, lane).length) continue;
    const spaces = spacesFor(space, userId);
    const task = [
      "# 按时取指标",
      "",
      "下面这些指标到了采集时间。按每个指标的查法（用对应的技能或命令）取到最新的值，用 `metric_record` 记下（带时间；分维度的每个维度一条，dims 写清）。只读查询，不改任何系统。",
      "取不到的写清卡在哪（权限、登录、查法过时），本人需要处理的用 notify 说一次；查法明显过时的用 `metric_define` 改正它的 query。",
      "标着“待确认”的是 AI 提议、本人还没定的指标：照样取数，让本人决定时有真实的数；不要为它们通知本人。",
      "这一轮不用回答本人，取完调用 stay_quiet。",
      "",
      ...ms.map((m) => `- ${m.id}「${m.name}」${m.status === "proposed" ? "（待确认）" : ""}（${m.unit || "无单位"}）：来源 ${m.source || "（没写）"}；查法：${m.query}${m.lastAt ? `；上次 ${m.lastAt.slice(0, 16).replace("T", " ")}` : "；第一次取"}`),
    ].join("\n");
    const r = createRun(app, {
      kind: "agent",
      spaceId: space,
      lane,
      title: `取指标：${ms.map((m) => m.name).join("、").slice(0, 60)}`,
      userId,
      input: {
        spec: "assistant",
        task,
        spaces,
        metricBinding: binding(ms),
        metricCollect: ms.map((m) => m.id),
        assistantScope: { spaces, readScope: spaces, userId, denyTools: ["delegate_code", "review_branch", "continue_code_run", "settle_code_task", "apply_code_run", "code_git_action", "code_ci", "save_rule", "set_chat_watch", "lark_send", "lark_card", "request_command_approval", "lark_write", "lark_invite", "lark_chat_create", "lark_chat_manage", "run_agent", "upsert_item"], lark: { chats: [], draft: true } },
      },
    });
    created.push(r.id);
    // The round is on its way: recorded or not, the next one waits a full period, as after a provider's
    // attempt. A metric the agent cannot read yet (no permission, a definition still missing) was asked for
    // again on every tick until the day's cap.
    const queued = new Date(at).toISOString();
    for (const m of ms) run(app.db, "update metrics set settings=json_patch(settings,?), updated_at=? where id=?", JSON.stringify({ lastAttemptAt: queued }), queued, m.id);
  }
  return created;
}
