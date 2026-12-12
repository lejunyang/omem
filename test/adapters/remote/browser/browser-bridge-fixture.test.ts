import { expect, it } from "vitest";
import { startBridgeFixture } from "../../../../chrome/e2e/bridge-fixture.ts";

it("假通道在 poll 回包丢失后重发，ack 后不再重发；结果只唤醒原任务", async () => {
  const fixture = await startBridgeFixture();
  const post = (path: string, body: unknown) => fetch(fixture.origin + "/api/browser/bridge/" + path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const poll = () => fetch(fixture.origin + "/api/browser/bridge/poll").then(r => r.json());
  try {
    const task = fixture.task("tabs");
    const other = fixture.task("read", 1);
    expect((await poll()).tasks).toEqual([task, other]);
    expect((await poll()).tasks).toEqual([task, other]);
    await post("ack", { browser: "fixture", taskId: task.taskId });
    expect((await poll()).tasks).toEqual([other]);
    let received = false;
    const waiting = fixture.waitResult(task).then(result => { received = true; return result; });
    await post("result", { taskId: other.taskId, ok: true });
    expect(received).toBe(false);
    await post("result", { taskId: task.taskId, ok: false, error: "已停下" });
    expect(await waiting).toEqual({ ok: false, error: "已停下" });
    expect(await fixture.waitResult(task)).toEqual({ ok: false, error: "已停下" });
    expect((await poll()).tasks).toEqual([]);
  } finally { await fixture.close(); }
});

it("取消包只交一次，XHR timeout 等明确的原生请求事件并保持响应未结束", async () => {
  const fixture = await startBridgeFixture({ holdWrites: true });
  try {
    fixture.queue.push({ kind: "cancel", taskId: "cancelled", runId: "fixture" });
    const poll = () => fetch(fixture.origin + "/api/browser/bridge/poll").then(r => r.json());
    expect((await poll()).tasks).toHaveLength(1);
    expect((await poll()).tasks).toEqual([]);
    const abort = new AbortController();
    let finished = false;
    const request = fetch(fixture.origin + "/write/allow", { method: "POST", signal: abort.signal })
      .catch(() => undefined).finally(() => { finished = true; });
    await fixture.waitWrite("/write/allow");
    expect(fixture.writes).toEqual(["/write/allow"]);
    expect(finished).toBe(false);
    abort.abort();
    await request;
  } finally { await fixture.close(); }
});
