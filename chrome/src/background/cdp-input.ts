// CDP 开着时助手的可信输入：用 Input.* 在视口坐标上发鼠标、键盘事件，页面收到的 isTrusted 为 true。
// 边界：
// - 只在 CDP 开着、任务标签页已经连着调试器（bridge-gate 的 cdpGate.watch）时用；关着时执行器照旧在页面里派合成事件。
// - 坐标是顶层视口的 CSS 像素（执行器在页面里算好元素中心，子框架的偏移也加好）；这里不碰 DOM、不读页面内容。
// - 写请求照旧经页面钩子和网络层两道闸，可信输入不绕过判定。
// - 按键只认常用键名（Enter、Tab、Backspace、方向键……）和单个字符；文字输入用 Input.insertText，不逐键模拟输入法。

export type Send = <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;
export interface Point { x: number; y: number }
type Button = "left" | "right" | "middle";
const BUTTONS: Record<Button, number> = { left: 1, right: 2, middle: 4 };

/** 修饰键位掩码（CDP：Alt=1, Ctrl=2, Meta=4, Shift=8）。 */
export function modifierMask(keys: readonly string[]): number {
  return (keys.includes("Alt") ? 1 : 0) | (keys.includes("Control") ? 2 : 0) | (keys.includes("Meta") ? 4 : 0) | (keys.includes("Shift") ? 8 : 0);
}

/** 两点之间的移动路径：不含起点、含终点，至少 1 段。拖拽和悬停用，免得只在终点发一次 move 被组件当成没动。 */
export function movePath(from: Point, to: Point, steps = 12): Point[] {
  const n = Math.max(1, Math.round(steps));
  return Array.from({ length: n }, (_, i) => ({ x: from.x + ((to.x - from.x) * (i + 1)) / n, y: from.y + ((to.y - from.y) * (i + 1)) / n }));
}

const KEYS: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" }, Tab: { code: "Tab", keyCode: 9 }, Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 }, Escape: { code: "Escape", keyCode: 27 }, " ": { code: "Space", keyCode: 32, text: " " },
  ArrowUp: { code: "ArrowUp", keyCode: 38 }, ArrowDown: { code: "ArrowDown", keyCode: 40 }, ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 }, Home: { code: "Home", keyCode: 36 }, End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 }, PageDown: { code: "PageDown", keyCode: 34 },
};

/** "Control+a" 这类写法拆成修饰键和主键；主键不认识时返回 null，由执行器退回合成事件。 */
export function parseKey(value: string): { key: string; code: string; keyCode: number; text?: string; modifiers: number } | null {
  const parts = value.split("+"); const key = parts.pop() ?? "";
  const modifiers = modifierMask(parts);
  const known = KEYS[key];
  if (known) return { key, ...known, modifiers };
  if ([...key].length !== 1) return null;
  const upper = key.toUpperCase();
  const code = /[a-z]/i.test(key) ? `Key${upper}` : /\d/.test(key) ? `Digit${key}` : "";
  // 带 Ctrl / Meta 的组合键不产生文字（Ctrl+A 是全选，不是输入 a）。
  return { key, code, keyCode: upper.charCodeAt(0), ...(modifiers & 6 ? {} : { text: key }), modifiers };
}

