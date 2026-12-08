import { afterEach, expect, test, vi } from "vitest";
import { pointTarget } from "./actuator-actions.ts";
import { elementAtPoint } from "./actuator-events.ts";
vi.mock("./actuator-events.ts", () => ({ elementAtPoint: vi.fn() }));
vi.mock("./actuator-dom.ts", () => ({ candidate: () => ({ css: "iframe" }) }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });
class FrameElement {
  src = "https://shop.example.test/start";
  contentWindow = { location: { href: "https://shop.example.test/final" } };
  offsetWidth = 300; offsetHeight = 200; clientLeft = 0; clientTop = 0;
  getBoundingClientRect() { return { left: 10, top: 20, width: 300, height: 200 }; }
}
test.each([false, true])("iframe 坐标优先用实际同源地址，跨域读取被拒时回退 src（%s）", crossOrigin => {
  const frame = new FrameElement();
  if (crossOrigin) Object.defineProperty(frame.contentWindow, "location", { get: () => { throw new DOMException("Blocked a frame", "SecurityError"); } });
  vi.stubGlobal("HTMLIFrameElement", FrameElement);
  vi.mocked(elementAtPoint).mockReturnValue(frame as unknown as Element);
  expect(pointTarget({ id: "point", action: "click", point: { x: 60, y: 70 } }).reply?.frameTarget)
    .toMatchObject({ url: crossOrigin ? frame.src : "https://shop.example.test/final", point: { x: 50, y: 50 } });
});
