import { resolve } from "node:path";
import { expect, it } from "vitest";
import { cliTokens, runCli } from "../../../../src/kernel/agent/backends/cli.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import type { AgentEvent } from "../../../../src/kernel/agent/types.ts";

it("codex exec --json: its reasoning, each step's start and end, and the reply", async () => {
  const profile = agentProfileSchema.parse({ id: "cli", transport: "codex-cli", command: process.execPath, args: [resolve("test/fake-codex-cli.ts")] });
  const events: AgentEvent[] = [];
  const r = await runCli(profile, { cwd: process.cwd(), prompt: "x" }, (e) => events.push(e));
  expect(r.text).toContain("ok");
  expect(events.filter((e) => e.type === "thought").map((e) => (e as { text: string }).text)).toEqual(["先跑一下命令"]);
  const tools = events.filter((e): e is Extract<AgentEvent, { type: "tool" }> => e.type === "tool").map((e) => [e.id, e.title, e.status]);
  expect(tools).toEqual([
    ["item_2", "echo hi", "in_progress"],
    ["item_2", "echo hi", "completed"],
    ["item_3", "omem.search", "in_progress"],
    ["item_3", "omem.search", "failed"],
  ]);
  // turn.completed counts the cache inside input_tokens.
  expect(events.filter((e) => e.type === "tokens")).toEqual([{ type: "tokens", input: 13150, output: 5, cached: 9472 }]);
});

it("claude -p stream-json: thinking, each tool's start and its result", async () => {
  const profile = agentProfileSchema.parse({ id: "cc", transport: "claude-cli", command: process.execPath, args: [resolve("test/fake-claude-cli.ts")] });
  const events: AgentEvent[] = [];
  const r = await runCli(profile, { cwd: process.cwd(), prompt: "x" }, (e) => events.push(e));
  expect(r.text).toContain("ok");
  expect(events.some((e) => e.type === "thought" && e.text === "先看文件")).toBe(true);
  const tools = events.filter((e): e is Extract<AgentEvent, { type: "tool" }> => e.type === "tool").map((e) => [e.id, e.title, e.status]);
  expect(tools).toEqual([["tu_1", "Read", "in_progress"], ["tu_1", "Read", "completed"], ["tu_2", "Bash", "in_progress"], ["tu_2", "Bash", "failed"]]);
  // result.usage counts cache reads and writes apart from input_tokens.
  expect(events.filter((e) => e.type === "tokens")).toEqual([{ type: "tokens", input: 2 + 12422 + 11456, output: 4, cached: 11456 }]);
});

it("a CLI turn without usage records no tokens", async () => {
  const profile = agentProfileSchema.parse({ id: "cc", transport: "claude-cli", command: process.execPath, args: [resolve("test/fake-claude-cli.ts")], env: { FAKE_MODE: "echo" } });
  const events: AgentEvent[] = [];
  await runCli(profile, { cwd: process.cwd(), prompt: "x" }, (e) => events.push(e));
  expect(events.some((e) => e.type === "tokens")).toBe(false);
  expect(cliTokens({ type: "result", usage: { input_tokens: 1 } })).toBeNull();
});
