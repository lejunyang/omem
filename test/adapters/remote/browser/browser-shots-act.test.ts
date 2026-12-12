import { createServer } from "node:http";
import { expect, it } from "vitest";

const script = new URL("../../../../chrome/scripts/shots-act.mjs", import.meta.url).href;
const { createActApi } = await import(script);

it("操作截图假服务确认领取、重发和登录态判定与通道协议一致", async () => {
  const api = createActApi();
  const server = createServer((req, res) => { if (!api.handle(req, res)) { res.writeHead(404); res.end(); } });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = (path: string, body?: unknown) => fetch(origin + "/api/browser/bridge/" + path, {
    ...(body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
  }).then(r => r.json());
  try {
    const task = api.task(7, [{ id: "wait", action: "wait_for", locator: { css: "#absent" } }]);
    expect((await call("poll")).tasks).toEqual([task]);
    expect((await call("poll")).tasks).toEqual([task]);
    await call("ack", { taskId: task.taskId, browser: "fixture" });
    expect((await call("poll")).tasks).toEqual([]);
    const input = { taskId: task.taskId, runId: task.runId, method: "POST", presence: false,
      url: "omem-extension://shop.example.test/login-state/apply", body: '{"档案":"账号 A"}' };
    const decision = await call("judge", input);
    expect(decision.decision).toBe("pending");
    expect((await call("pending")).pending).toMatchObject([{ askId: decision.askId, path: "/login-state/apply", body: input.body }]);
    await fetch(origin + `/api/asks/${decision.askId}/answer`, { method: "POST", body: '{"approved":false}' });
    expect(await call("judge", { ...input, askId: decision.askId })).toMatchObject({ decision: "deny" });
    await call("result", { taskId: task.taskId, ok: false, error: "本人已停下任务" });
    expect(api.results.get(task.taskId)).toMatchObject({ ok: false, error: "本人已停下任务" });
    expect((await call("pending")).pending).toEqual([]);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