export function createCdpInput(send: Send) {
  const mouse = (type: string, at: Point, extra: Record<string, unknown> = {}) =>
    send("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, ...extra });

  /** 移到目标上（经过路径），停住。悬停菜单、tooltip 用。 */
  async function hover(to: Point, from?: Point) {
    for (const at of from ? movePath(from, to, 6) : [to]) await mouse("mouseMoved", at);
  }
  /** 单击、双击、右键：先移过去，再按下、抬起；双击连发两次，第二次 clickCount 为 2。 */
  async function click(at: Point, options: { button?: Button; count?: 1 | 2; modifiers?: number } = {}) {
    const button = options.button ?? "left"; const modifiers = options.modifiers ?? 0;
    await mouse("mouseMoved", at, { modifiers });
    for (let n = 1; n <= (options.count ?? 1); n++) {
      await mouse("mousePressed", at, { button, buttons: BUTTONS[button], clickCount: n, modifiers });
      await mouse("mouseReleased", at, { button, buttons: 0, clickCount: n, modifiers });
    }
  }
  /**
   * 拖拽：按下、沿路径移动、松开。Chromium 对 draggable 元素会把这串鼠标事件变成原生的 HTML5 拖放
   * （dragstart / dragover / drop），所以一种做法两类组件都能用；段间隔 16 毫秒，像人手。
   */
  async function drag(from: Point, to: Point, wait: (ms: number) => Promise<void>, steps = 15) {
    await mouse("mouseMoved", from);
    await mouse("mousePressed", from, { button: "left", buttons: 1, clickCount: 1 });
    for (const at of movePath(from, to, steps)) { await mouse("mouseMoved", at, { button: "left", buttons: 1 }); await wait(16); }
    await mouse("mouseReleased", to, { button: "left", buttons: 0, clickCount: 1 });
  }
  /** 一个按键（含组合键）：keyDown（有文字时带 text）再 keyUp。不认识的键返回 false。 */
  async function press(value: string): Promise<boolean> {
    const key = parseKey(value);
    if (!key) return false;
    const base = { key: key.key, code: key.code, windowsVirtualKeyCode: key.keyCode, nativeVirtualKeyCode: key.keyCode, modifiers: key.modifiers };
    await send("Input.dispatchKeyEvent", { type: key.text ? "keyDown" : "rawKeyDown", ...base, ...(key.text && { text: key.text, unmodifiedText: key.text }) });
    await send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    return true;
  }
  /** 往当前焦点里插入文字（已先点中输入框并选中旧内容）。 */
  async function insertText(text: string) { await send("Input.insertText", { text }); }
  /** 滚轮：在某点按像素滚动。 */
  async function wheel(at: Point, deltaX: number, deltaY: number) { await mouse("mouseWheel", at, { deltaX, deltaY }); }
  return { hover, click, drag, press, insertText, wheel };
}

type AimStep = { action: string; value?: string };
/** 哪些步骤走可信输入：指针类、填写；按键要是认得出的键名。其余（滚动、上传、下拉框……）照旧在页面里做。 */
export function canTrust(step: AimStep): boolean {
  if (["click", "hover", "double_click", "right_click", "drag", "fill"].includes(step.action)) return true;
  return step.action === "press_key" && parseKey(step.value ?? "Enter") !== null;
}
/** 页面给了坐标（或已聚焦）之后，按步骤发对应的可信事件。 */
export async function performAim(input: ReturnType<typeof createCdpInput>, aim: { from?: Point; to?: Point; focus?: boolean }, step: AimStep,
  wait: (ms: number) => Promise<void>): Promise<void> {
  const need = (p?: Point) => { if (!p) throw new Error("页面没有给出操作坐标"); return p; };
  if (step.action === "click") await input.click(need(aim.from));
  else if (step.action === "double_click") await input.click(need(aim.from), { count: 2 });
  else if (step.action === "right_click") await input.click(need(aim.from), { button: "right" });
  else if (step.action === "hover") await input.hover(need(aim.from));
  else if (step.action === "drag") await input.drag(need(aim.from), need(aim.to), wait);
  else if (step.action === "press_key") { if (!(await input.press(step.value ?? "Enter"))) throw new Error(`认不出按键 ${step.value}`); }
  // 旧内容已在页面里选中：插入新文字就覆盖了；要清空就按一次 Delete。
  else if (step.action === "fill") { if (step.value) await input.insertText(step.value); else await input.press("Delete"); }
  else throw new Error(`可信输入不支持 ${step.action}`);
}
