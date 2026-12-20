import type { App } from "../../core/app.ts";
import { one, setKv, withinTx } from "../../core/db.ts";
import { zonedParts } from "../../core/util.ts";
import { recordModelSend } from "../agent/ai/model-sends.ts";
import { hostAccount } from "../identity/space-jobs.ts";

export function sharedLadder(app: App, userId: string) {
  return app.config.firstLook.ladder === "shared" && userId === hostAccount(app).userId;
}

type Usage = { day: string; quick: number; deep: number };
function usage(app: App, userId: string): Usage {
  const day = zonedParts(Date.now(), app.config.timezone).date;
  const row = one<{ value: string }>(app.db, "select value from kv where key=?", `ladder_usage:${userId}`);
  const saved: Usage | undefined = row && JSON.parse(row.value);
  return saved?.day === day ? saved : { day, quick: 0, deep: 0 };
}

export function ladderToday(app: App, userId: string) {
  const { quick, deep } = usage(app, userId);
  const { perDay } = app.config.firstLook;
  return { quick: { used: quick, limit: perDay.quick }, deep: { used: deep, limit: perDay.deep } };
}

// 关注和持续跟进走 ask，规则和有人找你走 agent。被挡在入口时还没选后端。
const tasks = { quick: "first-look:first-look", deep: "agent:assistant", batch: "ask:assistant", triage: "triage" };

export function noteLadderHeld(app: App, userId: string, kind: keyof typeof tasks) {
  if (!sharedLadder(app, userId)) return;
  recordModelSend(app, { site: kind === "triage" ? "decision" : "agent", task: tasks[kind], provider: "", model: "", at: Date.now() }, "held");
}

/** 一次快看或一轮深查占一次。入口的份额先用完时，总数留给其他入口。 */
export function takeLadder(app: App, userId: string, kind: "quick" | "deep" | "batch", withinShare = true) {
  if (!sharedLadder(app, userId)) return withinShare;
  const level = kind === "batch" ? "deep" : kind;
  const limit = app.config.firstLook.perDay[level];
  return withinTx(app.db, () => {
    const counts = usage(app, userId);
    if (!withinShare || (limit !== null && counts[level] >= limit)) {
      noteLadderHeld(app, userId, kind);
      return false;
    }
    counts[level]++;
    setKv(app.db, `ladder_usage:${userId}`, JSON.stringify(counts));
    return true;
  });
}
