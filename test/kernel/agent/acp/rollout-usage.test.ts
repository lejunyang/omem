import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { rolloutReader } from "../../../../src/kernel/agent/acp/rollout-usage.ts";
import { testApp } from "../../../helpers.ts";

it("只读当前账号和当前会话本轮的分项，过期、上下文快照、损坏和其他设备都不补", async () => {
  const app = await testApp();
  try {
    const id = "00000000-0000-7000-8000-000000000001";
    const dir = join(app.home, "cli", "sessions", "1970", "01", "01");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "rollout-date-" + id + ".jsonl");
    const profile = agentProfileSchema.parse({ id: "traex", transport: "acp", command: "traex", env: {} });
    const env = { TRAE_HOME: app.home };
    const read = rolloutReader(profile, app.home, id, env)!;
    const at = Date.now() - 20;
    const count = { input_tokens: 5, output_tokens: 3, cached_input_tokens: 2, total_tokens: 8 };
    const payload = { thread_id: id, turn_id: "b", turn_token_usage: count, thread_token_usage: count };
    const record = (fields = payload) => JSON.stringify({ type: "token_usage_record", timestamp: new Date(at).toISOString(), payload: fields });
    writeFileSync(path, record());
    expect(await read(at - 1, null)).toMatchObject({ input: 5, output: 3, cached: 2 });
    expect(await read(at + 1, null)).toBeUndefined();
    expect(rolloutReader({ ...profile, peer: { id: "remote", agent: "traex" } }, app.home, id, env)).toBeUndefined();
    const isolated = { ...profile, ownAccount: { home: app.home, env: { TRAE_HOME: join(app.home, "member") } } };
    expect(await rolloutReader(isolated, app.home, id, env)!(at - 1, null)).toBeUndefined();
    const other = { ...profile, ownAccount: { home: app.home, env: {} } };
    expect(await rolloutReader(other, app.home, id, env)!(at - 1, null)).toBeUndefined();
    for (const invalid of [
      record() + '\n{"type":"event_msg","payload":{"type":"task_complete","turn_id":"another"}}',
      record({ ...payload, thread_id: "other" }), record({ ...payload, turn_token_usage: { ...count, cached_input_tokens: 9 } }),
      '{"type":"usage","used":9999}', '{"type":"token_usage_record",',
      record() + '\n{"type":"event_msg","payload":{"type":"task_started"}}',
    ]) {
      writeFileSync(path, invalid);
      expect(await read(at - 1, null)).toBeUndefined();
    }
  } finally { app.db.close(); }
});

it("Claude 缺报时同一请求只加一次，之前的请求、其他会话和子任务都不计", async () => {
  const app = await testApp();
  try {
    const id = "00000000-0000-4000-8000-000000000002";
    const path = join(app.home, "projects", app.home.replace(/[^a-zA-Z0-9]/g, "-"));
    mkdirSync(path, { recursive: true });
    const file = join(path, id + ".jsonl");
    const profile = agentProfileSchema.parse({ id: "claude", transport: "acp", command: "claude-agent-acp", env: {} });
    const read = rolloutReader(profile, app.home, id, { CLAUDE_CONFIG_DIR: app.home })!;
    const now = Date.now();
    const row = (requestId: string, extra = {}, input = 2) => JSON.stringify({
      type: "assistant", sessionId: id, timestamp: new Date(now).toISOString(), requestId,
      message: { usage: { input_tokens: input, cache_read_input_tokens: 7, cache_creation_input_tokens: 1, output_tokens: 3 } }, ...extra,
    });
    writeFileSync(file, [row("old", { timestamp: new Date(now - 50).toISOString() }), row("a"), row("a"),
      row("b"), row("c", { isSidechain: true }), row("d", { sessionId: "other" })].join("\n"));
    expect(await read(now - 1, null)).toEqual({ type: "tokens", source: "rollout", input: 20, output: 6, cached: 14 });
    expect(await read(now - 1, { input: 300, output: 13 })).toBeUndefined();
    for (const invalid of [row(""), row("a", {}, 4), row("a", {}, -1)]) {
      writeFileSync(file, row("a") + "\n" + invalid);
      expect(await read(now - 1, null)).toBeUndefined();
    }
  } finally { app.db.close(); }
});
