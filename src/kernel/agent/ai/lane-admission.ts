import type { App } from "../../../core/app.ts";
import type { AgentProfile } from "../../../core/config.ts";
import { one } from "../../../core/db.ts";
import { zonedParts, zoneMidnight } from "../../../core/util.ts";
import { DecisionBudgetHeld } from "../../asks/decision.ts";
import { applyVerdicts, openAlerts } from "../../base/diagnostics/health.ts";
import { modelTask } from "../../modules/host.ts";
import { ResumeAfterSendBudget } from "../run/runs.ts";
import { recordModelSend, type Send } from "./model-sends.ts";

type Lane = "P1" | "P2" | "P3";
type Count = { day: string; sends: number; held: number };
const counts = new WeakMap<App, Partial<Record<Lane, Count>>>();

async function budgetAlert(app: App, lane: Lane, count: Count, perDay?: number) {
  const kind = "send-budget";
  const lanes = (await openAlerts(app))[kind]?.lanes ?? {};
  if (perDay !== undefined) {
    lanes[lane] = { day: count.day, perDay, held: count.held };
  } else {
    if (!lanes[lane] || lanes[lane].day === count.day) return;
    delete lanes[lane];
  }
  const body = Object.entries(lanes).map(([name, v]) =>
    `${name} 每日上限 ${v.perDay} 次，${v.day === count.day ? "今天" : v.day}拦下了 ${v.held} 次。可在 agents.capacity.lanes.${name}.perDay 调整。`
  ).join("\n");
  await applyVerdicts(app, [{ kind, bad: !!body, title: "后台模型请求到了今天的上限", body, lanes }], 1);
}

/** 等到真正要发时才占一次。并发请求不能等上一条返回、写完用量才计数。 */
async function admitModelSend(app: App, send: Send & { at: number }): Promise<number | undefined> {
  const task = modelTask(send.task);
  const lane = task?.lane;
  if (!lane || lane === "P0") return;
  const limit = app.config.agents.capacity.lanes?.[lane];
  const day = zonedParts(send.at, app.config.timezone).date;
  let current = counts.get(app);
  if (!current) counts.set(app, current = {});
  let count = current[lane];
  if (count?.day !== day) {
    const totals = (await one<{ sends: number; held: number }>(app.db, `select
      coalesce(sum(case when outcome <> 'held' then sends else 0 end),0) as sends,
      coalesce(sum(case when outcome = 'held' then sends else 0 end),0) as held
      from model_sends where day=? and lane=?`, day, lane))!;
    // Another send may have counted from the same total meanwhile.
    count = current[lane];
    if (count?.day !== day) current[lane] = count = { day, ...totals };
  }
  if (!limit || count.sends < limit.perDay) {
    if (count.sends++ === 0 && !task.replayOf) await budgetAlert(app, lane, count);
    return;
  }
  count.held++;
  await recordModelSend(app, send, "held");
  if (!task.replayOf) await budgetAlert(app, lane, count, limit.perDay);
  const tomorrow = new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10);
  return zoneMidnight(tomorrow, app.config.timezone).getTime();
}

export class SendBudgetHeld extends Error {
  readonly until: number;
  constructor(until: number) { super("今天这一档的模型请求到上限了"); this.until = until; }
}

export async function startAgentSend(app: App, site: "agent" | "oneoff", task: string, profile: AgentProfile) {
  const attempt = { provider: profile.id, model: profile.model ?? "", at: Date.now() };
  const until = await admitModelSend(app, { site, task, ...attempt });
  if (until) throw new ResumeAfterSendBudget(until);
  return attempt;
}

export async function startHttpSend(app: App, target: Send, send: (at: number) => Promise<Response>) {
  const at = Date.now();
  const until = await admitModelSend(app, { ...target, at });
  if (!until) return send(at);
  // Thrown, not answered with a made-up 429: the per-minute queue would take that for the provider's and retry.
  throw target.site === "decision" ? new DecisionBudgetHeld(until) : new SendBudgetHeld(until);
}
