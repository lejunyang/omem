import { ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import * as processes from "../../../../src/kernel/agent/egress/egress-run.ts";
import { runDoubaoCli } from "../../../../src/adapters/backends/doubao/doubao-cli.ts";
import { watchQueueLines } from "../../../../src/kernel/agent/acp/updates.ts";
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

it.each(["codex-cli", "claude-cli", "doubao-cli"])("keeps split UTF-8 in %s replies", async transport => {
  const text = "已收到 📦";
  const line = transport === "codex-cli" ? JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } })
    : transport === "claude-cli" ? JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }) : text;
  const child = Object.assign(new ChildProcess(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const launch = vi.spyOn(processes, "launchRun").mockImplementationOnce(async () => {
    setImmediate(() => {
      for (const byte of Buffer.from(line + "\n")) child.stdout.write(Buffer.from([byte]));
      child.stdout.end();
      child.emit("close", 0, null);
    });
    return child;
  });
  try {
    const profile = agentProfileSchema.parse({ id: "cli", transport, command: "fake-cli" });
    const run = transport === "doubao-cli" ? runDoubaoCli : runCli;
    expect((await run(profile, { cwd: process.cwd(), prompt: "x" }, () => {})).text).toBe(text);
  } finally { launch.mockRestore(); }
});

it("reads a split UTF-8 queue message without changing the ACP byte stream", () => {
  const stream = new PassThrough();
  const emit = vi.fn();
  watchQueueLines(stream, () => {}, emit, () => null);
  const update = { sessionUpdate: "queue_update", position: 8, message: "队列中" };
  const bytes = Buffer.from(JSON.stringify({ method: "session/update", params: { update } }) + "\n");
  for (const byte of bytes) stream.write(Buffer.from([byte]));
  stream.end();
  expect(emit).toHaveBeenCalledWith({ type: "queue", queued: true, position: 8, message: update.message });
  expect(stream.readableEncoding).toBeNull();
});
