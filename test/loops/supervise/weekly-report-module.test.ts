import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import "../../../src/main.ts";
import { listRuns, runUser } from "../../../src/kernel/agent/run/runs.ts";
import { ensureDefaultSchedules, listSchedules } from "../../../src/kernel/runs/scheduler.ts";
import { superviseModule } from "../../../src/loops/supervise/module.ts";
import { weeklyTask } from "../../../src/loops/supervise/weekly-report.ts";
import { NO_CHANGE } from "../../../src/context/work/changes.ts";
import { testApp } from "../../helpers.ts";

it("周报原文不变，原定时仍只给本机主人排一份；日简报不是周报", async () => {
  const app = await testApp();
  try {
    app.config.timezone = "UTC";
    // 在接管前的版本用相同空库、固定时区和起止时间计算。对整个任务文字按字节比较；没有变化的几节以前写“（无）”。
    const task = await weeklyTask(app, "2026-02-02T00:00:00Z", "2026-02-08T23:59:00Z", "2026-W06");
    expect(createHash("sha256").update(task.replaceAll(NO_CHANGE, "（无）")).digest("hex")).toBe("f7c55982c1655c3ad295bbaeac399a99d335d3d941f227a0a62fd223fc8b6107");
    await ensureDefaultSchedules(app);
    const schedules = await listSchedules(app);
    const weekly = schedules.find(s => s.id === "weekly-report")!;
    const daily = schedules.find(s => s.id === "brief")!;
    expect(weekly).toMatchObject({ enabled: true, cron: "0 17 * * 5" });
    expect(daily).toMatchObject({ enabled: false, cron: "45 8 * * 1-5" });
    for (const s of [weekly, weekly, daily]) await superviseModule.schedules!.find(d => d.id === s.id)!.run(app, s);
    const pending = await listRuns(app, { kind: "brief", status: "queued" });
    expect(pending).toHaveLength(2);
    expect(pending.filter(r => r.input.mode === "weekly")).toHaveLength(1);
    for (const r of pending) {
      expect(r.spaceId).toBe("personal");
      expect(await runUser(app, r.id)).toBe("owner");
    }
  } finally { app.db.close(); }
});
