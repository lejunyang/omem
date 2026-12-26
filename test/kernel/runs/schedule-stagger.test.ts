import { describe, expect, it } from "vitest";
import { Cron } from "croner";
import { one, run } from "../../../src/core/db.ts";
import { ensureDefaultSchedules, listSchedules } from "../../../src/kernel/runs/scheduler.ts";
import { cronText } from "../../../web/src/modules/runs/lib/cron-text.ts";
import { testApp } from "../../helpers.ts";

describe("built-in schedules start off the hour", () => {
  it("a new library gets the staggered crons", async () => {
    const app = await testApp();
    await ensureDefaultSchedules(app);
    const by = Object.fromEntries((await listSchedules(app)).map((s) => [s.id, s.cron]));
    expect(by).toMatchObject({
      digest: "1-59/10 * * * *",
      "lark-readers": "3-59/10 * * * *",
      "lark-poll": "6-59/10 * * * *",
      "item-provider-sync": "8-59/10 * * * *",
      heartbeat: "2-59/15 * * * *",
      learn: "12-59/15 * * * *",
      "platform-sync": "10-59/20 * * * *",
      "peer-backup": "15-59/20 * * * *",
      activity: "22-59/30 * * * *",
      "review-thread-sync": "4-59/5 * * * *",
      "repo-sync": "5 * * * *",
      // Times that mean something stay.
      "weekly-report": "0 17 * * 5",
      "holiday-refresh": "0 1 * * *",
    });
  });

  it("preserves stored crons even when they match an old default", async () => {
    const app = await testApp();
    await ensureDefaultSchedules(app);
    await run(app.db, "update schedules set cron = '*/10 * * * *', enabled = 0, last_run_at = '2026-12-01T00:00:00.000Z' where id = 'digest'");
    await run(app.db, "update schedules set cron = '0 * * * *' where id = 'repo-sync'");
    await run(app.db, "update schedules set cron = '*/7 * * * *' where id = 'lark-readers'");
    await run(app.db, "update schedules set cron = '*/15 * * * *' where id = 'heartbeat'");
    await run(app.db, "update schedules set cron = '0 */2 * * *' where id = 'activity'");
    await ensureDefaultSchedules(app);
    const row = async (id: string) => (await one<{ cron: string; enabled: number; last_run_at: string | null }>(app.db, "select cron, enabled, last_run_at from schedules where id = ?", id))!;
    expect(await row("digest")).toEqual({ cron: "*/10 * * * *", enabled: 0, last_run_at: "2026-12-01T00:00:00.000Z" });
    expect((await row("repo-sync")).cron).toBe("0 * * * *");
    expect((await row("heartbeat")).cron).toBe("*/15 * * * *");
    expect((await row("lark-readers")).cron).toBe("*/7 * * * *");
    expect((await row("activity")).cron).toBe("0 */2 * * *");
    // Running it again changes nothing.
    await ensureDefaultSchedules(app);
    expect((await row("digest")).cron).toBe("*/10 * * * *");
  });

  it("the crons parse, fire at the expected minutes, and the hour no longer starts with a pile-up", async () => {
    const app = await testApp();
    await ensureDefaultSchedules(app);
    const from = new Date("2026-12-09T10:00:00Z");
    const minutes = (cron: string, n: number) => new Cron(cron, { paused: true, timezone: "UTC" }).nextRuns(n, from).map((d) => d.getUTCMinutes());
    expect(minutes("1-59/10 * * * *", 7)).toEqual([1, 11, 21, 31, 41, 51, 1]);
    expect(minutes("4-59/5 * * * *", 13)).toEqual([4, 9, 14, 19, 24, 29, 34, 39, 44, 49, 54, 59, 4]);
    expect(minutes("22-59/30 * * * *", 3)).toEqual([22, 52, 22]);
    expect(minutes("15-59/20 * * * *", 4)).toEqual([15, 35, 55, 15]);
    // Every task that runs at least hourly: none on the hour, at most two in any one minute.
    const load = new Map<number, string[]>();
    for (const s of await listSchedules(app)) {
      expect(() => new Cron(s.cron, { paused: true, timezone: "UTC" })).not.toThrow();
      if (s.cron.split(" ")[1] !== "*") continue;
      for (const m of new Set(minutes(s.cron, 60))) load.set(m, [...(load.get(m) ?? []), s.id]);
    }
    expect(load.get(0)).toBeUndefined();
    for (const [m, ids] of load) expect(ids.length, `minute ${m}: ${ids.join(", ")}`).toBeLessThanOrEqual(2);
  });

  it("the settings list still reads a staggered cron as every N minutes", () => {
    expect(cronText("3-59/10 * * * *")).toBe("每 10 分钟");
    expect(cronText("*/10 * * * *")).toBe("每 10 分钟");
    expect(cronText("5 * * * *")).toBe("每小时第 5 分");
    // An offset as large as the step skips part of the hour: shown as written.
    expect(cronText("30-59/10 * * * *")).toBe("30-59/10 * * * *");
  });
});
