import { expect, it } from "vitest";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { readSkillFile } from "../../../../src/kernel/agent/prompt/specs.ts";
import { BROWSER_STEPS_FILE, type BrowserSteps } from "../../../../src/adapters/remote/browser/browser-steps.ts";
import { importRecording, importSchema, type RecordingImport } from "../../../../src/adapters/remote/import.ts";
import { readRecording, verifySkillBrowserSteps } from "../../../../src/adapters/remote/recording/recordings.ts";
import { testApp } from "../../../helpers.ts";

async function fixture(kind: "click" | "enter", change?: (steps: RecordingImport["steps"]) => void) {
  const app = await testApp();
  const steps: RecordingImport["steps"] = [
    { at: 200, tab: 7, kind: "action", action: { kind: "input", tag: "input", type: "text", label: "订单号", selector: "form#order > input#id", value: "8812" } },
    { at: 500, tab: 7, kind: "action", action: kind === "click"
      ? { kind, tag: "button", type: "submit", label: "保存", selector: "form#order > button#save" }
      : { kind, tag: "input", type: "text", label: "订单号", selector: "form#order > input#id" } },
    { at: 510, tab: 7, kind: "action", action: { kind: "submit", tag: "form", label: "订单", selector: "main#app > form#order" } },
  ];
  change?.(steps);
  const recording = await importRecording(app, "owner", importSchema.parse({
    startUrl: "https://shop.example.test/orders", startedAt: 100, steps, organize: false,
    network: [{ at: 520, tab: 7, method: "POST", url: "https://shop.example.test/orders/8812/save", type: "Fetch", status: 201 }],
  }));
  const ctx: ToolContext = { userId: "owner", app, actor: "agent", role: "assistant", runId: null, spaceId: "personal", spaces: null, tools: null };
  return { app, recording, ctx };
}

it.each(["click", "enter"] as const)("%s → submit → POST 草稿只执行提交动作，删冗余记录后仍可保存接口", async kind => {
  const f = await fixture(kind);
  const draft = JSON.parse(await readRecording(f.app, f.recording.id, "owner", { part: "replay" }));
  expect(draft.submissions).toEqual([{ submitStep: 3, sourceStep: 2 }]);
  expect(draft.unconverted).toEqual([]);
  expect(draft.browser_steps.steps.map((s: any) => s.action)).toEqual(["navigate", "fill", kind === "click" ? "click" : "press_key"]);
  expect(draft.browser_steps.steps[2]).toMatchObject({ sourceStep: 2, locator: { css: kind === "click" ? "form#order > button#save" : "form#order > input#id" },
    ...(kind === "enter" ? { value: "Enter" } : {}) });
  expect(draft.browser_steps.writes).toEqual([{ method: "POST", host: "shop.example.test", pathRegex: "^/orders/[^/]+/save$" }]);
  const data: BrowserSteps = draft.browser_steps;
  // Keep only the useful fill and submit action, as an assistant cleaning a draft does.
  data.steps = data.steps.filter(s => s.sourceStep !== 0 && s.sourceStep !== 3);
  const args = { name: `submit-${kind}`, description: "保存订单", body: "填写并提交", attach: false, from_recording: f.recording.id, browser_steps: data };
  expect((await callTool(f.ctx, "save_skill", args)).isError).toBe(false);
  expect(JSON.parse(readSkillFile(f.app, args.name, BROWSER_STEPS_FILE)).writes).toEqual(data.writes);
  await expect(verifySkillBrowserSteps(f.app, f.recording.id, "owner", { ...data, steps: data.steps.filter(s => s.sourceStep !== 2) })).rejects.toThrow(/未在保留步骤/);
  await expect(verifySkillBrowserSteps(f.app, f.recording.id, "owner", { ...data, writes: [{ ...data.writes[0]!, pathRegex: "^/invented$" }] })).rejects.toThrow(/未在保留步骤/);
});

it("只读 textarea 按回车后人工点击提交，保留真实点击并将 POST 归给按钮", async () => {
  const f = await fixture("enter", steps => {
    steps[1]!.action = { kind: 'enter', tag: 'textarea', label: '待提交文本', selector: 'form#order > textarea#preview' };
    steps.splice(2, 0, { at: 505, tab: 7, kind: "action", action: { kind: "click", tag: "button", type: "submit", selector: "form#order > button#save" } });
  });
  const draft = JSON.parse(await readRecording(f.app, f.recording.id, "owner", { part: "replay" }));
  expect(draft.submissions).toEqual([{ submitStep: 4, sourceStep: 3 }]);
  expect(draft.browser_steps.steps.map((s: any) => [s.sourceStep, s.action])).toEqual([[0, 'navigate'], [1, 'fill'], [2, 'press_key'], [3, 'click']]);
  await expect(verifySkillBrowserSteps(f.app, f.recording.id, "owner", draft.browser_steps)).resolves.toEqual(draft.browser_steps);
  expect(draft.browser_steps.writes).toHaveLength(1);
  const withoutEnter = { ...draft.browser_steps, steps: draft.browser_steps.steps.filter((s: any) => s.sourceStep !== 2) };
  await expect(verifySkillBrowserSteps(f.app, f.recording.id, "owner", withoutEnter)).resolves.toEqual(withoutEnter);
  const withoutClick = { ...draft.browser_steps, steps: draft.browser_steps.steps.filter((s: any) => s.sourceStep !== 3) };
  await expect(verifySkillBrowserSteps(f.app, f.recording.id, "owner", withoutClick)).rejects.toThrow(/未在保留步骤/);
});

it.each([
  ["另一表单", (steps: RecordingImport["steps"]) => { steps[1]!.action.selector = "form#other > button#save"; }],
  ["另一标签页", (steps: RecordingImport["steps"]) => { steps[1]!.tab = 8; }],
  ["超过关联时间", (steps: RecordingImport["steps"]) => { steps[1]!.at = -600; }],
  ["非提交按钮", (steps: RecordingImport["steps"]) => { steps[1]!.action.type = "button"; }],
  ["缺少表单定位", (steps: RecordingImport["steps"]) => { delete steps[2]!.action.selector; }],
] as const)("%s 的 submit 标为未转换，不生成点击表单或借用 POST", async (_, change) => {
  const f = await fixture("click", change);
  const draft = JSON.parse(await readRecording(f.app, f.recording.id, "owner", { part: "replay" }));
  expect(draft.submissions).toEqual([]);
  expect(draft.unconverted).toEqual([expect.objectContaining({ reason: expect.stringContaining("submit 未找到") })]);
  expect(draft.omitted).toContain(draft.unconverted[0].sourceStep);
  expect(draft.browser_steps.steps.some((s: any) => s.locator?.css === "main#app > form#order")).toBe(false);
  expect(draft.browser_steps.writes).toEqual([]);
});
