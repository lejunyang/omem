import { afterEach, expect, it, vi } from "vitest";
import { phoneClient } from "../../../../src/adapters/remote/emulator/client.ts";

const theme = "Android's look is not in place yet (the image's look service is applying the light look); try again when it is";
const moving = "android did not quieten for a snapshot: the renderer and the scanout did not go idle for 500 ms within 5000 ms";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Save = { outcome: string; error?: string };
function phone(next: () => Save) {
  vi.useFakeTimers();
  const sent: { state?: { phase: string }; result?: unknown; failed?: boolean; reason?: string }[] = [];
  const phoneSaves: Save[] = [{ outcome: "saved" }];
  const click = vi.fn(() => phoneSaves.push(next()));
  let ws: Control;
  class Control {
    static OPEN = 1;
    readyState = 1;
    onmessage?: (e: { data: string }) => Promise<void>;
    constructor() { ws = this; }
    send(data: string) { sent.push(JSON.parse(data)); }
  }
  vi.stubGlobal("location", new URL("https://example.org/phone/example/"));
  vi.stubGlobal("history", { replaceState() {} });
  vi.stubGlobal("document", {
    querySelector: (id: string) => id === "#row-save" ? { click } : id === "#fb" ? { width: 1080, height: 1920 } : null,
  });
  vi.stubGlobal("crossOriginIsolated", true);
  vi.stubGlobal("WebSocket", Control);
  vi.stubGlobal("window", {
    vm: { memoryMiB: 3072 },
    android: { facts: { phoneSaves }, marks: { touchable: 1 }, state: { stage: "running" } },
  });
  phoneClient(false, false, 3072, false);
  const done = ws!.onmessage!({ data: JSON.stringify({ id: "save", action: { kind: "save" } }) });
  return { click, sent, done, ws: ws! };
}

it("waits for the first Android theme and a still display within a single save request", async () => {
  const reasons = [theme, moving];
  const { click, sent, done } = phone(() => reasons.length ? { outcome: "refused", error: reasons.shift() } : { outcome: "saved" });
  await vi.advanceTimersByTimeAsync(15000);
  await done;
  expect(click).toHaveBeenCalledTimes(3);
  expect(sent.filter(m => m.state).map(m => m.state!.phase)).toEqual(["saving", "ready"]);
  expect(sent.at(-1)).toEqual({ id: "save", result: { saved: true } });
});

it("gives up on a moving screen and only reports a fixed reason", async () => {
  const { click, sent, done } = phone(() => ({ outcome: "refused", error: moving }));
  await vi.advanceTimersByTimeAsync(40000);
  await done;
  expect(click).toHaveBeenCalledTimes(6);
  expect(sent.at(-1)).toEqual({ id: "save", failed: true, reason: "display" });
});

it.each([
  { outcome: "refused", error: "disk is full" },
  { outcome: "refused", error: moving + "; and the undo failed: app busy" },
  { outcome: "cancelled: the saved phone is kept" },
])("does not retry a cancelled or failed write ($outcome)", async result => {
  const { click, sent, done } = phone(() => result);
  await vi.advanceTimersByTimeAsync(500);
  await done;
  expect(click).toHaveBeenCalledTimes(1);
  expect(sent.at(-1)).toEqual({ id: "save", failed: true });
});

it("does not start another attempt once the phone has disconnected", async () => {
  const { click, sent, done, ws } = phone(() => ({ outcome: "refused", error: theme }));
  await vi.advanceTimersByTimeAsync(500);
  ws.readyState = 3;
  await vi.advanceTimersByTimeAsync(6000);
  await done;
  expect(click).toHaveBeenCalledTimes(1);
  expect(sent.some(m => m.result)).toBe(false);
});
