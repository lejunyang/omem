import { afterEach, expect, it, vi } from "vitest";
import { testApp, testLarkConfig, type TestLarkConfig, rested } from "../../../helpers.ts";
import { all } from "../../../../src/core/db.ts";
import { startLarkBot } from "../../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { saveLarkSecret } from "../../../../src/adapters/channels/lark/lark-setup.ts";
const callbacks = vi.hoisted(() => ({ value: null as null | { onReconnecting(): void; onReconnected(): void; onError(e: Error): void } }));
vi.mock("@larksuiteoapi/node-sdk", async original => {
  const actual = await original<Record<string, unknown>>();
  return { ...actual, Client: class { async request() { return {}; } },
    EventDispatcher: class { register() { return this; } },
    WSClient: class { constructor(opts: NonNullable<typeof callbacks.value>) { callbacks.value = opts; } async start() {} },
  };
});
afterEach(() => vi.restoreAllMocks());
it("records disconnect, reconnect and errors from the SDK callbacks", async () => {
  const app = await testApp();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  testLarkConfig(app).bots.push({ id: "probe", appId: "cli_fixture", enabled: true, agent: "assistant" } as TestLarkConfig["bots"][number]);
  saveLarkSecret(app.home, { appId: "cli_fixture", appSecret: "FAKE_SECRET_MARKER" });
  try {
    await startLarkBot(app, "probe");
    callbacks.value!.onReconnecting(); callbacks.value!.onReconnected(); callbacks.value!.onError(Error("fixture"));
    await rested();
    expect((await all<{ code: string }>(app.db, "select code from incidents order by rowid")).map(r => r.code)).toEqual(["ws-disconnected", "ws-reconnected", "ws-error"]);
    expect(console.warn).toHaveBeenCalledTimes(3);
  } finally { app.db.close(); }
});
