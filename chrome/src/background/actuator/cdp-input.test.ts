import { expect, test, vi } from "vitest";
import { createCdpInput, modifierMask, movePath, parseKey } from "./cdp-input.ts";

test("路径、修饰键和按键解析", () => {
  expect(movePath({ x: 0, y: 0 }, { x: 10, y: 20 }, 2)).toEqual([{ x: 5, y: 10 }, { x: 10, y: 20 }]);
  expect(movePath({ x: 1, y: 1 }, { x: 1, y: 1 }, 0)).toEqual([{ x: 1, y: 1 }]);
  expect(modifierMask(["Control", "Shift"])).toBe(10);
  expect(parseKey("Enter")).toMatchObject({ key: "Enter", keyCode: 13, text: "\r", modifiers: 0 });
  expect(parseKey("Control+a")).toMatchObject({ key: "a", code: "KeyA", modifiers: 2 });
  expect(parseKey("Control+a")?.text).toBeUndefined();
  expect(parseKey("7")).toMatchObject({ code: "Digit7", text: "7" });
  expect(parseKey("F13x")).toBeNull();
});

test("点击、双击、右键按 CDP 的顺序发事件", async () => {
  const send = vi.fn(async (_method: string, _params?: Record<string, unknown>) => ({}) as never);
  const input = createCdpInput(send);
  await input.click({ x: 3, y: 4 }, { count: 2 });
  const types = send.mock.calls.map(([, p]) => (p as { type: string }).type);
  expect(types).toEqual(["mouseMoved", "mousePressed", "mouseReleased", "mousePressed", "mouseReleased"]);
  expect(send.mock.calls[3]![1]).toMatchObject({ clickCount: 2, button: "left", x: 3, y: 4 });
  send.mockClear();
  await input.click({ x: 1, y: 1 }, { button: "right" });
  expect(send.mock.calls[1]![1]).toMatchObject({ type: "mousePressed", button: "right", buttons: 2 });
});

test("拖拽：按下、沿路移动、松开；按键和插入文字", async () => {
  const send = vi.fn(async (_method: string, _params?: Record<string, unknown>) => ({}) as never);
  const input = createCdpInput(send);
  await input.drag({ x: 0, y: 0 }, { x: 30, y: 0 }, async () => {}, 3);
  const calls = send.mock.calls.map(([, p]) => p as { type: string; x: number });
  expect(calls.map(c => c.type)).toEqual(["mouseMoved", "mousePressed", "mouseMoved", "mouseMoved", "mouseMoved", "mouseReleased"]);
  expect(calls.at(-1)).toMatchObject({ x: 30 });
  send.mockClear();
  expect(await input.press("Enter")).toBe(true);
  expect(send.mock.calls.map(([, p]) => (p as { type: string }).type)).toEqual(["keyDown", "keyUp"]);
  expect(await input.press("NotAKey")).toBe(false);
  send.mockClear();
  await input.insertText("订单 A");
  expect(send).toHaveBeenCalledWith("Input.insertText", { text: "订单 A" });
});
