import { rmSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { all } from "../../../src/core/db.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { markUsed, recordRecalls } from "../../../src/context/memory/recall-stats.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { injected, type InjectionBase } from "../../../src/kernel/agent/run/context-inputs.ts";
import { observeInjectionRender } from "../../../src/kernel/base/diagnostics/injection-observability.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
const fixture = async () => { const app = await testApp(); apps.push(app); return app; };
afterEach(() => {
  for (const app of apps.splice(0)) {
    app.db.close();
    rmSync(app.home, { recursive: true, force: true });
  }
});

it("实际注入出口只记非空渲染、明确未知的条数和 UTF-16 长度，不复制原文和主体", async () => {
  const app = await fixture();
  const base: InjectionBase = { app, runId: "fixture-private-run", beneficiary: "fixture-private-user", spaceId: "fixture-private-space",
    readable: null, tools: new Set(["recall", "read_skill"]), scene: ["chat"], localTools: true };
  const lesson = (text: string, ids: string[]) =>
    injected("memory.lessons", { ...base, slot: "environment", told: { text, ids }, canRecall: true });
  expect(await lesson("", [])).toBe("");
  expect(await injected("fixture-undeclared", { ...base, slot: "environment" })).toBe("");
  expect(await all(app.db, "select * from injection_renders")).toEqual([]);

  const lessons = await lesson("合成私有偏好🚀", ["fixture-private-id"]);
  const withoutIds = await lesson("合成回放文本缺少条目引用", []);
  const skills = await injected("skills.index", { ...base, slot: "environment", entries: [{ name: "fixture-tool", description: "合成技能说明🚀" }], groups: {}, compact: false });
  expect(lessons).toContain("合成私有偏好🚀");
  expect(skills).toBe("- fixture-tool：合成技能说明🚀");
  expect(skills.length).toBe([...skills].length + 1);
  const obs = await all(app.db, "select * from injection_renders order by injection");
  expect(obs).toEqual([
    { day: expect.any(String), injection: "memory.lessons", slot: "environment", blocks: 2, chars: lessons.length + withoutIds.length, items: 1, blocks_without_items: 1 },
    { day: expect.any(String), injection: "skills.index", slot: "environment", blocks: 1, chars: skills.length, items: 1, blocks_without_items: 0 },
  ]);
  expect(JSON.stringify(obs)).not.toMatch(/fixture|合成|🚀/);
});

it("同一注入分槽累计，条数为零和缺条数分开记，各实例只计自己的渲染", async () => {
  const app = await fixture(), other = await fixture();
  await observeInjectionRender(app, "fixture.a", "task", 3, 2);
  await observeInjectionRender(app, "fixture.a", "task", 2, undefined);
  await observeInjectionRender(app, "fixture.a", "turn", 4, 0);
  await observeInjectionRender(other, "fixture.b", "environment", 6, 1);
  expect(await all(app.db, "select injection, slot, blocks, chars, items, blocks_without_items from injection_renders order by slot")).toEqual([
    { injection: "fixture.a", slot: "task", blocks: 2, chars: 5, items: 2, blocks_without_items: 1 },
    { injection: "fixture.a", slot: "turn", blocks: 1, chars: 4, items: 0, blocks_without_items: 0 },
  ]);
  expect(await all(other.db, "select injection from injection_renders")).toEqual([{ injection: "fixture.b" }]);
});

it("记忆召回仍按原规则更新同一运行的各条记录", async () => {
  const app = await fixture();
  const memory = await remember(app, { spaceId: "personal", kind: "experience", content: "合成经验；仅用于记账回归。", userId: "owner" });
  const job = await createRun(app, { kind: "ask", title: "合成运行", userId: "owner" });
  await recordRecalls(app, [memory.id], { runId: job.id, via: "passive" });
  await recordRecalls(app, [memory.id], { runId: job.id, via: "recall" });
  await markUsed(app, job.id, []);
  expect(await all(app.db, "select used from memory_recalls where run_id=? order by via", job.id)).toEqual([{ used: 0 }, { used: 0 }]);
  await markUsed(app, job.id, [memory.id]);
  await markUsed(app, job.id, [memory.id]); // The second check marks no additional rows.
  expect(await all(app.db, "select used from memory_recalls where run_id=? order by via", job.id)).toEqual([{ used: 1 }, { used: 1 }]);
});
