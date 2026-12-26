import type { App } from "../../core/app.ts";
import { one, setKv, withinTx } from "../../core/db.ts";
import { zonedParts } from "../../core/util.ts";
import { recordModelSend } from "../agent/ai/model-sends.ts";
import { hostAccount } from "../identity/space-jobs.ts";

export async function sharedLadder(app: App, userId: string) {
  return app.config.firstLook.ladder === "shared" && userId === (await hostAccount(app)).userId;
}

type Usage = { day: string; quick: number; deep: number };
async function usage(app: App, userId: string): Promise<Usage> {
  const day = zonedParts(Date.now(), app.config.timezone).date;
  const row = await one<{ value: string }>(app.db, "select value from kv where key=?", `ladder_usage:${userId}`);
  const saved: Usage | undefined = row && JSON.parse(row.value);
  return saved?.day === day ? saved : { day, quick: 0, deep: 0 };
}

export async function ladderToday(app: App, userId: string) {
  const { quick, deep } = await usage(app, userId);
  const { perDay } = app.config.firstLook;
  return { quick: { used: quick, limit: perDay.quick }, deep: { used: deep, limit: perDay.deep } };
}

// 关注和持续跟进走 ask，规则和有人找你走 agent。被挡在入口时还没选后端。
const tasks = { quick: "first-look:first-look", deep: "agent:assistant", batch: "ask:assistant", triage: "triage" };

export async function noteLadderHeld(app: App, userId: string, kind: keyof typeof tasks) {
  if (!await sharedLadder(app, userId)) return;
  await recordModelSend(app, { site: kind === "triage" ? "decision" : "agent", task: tasks[kind], provider: "", model: "", at: Date.now() }, "held");
}

/** 一次快看或一轮深查占一次。入口的份额先用完时，总数留给其他入口。 */
export async function takeLadder(app: App, userId: string, kind: "quick" | "deep" | "batch", withinShare = true) {
  if (!await sharedLadder(app, userId)) return withinShare;
  const level = kind === "batch" ? "deep" : kind;
  const limit = app.config.firstLook.perDay[level];
  return withinTx(app.db, async () => {
    const counts = await usage(app, userId);
    if (!withinShare || (limit !== null && counts[level] >= limit)) {
      await noteLadderHeld(app, userId, kind);
      return false;
    }
    counts[level]++;
    await setKv(app.db, `ladder_usage:${userId}`, JSON.stringify(counts));
    return true;
  });
}
