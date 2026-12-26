import { afterEach, expect, it } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { addRunEvent, createRun, runEvents } from "../../../../src/kernel/agent/run/runs.ts";
import { latestUsage } from "../../../../src/loops/improve/evals/pairing.ts";
import { testApp } from "../../../helpers.ts";

let app: App;
afterEach(() => app?.db.close());
const newRun = async () => (await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "项目 A" })).id;
const usages = async (runId: string) => (await runEvents(app, runId)).filter(e => e.type === "usage").map(e => e.data);

it("adds each turn's tokens into the run's running total, beside the context snapshots", async () => {
  app = await testApp();
  const id = await newRun();
  await addRunEvent(app, id, "usage", { type: "usage", used: 500, size: 1000 });
  await addRunEvent(app, id, "tokens", { type: "tokens", input: 10, output: 2, cached: 4 });
  await addRunEvent(app, id, "usage", { type: "usage", used: 800, size: 1000 });
  // A review's check in the same run, tagged with its phase.
  await addRunEvent(app, id, "tokens", { type: "tokens", input: 5, output: 1, cached: 3, phase: "reviewer", check: "a" });
  expect((await runEvents(app, id)).some(e => e.type === "tokens")).toBe(false);
  expect(await usages(id)).toEqual([
    { type: "usage", used: 500, size: 1000 },
    { type: "usage", input: 10, output: 2, cached: 4, turn: { input: 10, output: 2, cached: 4 } },
    { type: "usage", used: 800, size: 1000 },
    { type: "usage", phase: "reviewer", check: "a", input: 15, output: 3, cached: 7, turn: { input: 5, output: 1, cached: 3 } },
  ]);
  // What the token readers take: the last total, by the progress_tokens index.
  expect((await latestUsage(app, id)).usage).toMatchObject({ input: 15, output: 3, cached: 7, reported: 1 });
  // Another run keeps its own total.
  const other = await newRun();
  await addRunEvent(app, other, "tokens", { type: "tokens", input: 1, output: 1 });
  expect((await latestUsage(app, other)).usage).toMatchObject({ input: 1, output: 1, cached: null });
});

it("keeps cached only while every turn reported it, and records nothing for counts that are not whole", async () => {
  app = await testApp();
  const id = await newRun();
  await addRunEvent(app, id, "tokens", { type: "tokens", input: 10, output: 2, cached: 4 });
  await addRunEvent(app, id, "tokens", { type: "tokens", input: 3, output: 1 });
  expect((await usages(id)).at(-1)).toEqual({ type: "usage", input: 13, output: 3, turn: { input: 3, output: 1 } });
  await addRunEvent(app, id, "tokens", { type: "tokens", input: 2.5, output: 1 });
  await addRunEvent(app, id, "tokens", { type: "tokens", output: 1 });
  expect(await usages(id)).toHaveLength(2);
  const none = await newRun();
  expect(await usages(none)).toEqual([]);
  expect((await latestUsage(app, none)).usage).toMatchObject({ reported: 0, missing: 1 });
});
