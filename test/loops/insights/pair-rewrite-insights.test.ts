import { afterAll, expect, it } from "vitest";
import { run } from "../../../src/core/db.ts";
import { closeReadProcess } from "../../../src/context/search/read-process.ts";
import { addCheck, PAIR_REWRITE, preferCheck, type Outcome } from "../../../src/kernel/agent/answer/check/store.ts";
import { pairingInsights } from "../../../src/loops/insights/pairing.ts";
import { testApp } from "../../helpers.ts";

const app = await testApp(), day = (d: number) => `2026-12-0${d}T12:00:00.000Z`;
afterAll(() => { closeReadProcess(app); app.db.close(); });

it("改稿：查了、触发了、改成了多少，选了哪版，多等了多久；模板自己查的不算", async () => {
  const add = async (outcome: Outcome, ms: number, { target = PAIR_REWRITE, at = day(1) } = {}) => {
    const id = await addCheck(app, { run_id: "r", at, output: "answer", target, template: "answer", audience: undefined, mode: "revise", text: "演示",
      problems: outcome === "passed" ? [] : [{ rule: "question", text: "演示" }], answers: [], outcome });
    await run(app.db, "update output_checks set ms = ? where id = ?", ms, id);
    return id;
  };
  await add("passed", 1000); await add("passed", 2000); await add("original", 9000); await add("dropped", 9000);
  await preferCheck(app, await add("revised", 20_000), "revised");
  await preferCheck(app, await add("revised", 30_000), "original");
  await add("revised", 40_000);
  await add("revised", 5000, { target: "" });
  await add("passed", 5000, { at: day(3) });
  expect((await pairingInsights(app, "2026-12-01T00:00:00.000Z", "2026-12-02T00:00:00.000Z")).rewrites)
    .toEqual({ checked: 7, triggered: 5, revised: 3, preferred: { revised: 1, original: 1 }, checkMs: 1500, rewriteMs: 30_000 });
  expect((await pairingInsights(app, day(4), day(5))).rewrites)
    .toEqual({ checked: 0, triggered: 0, revised: 0, preferred: { revised: 0, original: 0 }, checkMs: null, rewriteMs: null });
});
