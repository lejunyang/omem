import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { openAcp } from "../../../../src/kernel/agent/acp/acp.ts";
import { compactionWatch, MAX_HANDOVERS } from "../../../../src/kernel/agent/acp/compaction.ts";
import { runAcp } from "../../../../src/kernel/agent/acp/run-acp.ts";
import { setKey, useKeyHome } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { keyBudget } from "../../../../src/kernel/agent/ai/key-budget.ts";
import { codexArgs } from "../../../../src/kernel/agent/backends/cli.ts";
import { agentProfileSchema, configSchema, keyedModelEnv, keyedProfiles } from "../../../../src/core/config.ts";
import type { AgentEvent } from "../../../../src/kernel/agent/types.ts";

type Limits = { tpm?: number; compactAt?: number; compactTimes?: number; models?: Record<string, { tpm: number }> };
/** FAKE_MODE=long: every session grows by 20K a step, compacts itself at the limit it was launched with, and needs FAKE_STEPS steps. */
const long = (limits: Limits | undefined, steps: number, log = join(mkdtempSync(join(tmpdir(), "omem-compact-")), "prompts.log")) => {
  const profile = agentProfileSchema.parse({ id: "codex@example", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")],
    env: { FAKE_MODE: "long", FAKE_STEPS: String(steps), FAKE_PROMPT_LOG: log }, model: "ep-example", keyRef: "example", keyVars: ["OMEM_AI_KEY"], keyModels: ["ep-example"], ...(limits ? { keyLimits: limits } : {}) });
  return { profile, prompts: () => readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string) };
};
const turn = async (p: ReturnType<typeof long>, extra = {}) => {
  const events: AgentEvent[] = [];
  const result = await runAcp(p.profile, { cwd: process.cwd(), prompt: "整理本月的报销材料", ...extra }, (e) => events.push(e));
  const said = events.flatMap((e) => e.type === "status" ? [e.text] : []);
  return { result, events, said, sessions: new Set(events.flatMap((e) => e.type === "session" ? [e.sessionId] : [])).size };
};

describe("how much context a rate-limited key carries", () => {
  it("works the threshold out from the model's tokens per minute, within what the window allows", () => {
    const of = (keyLimits: Limits | undefined, window?: number) => keyBudget({ keyLimits, model: "ep-a" }, window);
    expect(of(undefined)).toBeNull();
    expect(of({ compactAt: 90_000 })).toBeNull(); // no token cap: the backend decides as before
    expect(of({ tpm: 500_000 })).toEqual({ compactAt: 125_000, times: 3 });
    expect(of({ tpm: 500_000, models: { "ep-a": { tpm: 100_000 } } })).toEqual({ compactAt: 100_000, times: 3 });
    expect(of({ tpm: 500_000, compactAt: 80_000, compactTimes: 1 })).toEqual({ compactAt: 80_000, times: 1 });
    expect(of({ tpm: 500_000, compactAt: 0 })).toBeNull();
    // Plenty of tokens, or a small window: the backend's own threshold comes first.
    expect(of({ tpm: 2_000_000 }, 256_000)).toBeNull();
    expect(of({ tpm: 500_000 }, 128_000)).toBeNull();
  });

  it("launches each backend of the key with it, and leaves keys without a token cap alone", () => {
    const provider = (limits?: Limits) => configSchema.parse({ ai: { providers: [{ id: "example", kind: "ark", models: ["ep-a"], backends: ["codex", "codex-cli", "claude"], limits }] } });
    const by = (limits?: Limits) => Object.fromEntries(keyedProfiles(provider(limits)).map((p) => [p.id, p]));
    const limited = by({ tpm: 500_000 }), free = by();
    expect(JSON.parse(keyedModelEnv(limited["codex@example"]).CODEX_CONFIG)).toMatchObject({ model_provider: "omem-key", model_auto_compact_token_limit: 125_000 });
    expect(keyedModelEnv(free["codex@example"])).toEqual({});
    expect(codexArgs(limited["codex-cli@example"], { cwd: ".", prompt: "" })).toContain("model_auto_compact_token_limit=125000");
    expect(codexArgs(free["codex-cli@example"], { cwd: ".", prompt: "" }).join(" ")).not.toContain("auto_compact");
    expect(keyedModelEnv(limited["claude@example"])).toMatchObject({ ANTHROPIC_MODEL: "ep-a", CLAUDE_CODE_AUTO_COMPACT_WINDOW: "158000" });
    expect(keyedModelEnv(free["claude@example"])).not.toHaveProperty("CLAUDE_CODE_AUTO_COMPACT_WINDOW");
  });

  it("counts a compaction once however it is reported, and stops only between two tool calls", () => {
    const watch = compactionWatch({ compactAt: 100_000, times: 2 }), seen: AgentEvent[] = [];
    const say = (u: Record<string, unknown>) => watch.update(u as never, (e) => seen.push(e));
    watch.begin();
    watch.usage(101_000);
    say({ sessionUpdate: "compaction_update", compactionId: "a", status: "in_progress" });
    say({ sessionUpdate: "compaction_update", compactionId: "a", status: "completed" });
    say({ sessionUpdate: "compaction_update", compactionId: "a", status: "completed" });
    say({ sessionUpdate: "tool_call", toolCallId: "c", title: "Compact conversation", status: "in_progress" });
    expect(say({ sessionUpdate: "tool_call_update", toolCallId: "c", status: "completed" })).toBe(false);
    expect(seen.map((e) => e.type === "status" && e.compact)).toEqual([{ times: 1, used: 101_000 }, { times: 2 }]);
    // Codex: the context after the compaction comes before the compaction itself.
    const late = compactionWatch({ compactAt: 100_000, times: 3 }), told: AgentEvent[] = [];
    for (const n of [60_000, 101_000, 88_000, 29_000]) late.usage(n);
    late.update({ sessionUpdate: "compaction_update", compactionId: "b", status: "completed" } as never, (e) => told.push(e));
    expect(told).toMatchObject([{ text: "上下文到 101K，压缩了第 1 次，剩 29K（最多 3 次）", compact: { times: 1, used: 101_000 } }]);
    // Full a third time while two calls run side by side: the second one is let finish.
    say({ sessionUpdate: "tool_call", toolCallId: "1", title: "read", status: "in_progress" });
    say({ sessionUpdate: "tool_call", toolCallId: "2", title: "read", status: "in_progress" });
    watch.usage(92_000);
    expect(say({ sessionUpdate: "tool_call_update", toolCallId: "1", status: "completed" })).toBe(false);
    expect(say({ sessionUpdate: "tool_call_update", toolCallId: "2", status: "completed" })).toBe(true);
    expect(watch.asked()).toBe(true);
    // No budget (a key without a token cap): counted, never stopped.
    const free = compactionWatch(null);
    free.usage(400_000);
    free.update({ sessionUpdate: "tool_call", toolCallId: "1", status: "in_progress" }, () => {});
    expect(free.update({ sessionUpdate: "tool_call_update", toolCallId: "1", status: "completed" }, () => {})).toBe(false);
    expect(free.worn()).toBe(false);
  });
});

