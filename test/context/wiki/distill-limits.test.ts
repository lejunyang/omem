import { describe, expect, it } from "vitest";
import { distillLimitsSchema } from "../../../src/core/config.ts";
import * as distill from "../../../src/context/wiki/distill.ts";
import { testApp } from "../../helpers.ts";

describe("提名、核查与写作的批次上限", () => {
  it("默认值就是原来写死的数", async () => {
    const d = distillLimitsSchema.parse({});
    expect(d.writing).toEqual({ runsPerDay: distill.RUNS_PER_DAY, batch: distill.BATCH, dataBatch: distill.DATA_BATCH, pagesPerBatch: distill.BATCH, parallel: distill.WRITING_PARALLEL, askedOnly: false, personal: true });
    expect(d.backfill).toEqual({ runsPerDay: distill.BACKFILL_RUNS_PER_DAY, batch: distill.BACKFILL_BATCH });
    for (const s of distill.SCOUTS) {
      const kind = s.kind as keyof typeof d.scouts;
      if (d.scouts[kind]) expect(d.scouts[kind]).toEqual({ batch: s.batch, perDay: s.perDay, parallel: s.parallel });
    }
    expect((await testApp()).config.wiki.distill).toEqual(d);
  });

  it("只收合理范围里的数，0 表示停掉", () => {
    expect(distillLimitsSchema.parse({ writing: { runsPerDay: 24 } }).writing).toMatchObject({ runsPerDay: 24, batch: 10 });
    expect(distillLimitsSchema.parse({ writing: { runsPerDay: 0 } }).writing.runsPerDay).toBe(0);
    expect(distillLimitsSchema.safeParse({ writing: { runsPerDay: 201 } }).success).toBe(false);
    expect(distillLimitsSchema.safeParse({ scouts: { "file-scout": { parallel: 0 } } }).success).toBe(false);
    expect(distillLimitsSchema.parse({ scouts: { "file-scout": { perDay: 0 } } }).scouts["file-scout"]).toEqual({ batch: 8, perDay: 0, parallel: 3 });
  });

  it("写作一天的批数按设置算：设成 0 就不再排写作", async () => {
    const app = await testApp();
    app.config.wiki.distill = distillLimitsSchema.parse({ writing: { runsPerDay: 0 } });
    expect((await distill.scheduleDistill(app)).filter((r) => r.kind === "distill")).toEqual([]);
    expect((await distill.backlogEstimate(app)).writingRunsPerDay).toBe(0);
  });
});
