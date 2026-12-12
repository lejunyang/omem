import { afterEach, describe, expect, it, vi } from "vitest";
import { fingerprintWatchText } from "../../shared/watch/watch-text.ts";
import { normalizeWatchTask } from "../../shared/watch/watch-task.ts";
import { observeWatch, reportWatch } from "./watch-checks.ts";
import { reconcileWatches, watchApi } from "./watch-omem.ts";

afterEach(() => vi.unstubAllGlobals());

function fixture(baselineText: string) {
  const task = normalizeWatchTask({
    id: "watch-a", url: "https://example.test/orders?view=list", label: "项目 A",
    locator: { css: "#status" }, condition: "状态变化", intervalMinutes: 5, whenClosed: "skip",
    baselineText, owner: "connection-a"
  })!;
  const bodies: Array<Record<string, unknown>> = [];
  let online = true;
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    if (init.method === "GET") return Response.json({ watches: [] });
    if (init.body) bodies.push(JSON.parse(String(init.body)));
    if (!online) throw new Error("离线");
    // 与 omem 接口同样拒绝超长文字，避免只检查发出了请求却漏掉服务端拒绝。
    const body = bodies.at(-1)!;
    if ([body.baselineText, body.oldText, body.newText].some((text) => typeof text === "string" && text.length > 8000))
      return Response.json({ error: "文字超过 8000 字符" }, { status: 400 });
    return Response.json({ id: task.id, ruleId: "rule-a", eventId: "event-a" });
  }));
  return { task, bodies, api: watchApi({ base: "https://omem.example.test", token: "om_fixture" }),
    offline: () => { online = false; }, online: () => { online = true; } };
}

describe("观察发送的文字遮盖", () => {
  it("8000 字符基线含短 token 时，遮盖后的登记副本仍在接口上限内", async () => {
    const raw = "a".repeat(7992) + " token=x";
    const h = fixture(raw);
    expect(raw).toHaveLength(8000);
    await expect(h.api.register(h.task)).resolves.toMatchObject({ id: h.task.id, ruleId: "rule-a" });
    expect(h.bodies[0]!.baselineText).toHaveLength(8000);
    expect(h.bodies[0]!.baselineText).toBe("a".repeat(7992) + " token=[");
    expect(h.task.baselineText).toBe(raw);
  });

  it("8000 字符新旧文字含短 token 时，补发成功且本地原文和指纹不变", async () => {
    const oldText = "a".repeat(7992) + " token=x";
    const newText = "a".repeat(7992) + " token=y";
    const h = fixture(oldText);
    const old = await fingerprintWatchText(oldText);
    const next = await fingerprintWatchText(newText);
    expect(next.hash).not.toBe(old.hash);
    const original = { ...h.task, baselineHash: old.hash, ruleId: "rule-a" };
    const observed = observeWatch(original, { kind: "read", value: next }, 2).task;
    h.offline();
    const pending = await reportWatch(observed, h.api);
    const restored = normalizeWatchTask(JSON.parse(JSON.stringify(pending)))!;
    expect(restored).toMatchObject({ baselineText: newText, baselineHash: next.hash, pendingChange: { oldText, newText } });
    h.online();
    const reported = await reportWatch(restored, h.api);
    const changes = h.bodies.filter((body) => "newText" in body);
    expect(changes).toHaveLength(2);
    for (const body of changes) {
      expect(body.oldText).toHaveLength(8000);
      expect(body.newText).toHaveLength(8000);
      expect(body.oldText).not.toContain("token=x");
      expect(body.newText).not.toContain("token=y");
    }
    expect(reported).toMatchObject({ baselineText: newText, baselineHash: next.hash, pendingChange: undefined, lastChange: { eventId: "event-a" } });
    expect(observeWatch(reported, { kind: "read", value: next }, 3).task.pendingChange).toBeUndefined();
    expect(original.baselineText).toBe(oldText);
  });

  it.each([
    { raw: "状态正常 token=fixture-token Bearer fixture-bearer https://viewer:fixture-pass@example.test/orders?api_key=fixture-key&view=list",
      safe: "状态正常 token=[REDACTED] Bearer [REDACTED] https://example.test/orders?api_key=%5BREDACTED%5D&view=list" },
    { raw: '{ "state": "通过", "token": { "nested": "fixture-token" }, "url": "https://example.test/status?password=fixture-pass&view=list" }',
      safe: '{ "state": "通过", "token": "[REDACTED]", "url": "https://example.test/status?password=%5BREDACTED%5D&view=list" }' },
    { raw: "状态通过 https://example.test/status?view=list", safe: "状态通过 https://example.test/status?view=list" }
  ])("登记及旧新文字复用页面规则：$raw", async ({ raw, safe }) => {
    const h = fixture(raw);
    await h.api.register(h.task);
    const change = { at: 1, url: h.task.url, oldText: raw, newText: raw };
    await h.api.changed(h.task.id, change);
    expect(h.bodies[0]).toMatchObject({ baselineText: safe, url: h.task.url, locator: { css: "#status" } });
    expect(h.bodies[1]).toEqual({ ...change, at: new Date(1).toISOString(), oldText: safe, newText: safe });
    expect(h.task.baselineText).toBe(raw);
    expect(change.oldText).toBe(raw);
    expect(change.newText).toBe(raw);
  });

  it("仅密钥值变化仍按原文指纹上报，离线落盘与补发也不改变本地原文", async () => {
    const oldText = "状态通过 token=fixture-old";
    const newText = "状态通过 token=fixture-new";
    const h = fixture(oldText);
    const old = await fingerprintWatchText(oldText);
    const next = await fingerprintWatchText(newText);
    expect(next.hash).not.toBe(old.hash);
    const original = { ...h.task, baselineHash: old.hash, ruleId: "rule-a" };
    const observed = observeWatch(original, { kind: "read", value: next }, 2).task;
    expect(observed).toMatchObject({ baselineText: newText, pendingChange: { oldText, newText } });
    h.offline();
    const pending = await reportWatch(observed, h.api);
    const restored = normalizeWatchTask(JSON.parse(JSON.stringify(pending)))!;
    expect(restored).toMatchObject({ baselineText: newText, baselineHash: next.hash, pendingChange: { oldText, newText } });
    h.online();
    const reported = await reportWatch(restored, h.api);
    expect(h.bodies.filter((body) => "newText" in body)).toHaveLength(2);
    for (const body of h.bodies.filter((body) => "newText" in body)) {
      expect(body).toMatchObject({ oldText: "状态通过 token=[REDACTED]", newText: "状态通过 token=[REDACTED]" });
    }
    expect(reported).toMatchObject({ baselineText: newText, baselineHash: next.hash, pendingChange: undefined });
    const unchanged = observeWatch(reported, { kind: "read", value: next }, 3).task;
    expect(unchanged.pendingChange).toBeUndefined();
    expect(original.baselineText).toBe(oldText);
  });

  it("旧任务补登记遮盖上报基线，保留本地原文", async () => {
    const h = fixture("状态通过 api_key=fixture-key");
    const [result] = await reconcileWatches([h.task], { owner: "connection-a", api: h.api });
    expect(h.bodies[0]).toMatchObject({ baselineText: "状态通过 api_key=[REDACTED]" });
    expect(result).toMatchObject({ baselineText: "状态通过 api_key=fixture-key", ruleId: "rule-a" });
  });
});
