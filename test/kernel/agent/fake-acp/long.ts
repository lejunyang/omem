import { existsSync } from "node:fs";
import type { Scenario } from "./scenario.ts";

/** Each session: tokens held, steps done (a new session starts from the handover's step), and whether its turn was cancelled. */
const state = new Map<string, { used: number; done: number; compactions: number; cancelled: boolean }>();
export const cancelLong = (sessionId: string) => { const s = state.get(sessionId); if (s) s.cancelled = true; };

/**
 * FAKE_MODE=long: a task of FAKE_STEPS tool calls, 20K tokens of context each. Compacts itself at the limit
 * in CODEX_CONFIG (model_auto_compact_token_limit) as Codex does, before the next step. Told by omem to write
 * a handover, or to write up what it has, it does. FAKE_GAP_FILE: after its first step it waits for that file
 * (a turn that spans a restart of omem).
 */
export async function longTask({ p, prompt, say, conn }: Scenario) {
  const id = p.sessionId, limit = JSON.parse(process.env.CODEX_CONFIG ?? "{}").model_auto_compact_token_limit ?? Infinity;
  const s = state.get(id) ?? { used: 20_000, done: Number(/做到第 (\d+) 步/.exec(prompt)?.[1] ?? 0), compactions: 0, cancelled: false };
  state.set(id, s);
  s.cancelled = false;
  const update = (u: unknown) => conn.sessionUpdate({ sessionId: id, update: u } as never);
  if (prompt.startsWith("[omem]")) {
    await say(prompt.includes("写一份交接") ? `交接：做到第 ${s.done} 步` : `先写到这里，做到第 ${s.done} 步。`);
    return { stopReason: "end_turn" as const };
  }
  while (s.done < Number(process.env.FAKE_STEPS)) {
    if (s.used >= limit) {
      s.used = 20_000;
      await update({ sessionUpdate: "compaction_update", compactionId: `${id}-${++s.compactions}`, status: "completed" });
    }
    const call = `step-${++s.done}`;
    s.used += 20_000;
    const returned = s.done === 1 ? process.env.FAKE_READ_RESPONSE : undefined;
    await update({ sessionUpdate: "tool_call", toolCallId: call, title: returned ? "read_source" : "读一份材料", kind: "read", status: "in_progress" });
    await update({ sessionUpdate: "usage_update", used: s.used, size: 256_000 });
    await update({ sessionUpdate: "tool_call_update", toolCallId: call, status: "completed",
      ...(returned && { content: [{ type: "content", content: { type: "text", text: returned } }] }) });
    // Where a cancel reaches it.
    await new Promise((done) => setTimeout(done, 15));
    while (s.done === 1 && process.env.FAKE_GAP_FILE && !existsSync(process.env.FAKE_GAP_FILE)) await new Promise((done) => setTimeout(done, 50));
    if (s.cancelled) return { stopReason: "cancelled" as const };
  }
  await say(`做完了，共 ${s.done} 步。`);
  return { stopReason: "end_turn" as const };
}
