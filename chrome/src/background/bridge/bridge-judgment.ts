import type { BridgeJudgment, BridgePending, JudgeInput } from "../../shared/bridge/bridge-protocol.ts";

export interface JudgmentDeps {
  judge(input: JudgeInput): Promise<BridgeJudgment>;
  pending(): Promise<BridgePending[]>;
  presence(): Promise<boolean>;
  checkpoint(): Promise<void>;
  wait(): Promise<void>;
  now(): number;
  record(result: BridgeJudgment): Promise<void>;
  pendingState(askId: string): Promise<void>;
}
/** pending 消失只触发重判，不能据此当成批准；一次授权由宿主按原请求摘要消费。 */
export async function awaitBridgeJudgment(original: Omit<JudgeInput, "presence">, deadline: number, deps: JudgmentDeps): Promise<void> {
  let askId: string | undefined;
  while (deps.now() < deadline) {
    await deps.checkpoint();
    const result = await deps.judge({ ...original, ...(askId && { askId }), presence: await deps.presence() });
    await deps.record(result);
    await deps.checkpoint();
    if (deps.now() >= deadline) throw new Error("写请求审批超时，未发送");
    if (result.decision === "allow") return;
    if (result.decision === "deny") throw new Error(result.message ?? "omem 已拒绝这次写请求，未发送");
    if (!result.askId) throw new Error("omem 没有返回审批编号，未发送");
    askId = result.askId;
    await deps.pendingState(askId);
    while (deps.now() < deadline) {
      await deps.wait(); await deps.checkpoint();
      const pending = await deps.pending();
      if (!pending.some(p => p.askId === askId)) break;
    }
  }
  throw new Error("写请求审批超时，未发送");
}
