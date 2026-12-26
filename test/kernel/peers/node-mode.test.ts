import { seqMap } from "../../../src/core/seq.ts";
import { afterAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { __testHandlers as handlers, createRun, getRun, queueReason, startWorker, stopWorker } from "../../../src/kernel/agent/run/runs.ts";
import { run } from "../../../src/core/db.ts";
import { backupOnly, scheduleHeld } from "../../../src/kernel/base/node-mode.ts";
import { catchUpSchedules, nextRuns, registerScheduleKind, upsertSchedule } from "../../../src/kernel/runs/scheduler.ts";
import { testApp } from "../../helpers.ts";

describe("backup-only instance", () => {
  it("holds every schedule but the backup, also when making up missed ones, and shows them with no next time", async () => {
    const app = await testApp();
    onTestFinished(() => app.db.close());
    app.config.timezone = "Asia/Shanghai";
    const fired: string[] = [];
    registerScheduleKind("test-node-nightly", (_app, s) => fired.push(s.id));
    registerScheduleKind("peer-backup", (_app, s) => fired.push(s.id));
    await upsertSchedule(app, { id: "nightly", kind: "test-node-nightly", cron: "30 3 * * *", enabled: true });
    await upsertSchedule(app, { id: "backup", kind: "peer-backup", cron: "30 3 * * *", enabled: true });
    await run(app.db, "update schedules set last_run_at = '2026-11-07T19:30:00.800Z' where id in ('nightly','backup')");

    app.config.node.mode = "backup";
    expect(backupOnly(app)).toBe(true);
    app.config.node.mode = "relay";
    await expect(createRun(app, { userId: "owner", kind: "ask", title: "手动提问" })).rejects.toThrow("纯中继");
    expect(scheduleHeld(app, "peer-backup")).toBe(true);
    expect(await catchUpSchedules(app, new Date("2026-11-08T19:35:00Z"))).toEqual([]);
    app.config.node.mode = "backup";
    expect(scheduleHeld(app, "test-node-nightly")).toBe(true);
    expect(scheduleHeld(app, "peer-backup")).toBe(false);
    expect(await catchUpSchedules(app, new Date("2026-11-08T19:35:00Z"))).toEqual(["backup"]);
    expect(fired).toEqual(["backup"]);
    const next = await nextRuns(app);
    expect(next.nightly).toBeNull();
    expect(next.backup).toEqual(expect.any(String));

    // Back to a full instance: the held one is made up for at the next look, without a restart.
    app.config.node.mode = "full";
    expect(await catchUpSchedules(app, new Date("2026-11-08T19:36:00Z"))).toEqual(["nightly"]);
    expect((await nextRuns(app)).nightly).toEqual(expect.any(String));
  });

  const saved = new Map([...handlers].filter(([k]) => k === "ask" || k === "skill-organize" || k === "peer-trial" || k === "peer-work"));
  afterAll(() => {
    stopWorker();
    for (const k of ["ask", "skill-organize", "peer-trial", "peer-work"] as const) {
      const h = saved.get(k);
      if (h) handlers.set(k, h); else handlers.delete(k);
    }
  });

  it("runs what someone starts and a trial another device sent, and leaves the other background runs queued until the mode is full again", async () => {
    const app = await testApp();
    app.config.node.mode = "backup";
    for (const k of ["ask", "skill-organize", "peer-trial", "peer-work"] as const) handlers.set(k, async () => {});
    const background = await createRun(app, { userId: "owner", kind: "skill-organize", spaceId: "personal", title: "整理技能分组" });
    // Work from another device's task board waits like this instance's own; a trial sent to run on this machine starts.
    const work = await createRun(app, { userId: "owner", kind: "peer-work", spaceId: "personal", title: "从 desk 设备派来的：改一处" });
    const trial = await createRun(app, { userId: "owner", kind: "peer-trial", spaceId: "personal", title: "desk 派来的试验" });
    const asked = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "问一句", input: { answer: true } });
    await startWorker(app);
    await vi.waitFor(async () => expect(await seqMap([asked, trial], async (r) => (await getRun(app, r.id))?.status)).toEqual(["done", "done"]), { timeout: 10_000 });
    for (const held of [background, work]) {
      expect((await getRun(app, held.id))?.status).toBe("queued");
      expect(await queueReason(app, (await getRun(app, held.id))!)).toContain("这台只做备份");
    }

    app.config.node.mode = "full";
    await vi.waitFor(async () => expect(await seqMap([background, work], async (r) => (await getRun(app, r.id))?.status)).toEqual(["done", "done"]), { timeout: 10_000 });
  });
});
