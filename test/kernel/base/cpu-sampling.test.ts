import { expect, it } from "vitest";
import { summarize } from "../../../src/kernel/base/diagnostics/cpu-samples.ts";
import { sampleMainThread } from "../../../src/kernel/base/diagnostics/cpu-sampling.ts";

const frame = (functionName: string, url = "", lineNumber = 0) => ({ functionName, url, lineNumber, scriptId: "1", columnNumber: 0 });

it("gives the time to omem's own functions: queries apart, garbage under who made it, what set it going", () => {
  const src = "file:///srv/omem/dist/src";
  const profile = {
    startTime: 0, endTime: 1_000_000,
    nodes: [
      { id: 1, callFrame: frame("(root)"), children: [2, 3, 8] },
      { id: 2, callFrame: frame("(idle)") },
      { id: 3, callFrame: frame("tick", `${src}/loops/flows/engine.js`, 9), children: [4] },
      { id: 4, callFrame: frame("dueSteps", `${src}/loops/flows/steps.js`, 19), children: [5, 7] },
      { id: 5, callFrame: frame("all", `${src}/core/db.js`, 99), children: [6] },
      { id: 6, callFrame: frame("prepare", "") },
      { id: 7, callFrame: frame("(garbage collector)") },
      { id: 8, callFrame: frame("parse", "file:///srv/omem/node_modules/yaml/index.js") },
    ],
    samples: [2, 6, 6, 6, 7, 2, 8, 2],
    timeDeltas: [0, 100_000, 100_000, 100_000, 100_000, 50_000, 100_000, 50_000],
  };
  const r = summarize(profile, "/srv/omem");
  expect(r).toMatchObject({ seconds: 1, idleMs: 200, sqlMs: 300, gcMs: 50, otherMs: 50 });
  expect(r.functions[0]).toEqual({ fn: "dueSteps", file: "dist/src/loops/flows/steps.js:20", ms: 350, sqlMs: 300 });
  expect(r.functions).toContainEqual({ fn: "（omem 之外）", file: "", ms: 50, sqlMs: 0 });
  expect(r.startedBy).toEqual([{ fn: "tick", file: "dist/src/loops/flows/engine.js:10", ms: 350 }]);
  expect(r.held).toEqual([{ atMs: 100, ms: 350, top: [{ fn: "dueSteps", file: "dist/src/loops/flows/steps.js:20", ms: 350 }] }]);
});

it("samples this thread from another one; one at a time", async () => {
  const taking = sampleMainThread(1, process.cwd());
  expect(() => sampleMainThread(1, process.cwd())).toThrow("已经在采样");
  let stop = false;
  void taking.finally(() => { stop = true; }).catch(() => {});
  // The work to be found: outside omem's source as the sampler sees it (a test file), so only its amount is checked.
  while (!stop) { const end = performance.now() + 30; while (performance.now() < end); await new Promise((r) => setTimeout(r, 5)); }
  const r = await taking;
  expect(r.seconds).toBeGreaterThanOrEqual(1);
  expect(r.otherMs).toBeGreaterThan(300);
  expect(r.functions.length).toBeGreaterThan(0);
  // It can be asked again.
  expect((await sampleMainThread(1, process.cwd())).seconds).toBeGreaterThanOrEqual(1);
}, 60_000);
