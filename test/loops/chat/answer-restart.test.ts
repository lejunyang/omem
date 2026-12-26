import { expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { createRun, getRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { recheckAnswer } from "../../../src/loops/chat/awareness.ts";

it("continues a saved answer check and returns its completed answer on another restart", async () => {
  const first = await testApp();
  const r = await createRun(first, { userId: "owner", kind: "agent", spaceId: "personal", title: "核对示例结论" });
  await setRunOutput(first, r.id, { awareness: { recheckedAt: new Date().toISOString(), pendingRecheck: { prompt: "按新材料核对旧结论", draft: "旧结论" } } });
  first.db.close();
  const next = await testApp(first.home);
  let calls = 0;
  const rerun = async (prompt: string) => { calls++; expect(prompt).toBe("按新材料核对旧结论"); return "更新后的结论"; };
  const ctx = { app: next, run: await getRun(next, r.id), event() {}, signal: new AbortController().signal };
  try {
    expect(await recheckAnswer(ctx, "另一个草稿", rerun)).toBe("更新后的结论");
    expect(await recheckAnswer(ctx, "旧结论", rerun)).toBe("更新后的结论");
    expect(calls).toBe(1);
    expect(((await getRun(next, r.id)).output.awareness as { pendingRecheck: unknown }).pendingRecheck).toBeNull();
  } finally { next.db.close(); }
});
