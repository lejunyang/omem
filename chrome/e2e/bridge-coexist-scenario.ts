import assert from "node:assert/strict";
import type { Page } from "playwright";
import type { startBridgeFixture } from "./bridge-fixture.ts";
import type { BrowserResult } from "../src/shared/bridge/bridge-protocol.ts";
import { readStore } from "./record-browser-commands.ts";
import type { RecordedRequest } from "../src/shared/recording/recording.ts";

/** 使用真实 Mock 配置消息与录制存储，检查拒绝发生在 Mock 命中和正文采集之前。 */
export async function coexistBridgeScenario(ext: Page, fixture: Awaited<ReturnType<typeof startBridgeFixture>>, tabId: number,
  result: (task: { taskId: string }) => Promise<BrowserResult>) {
  const command = async (op: string, extra = {}) => {
    const reply = await ext.evaluate(m => chrome.runtime.sendMessage(m), { type: "omem-mock:command", tabId, op, ...extra });
    assert.equal(reply.ok, true, JSON.stringify(reply)); return reply.value;
  };
  await command("state");
  await command("change", { mutation: { kind: "sets", ids: ["bridge-mock"] } });
  await command("change", { mutation: { kind: "override", setId: "bridge-mock", id: "write", value: "mocked" } });
  assert.equal((await ext.evaluate(tabId => chrome.runtime.sendMessage({ type: "omem-record:start", tabId, goal: "判定、Mock 和录制顺序" }), tabId)).ok, true);
  try {
    const writes = fixture.writes.length;
    const allowed = await result(fixture.task("fetch", tabId, { path: "/write/allow", method: "POST", body: '{"value":1}' }));
    assert.equal(allowed.ok, true, JSON.stringify(allowed)); assert.match(String(allowed.result?.text), /mocked/);
    assert.equal(fixture.writes.length, writes);
    const hitsBefore = (await command("hits") as unknown[]).length;
    const denied = await result(fixture.task("fetch", tabId, { path: "/write/deny", method: "POST", body: '{"value":1}' }));
    assert.equal(denied.ok, false); assert.equal((await command("hits") as unknown[]).length, hitsBefore);
    const requests = await readStore(ext, "requests") as RecordedRequest[];
    assert.ok(requests.some(r => r.url.endsWith("/write/allow") && r.responseBody?.includes("mocked") && r.responseBody.includes("[REDACTED]")), JSON.stringify(requests));
    assert.equal(requests.some(r => r.url.endsWith("/write/deny")), false);
  } finally { await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-record:discard" })); }
}
