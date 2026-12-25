import { expect, it, vi } from "vitest";
import { startServer } from "../../../../src/app/http/server.ts";
import { all } from "../../../../src/core/db.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { registerRelayClient, useRelayBase } from "../../../../src/kernel/agent/ai/ai-relay-addr.ts";
import { keyPaused, relayStats, setRelayFetchForTests } from "../../../../src/kernel/agent/ai/ai-relay.ts";
import * as availability from "../../../../src/kernel/agent/backends/availability.ts";
import { askModel } from "../../../../src/kernel/agent/backends/oneshot.ts";
import * as dispatch from "../../../../src/kernel/agent/run/dispatch.ts";
import * as notifications from "../../../../src/kernel/asks/notify.ts";
import { testApp, testHome } from "../../../helpers.ts";

it("回放的通用模型中转遇到 401 只记 P3 用量，不通知、不暂停密钥", async () => {
  const app = await testApp(await testHome({ ai: { providers: [{ id: "demo", kind: "openai", backends: ["codex"] }] } }));
  const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  try {
    setKey(app.home, "demo", "demo-key");
    vi.spyOn(availability, "backendAvailable").mockImplementation(async (...args) => args[0].id === "codex@demo");
    const notify = vi.spyOn(notifications, "notifyHost").mockImplementation(() => { throw new Error("回放发了通知"); });
    const upstream = vi.fn(async () => Response.json({ error: { code: "invalid_api_key" } }, { status: 401 }));
    setRelayFetchForTests(upstream);
    const statuses: number[] = [];
    vi.spyOn(dispatch, "runBackend").mockImplementation(async (_app, profile, request) => {
      const client = registerRelayClient(profile.id, vi.fn(), request.relay);
      try {
        const response = await server.inject({ method: "POST", url: "/api/ai/relay/demo/codex%40demo/openai/responses",
          headers: { authorization: `Bearer ${client.token}` }, payload: { model: "general" } });
        statuses.push(response.statusCode);
        throw new Error(response.body);
      } finally { client.close(); }
    });

    expect(await askModel(app, "项目 A 发布了吗？", { task: "rule-judge-replay", userId: "owner" })).toBeNull();
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(statuses).toEqual([401]);
    expect(notify).not.toHaveBeenCalled();
    expect(await keyPaused(app, "demo")).toBeNull();
    expect(relayStats(app, "demo")).toBeNull();
    expect(await all(app.db, "select site, task, lane, sends from model_sends")).toEqual([
      { site: "oneoff", task: "rule-judge-replay", lane: "P3", sends: 1 },
    ]);
  } finally {
    vi.restoreAllMocks();
    setRelayFetchForTests(null);
    useRelayBase(null);
    await server.close();
    app.db.close();
  }
});
