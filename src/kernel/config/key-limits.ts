import { z } from "zod";

const aiMinuteLimits = {
  rpm: z.number().int().positive().optional().describe("每分钟最多发出的请求数"),
  tpm: z.number().int().positive().optional().describe("每分钟输入和输出的 token 总数"),
};

/** What one API key may send a minute, and how its work keeps within that (`ai.providers[].limits`). */
export const keyLimitsSchema = z.object({
  ...aiMinuteLimits,
  models: z.record(z.string().min(1).max(200), z.object(aiMinuteLimits).strict()).optional()
    .describe("按请求中的模型名或接入点 ID 覆盖 RPM / TPM，未填的字段继承上面的值"),
  /**
   * Background work (no one waiting on the answer): how long one request may wait in the minute
   * queue and keep retrying after the provider refuses it, before omem passes the refusal on.
   * Unset: 30 minutes. Answers wait at most 90 seconds and then move to another AI.
   */
  backgroundWaitMinutes: z.number().int().min(1).max(720).optional()
    .describe("后台任务按限额排队、被拒后重试的最长分钟数，不填为 30"),
  /**
   * With a TPM cap: compact a session's context at this many tokens, 0 to leave it to the backend.
   * Unset: worked out from the TPM (kernel/agent/ai/key-budget.ts).
   */
  compactAt: z.union([z.literal(0), z.number().int().min(20_000).max(2_000_000)]).optional()
    .describe("有 TPM 上限时，会话的上下文到多少 token 就压缩；不填按 TPM 算，0 为交给后端自己决定"),
  /** How often one session may be compacted before the work moves to a new session with a handover. */
  compactTimes: z.number().int().min(0).max(20).optional()
    .describe("一个会话最多压缩几次，再满就写交接、换新会话接着做，不填为 3"),
}).strict();
export type KeyLimits = z.infer<typeof keyLimitsSchema>;
