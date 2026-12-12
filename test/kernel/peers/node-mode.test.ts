import { afterAll, describe, expect, it, vi } from "vitest";
import { __testHandlers as handlers, createRun, getRun, startWorker, stopWorker } from "../../../src/kernel/agent/run/runs.ts";
import { run } from "../../../src/core/db.ts";
import { backupOnly, scheduleHeld } from "../../../src/kernel/base/node-mode.ts";
import { catchUpSchedules, nextRuns, registerScheduleKind, upsertSchedule } from "../../../src/kernel/runs/scheduler.ts";
import { testApp } from "../../helpers.ts";

describe("backup-only instance", () => {
  it("holds every schedule but the backup, also when making up missed ones, and shows them with no next time", () => {
    const app = testApp();
    app.config.timezone = "Asia/Shanghai";
    const fired: string[] = [];
    registerScheduleKind("test-node-nightly", (_app, s) => fired.push(s.id));
    registerScheduleKind("peer-backup", (_app, s) => fired.push(s.id));
    upsertSchedule(app, { id: "nightly", kind: "test-node-nightly", cron: "30 3 * * *", enabled: true });
    upsertSchedule(app, { id: "backup", kind: "peer-backup", cron: "30 3 * * *", enabled: true });
    run(app.db, "update schedules set last_run_at = '2026-11-07T19:30:00.800Z' where id in ('nightly','backup')");

    app.config.node.mode = "backup";
    expect(backupOnly(app)).toBe(true);
    expect(scheduleHeld(app, "test-node-nightly")).toBe(true);
    expect(scheduleHeld(app, "peer-backup")).toBe(false);
    expect(catchUpSchedules(app, new Date("2026-11-08T19:35:00Z"))).toEqual(["backup"]);
    expect(fired).toEqual(["backup"]);
    const next = nextRuns(app);
    expect(next.nightly).toBeNull();
    expect(next.backup).toEqual(expect.any(String));

    // Back to a full instance: the held one is made up for at the next look, without a restart.
    app.config.node.mode = "full";
    expect(catchUpSchedules(app, new Date("2026-11-08T19:36:00Z"))).toEqual(["nightly"]);
    expect(nextRuns(app).nightly).toEqual(expect.any(String));
  });

  const saved = new Map([...handlers].filter(([k]) => k === "ask" || k === "skill-organize"));
  afterAll(() => {
    stopWorker();
    for (const k of ["ask", "skill-organize"] as const) {
      const h = saved.get(k);
      if (h) handlers.set(k, h); else handlers.delete(k);
    }
  });

  it("runs what someone starts and leaves background runs queued until the mode is full again", async () => {
    const app = testApp();
    app.config.node.mode = "backup";
    handlers.set("ask", async () => {});
    handlers.set("skill-organize", async () => {});
    const background = createRun(app, { userId: "owner", kind: "skill-organize", spaceId: "personal", title: "整理技能分组" });
    const asked = createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "问一句", input: { answer: true } });
    startWorker(app);
    await vi.waitFor(() => expect(getRun(app, asked.id)?.status).toBe("done"), { timeout: 10_000 });
    expect(getRun(app, background.id)?.status).toBe("queued");

    app.config.node.mode = "full";
    await vi.waitFor(() => expect(getRun(app, background.id)?.status).toBe("done"), { timeout: 10_000 });
  });
});
