import { existsSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, expect, vi } from "vitest";
import { FRONT_AFTER_MS, receive } from "../../../src/kernel/agent/session/inbox.ts";
import { releaseAll } from "../../../src/kernel/agent/session/sessions.ts";
import { run } from "../../../src/core/db.ts";
import { boot } from "../../../src/main.ts";
import { readyHome } from "../../helpers.ts";

export async function frontFixture() {
  const home = mkdtempSync(join(tmpdir(), "omem-front-"));
  const log = join(home, "prompts.jsonl");
  const toolsLog = join(home, "tools.jsonl");
  const steerLog = join(home, "steer.jsonl");
  writeFileSync(join(home, "config.json"), JSON.stringify({
    interactiveConcurrency: 4,
    agents: { default: "fake", profiles: [{ id: "fake", transport: "acp", command: process.execPath,
      args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", FAKE_STEER: "1", FAKE_FRONT_GATE: home, FAKE_PROMPT_LOG: log, FAKE_TOOL_LOG: toolsLog, FAKE_STEER_LOG: steerLog } }] },
    sessions: { mergeMs: 0, liveMinutes: 5 },
    lark: { ownerOpenId: "ou_owner", appId: "cli_bot" },
  }));
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  afterAll(async () => { await releaseAll(); await server.close(); });

  const release = (key: string) => writeFileSync(join(home, key + ".go"), "");
  const ready = (key: string) => vi.waitFor(() => expect(existsSync(join(home, key + ".ready"))).toBe(true), { timeout: 15_000 });
  const age = (id: string) => run(app.db, "update runs set started_at=? where id=?", new Date(Date.now() - FRONT_AFTER_MS).toISOString(), id);
  const channel = (key: string) => ({ channel: "front-test", chatId: key, mergeMs: 0 });
  const held = async (key: string, old = true) => {
    const first = await receive(app, { userId: "owner", ...channel(key), text: `查清项目 A 的退款差异 @hold ${key}` });
    await ready(key);
    if (old) await age(first.runId!);
    return { id: first.runId!, thread: first.thread.id, messageId: first.messageId!, unlock: () => release(key) };
  };
  const prompts = () => readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line) as string);

  const frontWaiting = async () => {
    await ready("front-wait");
    unlinkSync(join(home, "front-wait.ready"));
  };
  const lastCall = () => JSON.parse(readFileSync(toolsLog, "utf8").trim().split("\n").at(-1)!) as { name: string; answer: string; tools: string[] };
  return { app, server, lastCall, steerLog, release, ready, age, channel, held, prompts, frontWaiting };
}
