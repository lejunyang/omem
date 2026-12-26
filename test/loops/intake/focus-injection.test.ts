import { afterEach, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { truncate } from "../../../src/core/util.ts";
import { registerCasesFocusInjection, type CasesFocusTurnInput } from "../../../src/loops/intake/focus-injection.ts";
import { clearContextRegistryForTests, contextInjection, contextPredicate } from "../../../src/kernel/modules/context-registry.ts";

let restore = () => {};
afterEach(() => restore());
it("关注文字和经验路径共享 200 字预算，逐字保留旧模板与缺省简介", async () => {
  const app = await testApp();
  restore = clearContextRegistryForTests();
  registerCasesFocusInjection();
  const base = { app, slot: "turn" as const, runId: null, beneficiary: "member-demo", spaceId: "project-a", readable: ["project-a"], tools: new Set<string>(), scene: ["chat"] };
  const compact = (s: string, n: number) => truncate(s.replace(/\s+/g, " ").trim(), n);
  const render = contextInjection<"turn", CasesFocusTurnInput>("cases.focus", "turn")!.value.render;
  const allow = contextPredicate<"turn", CasesFocusTurnInput>("cases.focus", "turn")!.value;
  for (const sourceId of [null, "source-demo"]) for (const note of ["逐单  核验配送。", ""]) for (const path of ["关注/配送验收/经验.md", `关注/${"项目 A".repeat(80)}/经验.md`]) {
    const context = { name: "配送验收".repeat(20), note, valid: "整理记录的关注范围", path, sourceId };
    const input: CasesFocusTurnInput = { ...base, context };
    const expected = truncate([`关注《${compact(context.name, 40)}》 ${compact(note || context.valid || "", 60)}`.trim(), ...(sourceId ? [`经验文件 ${path}，要细节用 read_file 读，或 read_source(src:${sourceId})。`] : [])].join("\n"), 200);
    expect(Buffer.from(render(input) as string)).toEqual(Buffer.from(expected));
    expect((render(input) as string).length).toBeLessThanOrEqual(200);
    expect(await allow(input)).toBe(true);
  }
  expect(await render({ ...base, context: null })).toBe("");
  expect(await allow({ ...base, context: null })).toBe(false);
});
