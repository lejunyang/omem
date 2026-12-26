import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import WebSocket from "ws";
import { applyBrowserLogin } from "../../../../src/adapters/remote/browser/login.ts";

function fixture(frame: { frame: { url: string }; childFrames?: unknown[] } = { frame: { url: "about:blank" } }, fail = false) {
  const ctrl = new AbortController();
  const expiresAt = Date.now() + 60_000;
  const prepared = {
    lease: { signal: ctrl.signal, valid: async () => !ctrl.signal.aborted },
    origin: "https://login.example.test",
    cookies: [{ name: "session", value: "synthetic", path: "/", sameSite: "Strict" as const, expiresAt }],
  };
  const events = new EventEmitter();
  const send = vi.fn((raw: string) => {
    const { id, method } = JSON.parse(raw);
    const result = method === "Page.getFrameTree" ? { frameTree: frame } : {};
    const response = fail && method === "Network.setCookies" ? { id, error: { message: "synthetic" } } : { id, result };
    queueMicrotask(() => {
      events.emit("message", JSON.stringify({ method: "Page.loadEventFired" }));
      events.emit("message", JSON.stringify(response));
    });
  });
  const socket = Object.assign(events, { readyState: WebSocket.OPEN, send }) as unknown as WebSocket;
  const calls = () => send.mock.calls.map(([raw]) => JSON.parse(raw));
  return { install: () => applyBrowserLogin(socket, prepared), prepared, ctrl, calls, expiresAt, socket };
}

it("只在空白页设置登录主机的安全 Cookie，用完立即丢弃材料", async () => {
  const f = fixture();
  await f.install();
  expect(f.socket.listenerCount("message")).toBe(0);
  expect(f.calls()).toEqual([
    { id: expect.any(Number), method: "Page.getFrameTree", params: {} },
    { id: expect.any(Number), method: "Network.setCookies", params: { cookies: [{
      name: "session", value: "synthetic", path: "/", url: "https://login.example.test/",
      secure: true, httpOnly: true, sameSite: "Strict", expires: f.expiresAt / 1000,
    }] } },
  ]);
  expect(f.prepared.cookies).toEqual([]);
});

it("页面已经跳转、有子框架或授权已撤销时，不传登录材料", async () => {
  const stopped = fixture();
  stopped.ctrl.abort();
  for (const f of [stopped, fixture({ frame: { url: "https://shop.example.test" } }),
    fixture({ frame: { url: "about:blank" }, childFrames: [{}] })]) {
    await expect(f.install()).rejects.toThrow("没能安全地打开");
    expect(f.calls().some(r => r.method === "Network.setCookies")).toBe(false);
    expect(f.prepared.cookies).toEqual([]);
  }
});

it("浏览器拒绝设置时停止，错误不携带登录材料", async () => {
  const f = fixture(undefined, true);
  await expect(f.install()).rejects.toThrow(/^没能安全地打开专用浏览器，请重新打开$/);
  expect(f.prepared.cookies).toEqual([]);
});

it("调试连接提前关闭时立即失败，移除监听并丢弃登录材料", async () => {
  const f = fixture();
  vi.mocked(f.socket.send).mockImplementationOnce(() => { f.socket.emit("close"); });
  await expect(f.install()).rejects.toThrow("没能安全地打开");
  expect(f.socket.listenerCount("message")).toBe(0);
  expect(f.prepared.cookies).toEqual([]);
});
