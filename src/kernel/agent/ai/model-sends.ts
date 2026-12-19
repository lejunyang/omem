import type { App } from "../../../core/app.ts";
import { all, run } from "../../../core/db.ts";
import { zonedParts } from "../../../core/util.ts";

type Send = { site: "decision" | "oneoff" | "agent"; task: string; provider: string; model: string };
type Outcome = "ok" | "failed" | "refused";
type Totals = { sends: number; tokens_in: number; tokens_out: number };

export function recordModelSend(app: App, send: Send & { at: number }, outcome: Outcome, counts?: { input?: number; output?: number }) {
  const day = zonedParts(send.at, app.config.timezone).date;
  run(app.db, `insert into model_sends(day,site,task,provider,model,outcome,sends,tokens_in,tokens_out)
    values(?,?,?,?,?,?,1,?,?)
    on conflict(day,site,task,provider,model,outcome) do update set
      sends=model_sends.sends+1, tokens_in=model_sends.tokens_in+excluded.tokens_in,
      tokens_out=model_sends.tokens_out+excluded.tokens_out`,
  day, send.site, send.task, send.provider, send.model, outcome, counts?.input ?? 0, counts?.output ?? 0);
}

export function modelSendRows(app: App, from: string, to: string) {
  return all<Send & Totals & { day: string; outcome: Outcome }>(app.db,
    `select day,site,task,provider,model,outcome,sends,tokens_in,tokens_out from model_sends
     where day between ? and ? order by day desc, site, task, provider, model, outcome`, from, to);
}

export function modelSendStats(app: App, days: number) {
  const today = zonedParts(Date.now(), app.config.timezone).date;
  const first = new Date(Date.parse(today) - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  const daily = modelSendRows(app, first, today);
  // Both subtotals use the same rows even if a send completes while this request is running.
  function subtotal(key: "site" | "task") {
    const totals = new Map<string, Totals>();
    for (const row of daily) {
      const sum = totals.get(row[key]) ?? { sends: 0, tokens_in: 0, tokens_out: 0 };
      sum.sends += row.sends;
      sum.tokens_in += row.tokens_in;
      sum.tokens_out += row.tokens_out;
      totals.set(row[key], sum);
    }
    return Array.from(totals, ([name, sum]) => ({ [key]: name, ...sum }));
  }
  return { daily, bySite: subtotal("site"), byTask: subtotal("task") };
}
