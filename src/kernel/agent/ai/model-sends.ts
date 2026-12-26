import type { App } from "../../../core/app.ts";
import { all, run } from "../../../core/db.ts";
import { zonedParts } from "../../../core/util.ts";
import { modelTask } from "../../modules/host.ts";
import type { ModelTask } from "../../modules/manifest.ts";

export type Send = { site: "decision" | "oneoff" | "agent"; task: string; provider: string; model: string };
type Outcome = "ok" | "failed" | "refused" | "held";
type Lane = NonNullable<ModelTask["lane"]> | "";
type Totals = { sends: number; tokens_in: number; tokens_out: number };

export async function recordModelSend(app: App, send: Send & { at: number }, outcome: Outcome, counts?: { input?: number; output?: number }) {
  const day = zonedParts(send.at, app.config.timezone).date;
  const lane = modelTask(send.task)?.lane ?? "";
  await run(app.db, `insert into model_sends(day,site,task,lane,provider,model,outcome,sends,tokens_in,tokens_out)
    values(?,?,?,?,?,?,?,1,?,?)
    on conflict(day,site,task,lane,provider,model,outcome) do update set
      sends=model_sends.sends+1, tokens_in=model_sends.tokens_in+excluded.tokens_in,
      tokens_out=model_sends.tokens_out+excluded.tokens_out`,
  day, send.site, send.task, lane, send.provider, send.model, outcome, counts?.input ?? 0, counts?.output ?? 0);
}

export async function modelSendRows(app: App, from: string, to: string) {
  return all<Send & Totals & { day: string; lane: Lane; outcome: Outcome }>(app.db,
    `select day,site,task,lane,provider,model,outcome,sends,tokens_in,tokens_out from model_sends
     where day between ? and ? order by day desc, site, task, lane, provider, model, outcome`, from, to);
}

export async function modelSendStats(app: App, days: number) {
  const today = zonedParts(Date.now(), app.config.timezone).date;
  const first = new Date(Date.parse(today) - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  const daily = await modelSendRows(app, first, today);
  // 三份小计共用同一批明细。按任务展示当前登记，按通道统计发送时的值。
  const sites = new Map<Send["site"], Totals>();
  const tasks = new Map<string, Totals>();
  const lanes = new Map<Lane, Totals & { held: number }>();
  const empty = { sends: 0, tokens_in: 0, tokens_out: 0 };
  for (const row of daily) {
    const lane = lanes.get(row.lane) ?? { ...empty, held: 0 };
    lanes.set(row.lane, lane);
    if (row.outcome === "held") {
      lane.held += row.sends;
      continue;
    }
    const site = sites.get(row.site) ?? { ...empty };
    const task = tasks.get(row.task) ?? { ...empty };
    sites.set(row.site, site);
    tasks.set(row.task, task);
    for (const sum of [site, task, lane]) {
      sum.sends += row.sends;
      sum.tokens_in += row.tokens_in;
      sum.tokens_out += row.tokens_out;
    }
  }
  const bySite = Array.from(sites, ([site, sum]) => ({ site, ...sum }));
  const byTask = Array.from(tasks, ([task, sum]) => {
    const current = modelTask(task);
    return { task, label: current?.label ?? task, lane: current?.lane ?? "", ...sum };
  });
  const byLane = Array.from(lanes, ([lane, sum]) => ({
    lane, ...sum, perDay: lane && lane !== "P0" ? app.config.agents.capacity.lanes?.[lane]?.perDay ?? null : null,
  }));
  return { daily, bySite, byTask, byLane };
}
