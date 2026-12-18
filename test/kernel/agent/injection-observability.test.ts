import { rmSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { all } from "../../../src/core/db.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { markUsed, recordRecalls } from "../../../src/context/memory/recall-stats.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { injected, type InjectionBase } from "../../../src/kernel/agent/run/context-inputs.ts";
import { injectionObservability, observeInjectionRender } from "../../../src/kernel/base/diagnostics/injection-observability.ts";

const apps: ReturnType<typeof testApp>[] = [];
const fixture = () => { const app = testApp(); apps.push(app); return app; };
afterEach(() => {
  for (const app of apps.splice(0)) {
    app.db.close();
    rmSync(app.home, { recursive: true, force: true });
  }
});

it("实际注入出口只记非空渲染、明确未知的条数和 UTF-16 长度，不复制原文和主体", () => {
  const app = fixture();
  const base: InjectionBase = { app, runId: "fixture-private-run", beneficiary: "fixture-private-user", spaceId: "fixture-private-space",
    readable: null, tools: new Set(["recall", "read_skill"]), scene: ["chat"], localTools: true };
  const lesson = (text: string, ids: string[]) =>
    injected("memory.lessons", { ...base, slot: "environment", told: { text, ids }, canRecall: true });
  expect(lesson("", [])).toBe("");
  expect(injected("fixture-undeclared", { ...base, slot: "environment" })).toBe("");
  expect(injectionObservability(app).rendered).toEqual([]);

  const lessons = lesson("合成私有偏好🚀", ["fixture-private-id"]);
  const withoutIds = lesson("合成回放文本缺少条目引用", []);
  const skills = injected("skills.index", { ...base, slot: "environment", entries: [{ name: "fixture-tool", description: "合成技能说明🚀" }], groups: {}, compact: false });
  expect(lessons).toContain("合成私有偏好🚀");
  expect(skills).toBe("- fixture-tool：合成技能说明🚀");
  expect(skills.length).toBe([...skills].length + 1);
  const obs = injectionObservability(app);
  expect(obs).toEqual({
    rendered: [
      { injection: "memory.lessons", slot: "environment", blocks: 2, utf16Units: lessons.length + withoutIds.length, knownItems: 1, blocksWithUnknownItems: 1, itemsTotal: null },
      { injection: "skills.index", slot: "environment", blocks: 1, utf16Units: skills.length, knownItems: 0, blocksWithUnknownItems: 1, itemsTotal: null },
    ],
    unbucketedBlocks: 0,
    memoryRecallIdSignal: null,
  });
  expect(JSON.stringify(obs)).not.toMatch(/fixture|合成|🚀/);
});

it("累计量分槽、设上限，快照不共享可变对象，不跨 App", () => {
  const app = fixture(), other = fixture();
  observeInjectionRender(app, "fixture.a", "task", 3, 2);
  observeInjectionRender(app, "fixture.a", "task", 2, undefined);
  observeInjectionRender(app, "fixture.a", "turn", 4, 0);
  observeInjectionRender(other, "fixture.b", "environment", 6, 1);
  for (let i = 0; i < 64; i++) observeInjectionRender(app, "fixture.extra." + i, "cold", 1);
  const actual = injectionObservability(app);
  expect(actual.rendered).toHaveLength(64);
  expect(actual.unbucketedBlocks).toBe(2);
  expect(actual.rendered.slice(0, 2)).toEqual([
    { injection: "fixture.a", slot: "task", blocks: 2, utf16Units: 5, knownItems: 2, blocksWithUnknownItems: 1, itemsTotal: null },
    { injection: "fixture.a", slot: "turn", blocks: 1, utf16Units: 4, knownItems: 0, blocksWithUnknownItems: 0, itemsTotal: 0 },
  ]);
  actual.rendered[0].blocks = -1;
  expect(injectionObservability(app).rendered[0].blocks).toBe(2);
  expect(injectionObservability(other).rendered.map(row => row.injection)).toEqual(["fixture.b"]);
});

it("旧 recall 行仍按原规则更新，可分辨未观察与观察到零，但不归因给某注入", () => {
  const app = fixture();
  const memory = remember(app, { spaceId: "personal", kind: "experience", content: "合成经验；仅用于记账回归。", userId: "owner" });
  const job = createRun(app, { kind: "ask", title: "合成运行", userId: "owner" });
  recordRecalls(app, [memory.id], { runId: job.id, via: "passive" });
  recordRecalls(app, [memory.id], { runId: job.id, via: "recall" });
  expect(injectionObservability(app).memoryRecallIdSignal).toBeNull();
  markUsed(app, job.id, []);
  expect(injectionObservability(app).memoryRecallIdSignal).toEqual({ checks: 1, markedRows: 0 });
  markUsed(app, job.id, [memory.id]);
  markUsed(app, job.id, [memory.id]); // The second check marks no additional rows.
  expect(injectionObservability(app)).toEqual({ rendered: [], unbucketedBlocks: 0, memoryRecallIdSignal: { checks: 3, markedRows: 2 } });
  expect(all(app.db, "select used from memory_recalls where run_id=? order by via", job.id)).toEqual([{ used: 1 }, { used: 1 }]);
});