describe("a long task on a rate-limited key", () => {
  beforeAll(() => {
    const home = mkdtempSync(join(tmpdir(), "omem-compact-home-"));
    useKeyHome(home);
    setKey(home, "example", "example-key");
  });

  it("compacts within the limit and finishes in the same session", async () => {
    const p = long({ tpm: 400_000 }, 8);
    const { result, said, sessions, events } = await turn(p);
    expect(result.text).toContain("做完了");
    expect(sessions).toBe(1);
    expect(said.filter((t) => t.includes("压缩了第"))).toEqual(["上下文到 100K，压缩了第 1 次（最多 3 次）"]);
    expect(Math.max(...events.flatMap((e) => e.type === "usage" ? [e.used] : []))).toBeLessThanOrEqual(100_000);
  });

  it("hands over to a new session once it is full after the last compaction, and keeps the handover out of the answer", async () => {
    const p = long({ tpm: 400_000, compactTimes: 1 }, 12);
    const { result, events, said, sessions } = await turn(p);
    expect(sessions).toBe(2);
    expect(result.text).toBe("做完了，共 12 步。");
    expect(events.flatMap((e) => e.type === "text" ? [e.text] : []).join("")).toBe("做完了，共 12 步。");
    expect(said.find((t) => t.includes("换第 2 个会话"))).toMatch(/交接：\n交接：做到第 \d+ 步/);
    const [first, ask, second] = p.prompts();
    expect(first).toBe("整理本月的报销材料");
    expect(ask).toMatch(/^\[omem\] 这个会话的上下文已经压缩过 1 次.*写一份交接/s);
    // The new session gets the handover and the whole task.
    expect(second).toMatch(/<handover>\n交接：做到第 \d+ 步\n<\/handover>/);
    expect(second).toContain("整理本月的报销材料");
  });

  it("moves on a limited number of times, then ends with what there is", async () => {
    const p = long({ tpm: 400_000, compactTimes: 0 }, 1000);
    const { result, sessions } = await turn(p);
    expect(sessions).toBe(MAX_HANDOVERS + 1);
    expect(result.text).toContain("先写到这里");
    expect(p.prompts().at(-1)).toContain("这一轮就做到这里");
    // Everything already sent through tools: it may end without a word instead of posting a summary.
    expect(p.prompts().at(-1)).toContain("只调 stay_quiet 结束");
  });

  it("in a conversation answers with what it has, and says the session is worn", async () => {
    const p = long({ tpm: 400_000, compactTimes: 0 }, 1000);
    const handle = await openAcp(p.profile, { cwd: process.cwd() });
    try {
      const r = await handle.prompt("看一下这份材料", () => {});
      expect(r).toMatchObject({ worn: true, stopReason: "end_turn" });
      expect(r.reply ?? r.text).toContain("先写到这里");
    } finally { handle.close(); }
  });

  it("leaves a key without a token cap to the backend", async () => {
    const { result, sessions, said } = await turn(long(undefined, 12));
    expect(result.text).toContain("做完了");
    expect(sessions).toBe(1);
    expect(said.some((t) => t.includes("压缩"))).toBe(false);
  });
});
