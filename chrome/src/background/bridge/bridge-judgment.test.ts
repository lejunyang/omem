import { expect, test, vi } from "vitest";
import { awaitBridgeJudgment, type JudgmentDeps } from "./bridge-judgment.ts";
import type { BridgeJudgment } from "../../shared/bridge/bridge-protocol.ts";
function setup(decisions: BridgeJudgment[]) {
  let now = 0;
  const deps: JudgmentDeps = { judge: vi.fn(async () => decisions.shift()!), pending: vi.fn(async () => []), presence: async () => false,
    checkpoint: async () => {}, wait: async () => { now += 1; }, now: () => now, record: async () => {}, pendingState: async () => {} };
  const input = { browserId: "b", taskId: "task", runId: "run", method: "POST", url: "https://example.test/api", body: '{"value":1}' };
  return { deps, run: () => awaitBridgeJudgment(input, 5, deps) };
}
test("allow 才完成，deny 报出拒绝原因", async () => {
  await expect(setup([{ decision: "allow", reason: "presence" }]).run()).resolves.toBeUndefined();
  await expect(setup([{ decision: "deny", reason: "rule", message: "规则拒绝" }]).run()).rejects.toThrow("规则拒绝");
});
test("pending 列表消失后带同一原请求和 askId 重判，拒绝不发", async () => {
  const f = setup([{ decision: "pending", reason: "approval", askId: "ask" }, { decision: "deny", reason: "approval" }]);
  await expect(f.run()).rejects.toThrow("拒绝");
  expect(f.deps.judge).toHaveBeenLastCalledWith(expect.objectContaining({ askId: "ask", taskId: "task", body: '{"value":1}', presence: false }));
});
test("审批通过只结束一次，重判使用当前在场", async () => {
  const f = setup([{ decision: "pending", reason: "approval", askId: "ask" }, { decision: "allow", reason: "approval" }]);
  f.deps.presence = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await f.run(); expect(f.deps.judge).toHaveBeenCalledTimes(2);
  expect(f.deps.judge).toHaveBeenLastCalledWith(expect.objectContaining({ askId: "ask", presence: true }));
});
test("审批超时、断线或取消都以失败结束", async () => {
  const f = setup([{ decision: "pending", reason: "approval", askId: "ask" }]);
  f.deps.pending = async () => [{ askId: "ask", method: "POST", host: "example.test", path: "/", runId: "run", rule: null }];
  await expect(f.run()).rejects.toThrow("超时");
  const offline = setup([]); offline.deps.judge = async () => { throw new Error("断线"); };
  await expect(offline.run()).rejects.toThrow("断线");
  const cancelled = setup([{ decision: "allow", reason: "presence" }]); cancelled.deps.checkpoint = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error("取消"));
  await expect(cancelled.run()).rejects.toThrow("取消");
});
