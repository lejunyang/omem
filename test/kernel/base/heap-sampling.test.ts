import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { heapSamplingTick, resetHeapSamplingForTests } from "../../../src/kernel/base/diagnostics/heap-sampling.ts";
import { testApp } from "../../helpers.ts";

const app = await testApp();
afterAll(async () => {
  await resetHeapSamplingForTests();
  app.db.close();
});

const MB = 2 ** 20;
const HOUR = 3600_000;
const dir = (kind: string) => join(app.home, "cache", "heap-sampling", kind);
const profiles = (kind: string) => (existsSync(dir(kind)) ? readdirSync(dir(kind)).filter((n) => n.endsWith(".heapprofile")).sort() : []);

describe("heap sampling", () => {
  it("does nothing while off, keeps every abnormal profile and only the latest routine ones", async () => {
    let now = Date.parse("2026-12-10T00:00:00Z");
    expect(await heapSamplingTick(app, 3000 * MB, now)).toBeNull();
    expect(existsSync(join(app.home, "cache", "heap-sampling"))).toBe(false);

    app.config.diag = { heapSampling: true };
    // Normal heap, right after starting: nothing written.
    expect(await heapSamplingTick(app, 800 * MB, now)).toBeNull();
    // Past 2 GB, then only every further 512 MB.
    expect(await heapSamplingTick(app, 2100 * MB, now += 60_000)).toMatch(/abnormal.*heap2100\.heapprofile$/);
    expect(await heapSamplingTick(app, 2400 * MB, now += 60_000)).toBeNull();
    expect(await heapSamplingTick(app, 2700 * MB, now += 60_000)).toMatch(/heap2700/);
    const summary = readFileSync(join(dir("abnormal"), profiles("abnormal")[0].replace(/\.heapprofile$/, ".txt")), "utf8");
    expect(summary).toMatch(/堆 2100 MB/);
    expect(summary).toMatch(/## 按分配位置/);
    expect(JSON.parse(readFileSync(join(dir("abnormal"), profiles("abnormal")[0]), "utf8")).head.callFrame).toBeTruthy();

    // Routine ones every two hours; old ones go, abnormal ones stay.
    for (let i = 0; i < 14; i++) expect(await heapSamplingTick(app, 900 * MB, now += 2 * HOUR)).toMatch(/routine/);
    expect(profiles("routine")).toHaveLength(12);
    expect(profiles("abnormal")).toHaveLength(2);
    expect(readdirSync(dir("abnormal")).filter((n) => n.endsWith(".txt"))).toHaveLength(2);

    // Turned off: stops, writes nothing more.
    app.config.diag = { heapSampling: false };
    expect(await heapSamplingTick(app, 4000 * MB, now += 2 * HOUR)).toBeNull();
    expect(profiles("abnormal")).toHaveLength(2);
  });
});
