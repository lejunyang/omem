import { expect, it } from "vitest";
import { actuatorStep, draftBrowserSteps, validateBrowserSteps } from "../../../../src/adapters/remote/browser/browser-steps.ts";
import { replayArguments } from "../../../../src/adapters/remote/browser/browser-replay.ts";
import type { RecordingEvidence } from "../../../../src/adapters/remote/recording/recording-evidence.ts";

const locator = { css: "#target" };
const point = { x: 20.5, y: 40 };
const file = { ref: "attachment-ref", name: "示例.csv" };
const stepFile = (step: unknown) => ({ site: "shop.example.test", recording: "recording", inputs: [], steps: [step], writes: [] });
const valid = [
  ...["click", "hover", "double_click", "right_click"].flatMap(action => [
    { action, locator }, { action, point },
  ]),
  ...["up", "down", "top", "bottom", "0,480", "-20.5, +30", ".5,-.5"].map(value => ({ action: "scroll", value })),
  { action: "scroll", value: "down", locator }, { action: "scroll", value: "up", point },
  ...["auto", "pointer", "html5"].map(mode => ({ action: "drag", locator, to: { point }, mode })),
  { action: "drag", point, to: { locator } }, { action: "drag", point, to: { offset: { x: -20, y: 5.5 } } },
  { action: "upload", files: [file] }, { action: "upload", locator, files: [{ ref: "x" }] },
  { action: "upload", point, files: Array.from({ length: 10 }, () => ({ ref: "x".repeat(500) })) },
];
it.each(valid.map((s, i) => [String(i) + ":" + s.action, s] as const))("普通步骤和回放接受 %s", (_, fields) => {
  const step = { id: "step", ...fields };
  expect(actuatorStep.parse(step)).toEqual(step);
  const data = validateBrowserSteps(stepFile(step));
  expect(data.steps).toEqual([step]);
  expect(replayArguments(data, {}).steps).toEqual([step]);
});

const invalid: [string, unknown][] = [
  ...["click", "hover", "double_click", "right_click", "drag"].map(action => [action + " 缺少起点", { action }] as [string, unknown]),
  ...["click", "hover", "double_click", "right_click", "scroll", "drag", "upload"].map(action => [action + " 双重定位", {
    action, locator, point, ...(action === "scroll" ? { value: "down" } : {}),
    ...(action === "drag" ? { to: { point } } : {}), ...(action === "upload" ? { files: [file] } : {}),
  }] as [string, unknown]),
  ...["navigate", "open_tab", "close_tab", "fill", "press_key", "select_option", "wait_for", "extract"].map(action => [action + " 不支持坐标", { action, point }] as [string, unknown]),
  ...[{}, { x: 1 }, { x: -1, y: 0 }, { x: Infinity, y: 0 }, { x: NaN, y: 0 }, { x: "1", y: 0 }, { ...point, extra: 1 }].map(p => ["非法坐标", { action: "click", point: p }] as [string, unknown]),
  ...[{}, { locator, point }, { locator, offset: point }, { point, offset: point }, { offset: {} }, { offset: { x: 0, y: Infinity } }, { point, extra: 1 }].map(to => ["非法拖拽终点", { action: "drag", point, to }] as [string, unknown]),
  ["drag 缺少终点", { action: "drag", locator }],
  ["非法拖拽模式", { action: "drag", locator, to: { point }, mode: "native" }],
  ["其他动作的 to", { action: "click", locator, to: { point } }],
  ["其他动作的 mode", { action: "hover", locator, mode: "auto" }],
  ["其他动作的 files", { action: "click", locator, files: [file] }],
  ["upload 缺少 files", { action: "upload" }],
  ...[[], Array.from({ length: 11 }, () => file), [{}], [{ ref: "" }], [{ ref: "x".repeat(501) }], [{ ref: 1 }], [{ ref: "x", name: "" }], [{ ref: "x", name: 1 }], [{ ...file, path: "secret" }]].map(files => ["非法文件列表", { action: "upload", files }] as [string, unknown]),
  ...[undefined, "left", "", "1", "1,2,3", "NaN,0", "Infinity,0", "1px,2", "1,,2", "9".repeat(400) + ",0"].map(value => ["非法滚动值", { action: "scroll", value }] as [string, unknown]),
];
it.each(invalid)("普通步骤和回放拒绝 %s", (_, fields) => {
  const step = { id: "step", ...(fields as object) };
  expect(actuatorStep.safeParse(step).success).toBe(false);
  expect(() => validateBrowserSteps(stepFile(step))).toThrow();
});

it("回放替换后重新校验滚动值和上传引用", () => {
  const data = { site: "shop.example.test", recording: "recording", writes: [],
    inputs: [{ name: "value", label: "位移或文件引用" }],
    steps: [{ id: "scroll", action: "scroll" as const, value: "{{value}}" }] };
  expect(replayArguments(data, { value: "0,480" }).steps[0].value).toBe("0,480");
  expect(() => replayArguments(data, { value: "sideways" })).toThrow(/scroll/);
  const upload = { ...data, steps: [{ id: "upload", action: "upload" as const, files: [{ ref: "{{value}}" }] }] };
  expect(replayArguments(upload, { value: "attachment-ref" }).steps[0].files).toEqual([{ ref: "attachment-ref" }]);
  expect(() => replayArguments(upload, { value: "x".repeat(501) })).toThrow();
});

it("录制 input 保持填写、单选下拉框和受保护输入转换", () => {
  const evidence = { submissions: [], endpoints: [], correlations: { requests: [] }, browserSteps: [
    { id: 1, kind: "action", action: { kind: "input", selector: "#text", value: "内容" } },
    { id: 2, kind: "action", action: { kind: "input", type: "select-one", selector: "#category", value: "A" } },
    { id: 3, kind: "action", action: { kind: "input", selector: "#login", protected: true } },
  ] } as unknown as RecordingEvidence;
  const draft = draftBrowserSteps("recording", "shop.example.test", evidence);
  expect(validateBrowserSteps(draft.browser_steps).steps).toMatchObject([
    { action: "fill", value: "内容" }, { action: "select_option", value: "A" }, { action: "fill", value: "{{input_3}}" },
  ]);
});
