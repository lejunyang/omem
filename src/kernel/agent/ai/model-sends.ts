import type { App } from "../../../core/app.ts";
import { all, run } from "../../../core/db.ts";
import { zonedParts } from "../../../core/util.ts";
import { modelTask } from "../../modules/host.ts";

type Send = { site: "decision" | "oneoff" | "agent"; task: string; provider: string; model: string };
type Outcome = "ok" | "failed" | "refused";
type Totals = { sends: number; tokens_in: number; tokens_out: number };

export function recordModelSend(app: App, send: Send & { at: number }, outcome: Outcome, counts?: { input?: number; output?: number }) {
  const day = zonedParts(send.at, app.config.timezone).date;
  const lane = modelTask(send.task)?.lane ?? "";
  run(app.db, `insert into model_sends(day,site,task,lane,provider,model,outcome,sends,tokens_in,tokens_out)
    values(?,?,?,?,?,?,?,1,?,?)
    on conflict(day,site,task,lane,provider,model,outcome) do update set
      sends=model_sends.sends+1, tokens_in=model_sends.tokens_in+excluded.tokens_in,
      tokens_out=model_sends.tokens_out+excluded.tokens_out`,
  day, send.site, send.task, lane, send.provider, send.model, outcome, counts?.input ?? 0, counts?.output ?? 0);
}

export function modelSendRows(app: App, from: string, to: string) {
  return all<Send & Totals & { day: string; lane: string; outcome: Outcome }>(app.db,
    `select day,site,task,lane,provider,model,outcome,sends,tokens_in,tokens_out from model_sends
     where day between ? and ? order by day desc, site, task, lane, provider, model, outcome`, from, to);
}

export function modelSendStats(app: App, days: number) {
  const today = zonedParts(Date.now(), app.config.timezone).date;
  const first = new Date(Date.parse(today) - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  const daily = modelSendRows(app, first, today);
  // 三份小计共用同一批明细。按任务展示当前登记，按通道统计发送时的值。
  function subtotal(key: "site" | "task" | "lane") {
    const totals = new Map<string, Totals>();
    for (const row of daily) {
      const sum = totals.get(row[key]) ?? { sends: 0, tokens_in: 0, tokens_out: 0 };
      sum.sends += row.sends;
      sum.tokens_in += row.tokens_in;
      sum.tokens_out += row.tokens_out;
      totals.set(row[key], sum);
    }
    return Array.from(totals, ([name, sum]) => {
      if (key !== "task") return { [key]: name, ...sum };
      const task = modelTask(name);
      return { task: name, label: task?.label ?? name, lane: task?.lane ?? "", ...sum };
    });
  }
  return { daily, bySite: subtotal("site"), byTask: subtotal("task"), byLane: subtotal("lane") };
}
