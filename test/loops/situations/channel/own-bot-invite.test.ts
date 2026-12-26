import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { run } from "../../../../src/core/db.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import * as inbox from "../../../../src/kernel/agent/session/inbox.ts";
import { registerChannel } from "../../../../src/kernel/channels/registry.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { larkChannelInstance } from "../../../../src/adapters/channels/lark/channel/instance.ts";
import { saveContext } from "../../../../src/loops/intake/listen.ts";
import { allowSituationInvite } from "../../../../src/loops/situations/chat.ts";
import { startSituation } from "../../../../src/loops/situations/instances.ts";
import { testApp, testHome, testLarkConfig } from "../../../helpers.ts";

let app: App;
let runId: string;
const undos: (() => void)[] = [];
beforeEach(() => {
  vi.spyOn(inbox, "receive").mockImplementation(async (app, input) => ({
    runId: (await createRun(app, { userId: input.userId, kind: "ask", title: "项目 A 跟进", lane: input.conversationId,
      input: { conversationId: input.conversationId } })).id,
  }) as Awaited<ReturnType<typeof inbox.receive>>);
});
afterEach(async () => {
  for (const undo of undos.splice(0)) undo();
  vi.restoreAllMocks(); await app.events.emit("close"); app.db.close(); rmSync(app.home, { force: true, recursive: true });
  syncModules({ modules: { disabled: [] } });
});
afterEach(() => new Promise<void>(resolve => setImmediate(resolve)));

async function setup(main: boolean, disabled = false) {
  app = await testApp(await testHome({ modules: { disabled: disabled ? ["lark"] : [] } }));
  testLarkConfig(app).appId = "cli_main";
  testLarkConfig(app).bots.push({ id: "helper", enabled: true, appId: "cli_helper", agent: "assistant" });
  if (main) undos.push(registerChannel(app, larkChannelInstance(app, "main")));
  if (!disabled) undos.push(registerChannel(app, larkChannelInstance(app, "helper")));
  const context = await saveContext(app, { userId: "owner", kind: "situation", name: "项目 A", note: "检查进度", knobs: { reply: "auto", firstLook: false } });
  const started = await startSituation(app, "owner", context.id, "项目 A 进度");
  runId = started.runId!;
  await run(app.db, "update situation_instances set chat_id=? where id=?", "oc_project", started.instance.id);
}
const invite = (bots: string[], chat_id = "oc_project") => allowSituationInvite(app, runId, "owner", { invites: [{ chat_id, bots }] });

describe("持续跟进邀请主机器人", () => {
  it("主实例允许主应用和 self，拒绝额外应用及其它群", async () => {
    await setup(true);
    await expect((() => invite(["cli_main"]))()).resolves.not.toThrow();
    await expect((() => invite(["self"]))()).resolves.not.toThrow();
    await expect(() => invite(["cli_helper"])).rejects.toThrow("只能邀请自己的机器人");
    await expect(() => invite(["self"], "oc_other")).rejects.toThrow("只能邀请到这一次绑定的群");
    await expect(() => invite(["self", "cli_main"])).rejects.toThrow("只能邀请自己的机器人");
  });
  it("只有额外实例时保留 self，不用额外实例扩大范围", async () => {
    await setup(false);
    await expect((() => invite(["self"]))()).resolves.not.toThrow();
    await expect(() => invite(["cli_main"])).rejects.toThrow("只能邀请自己的机器人");
    await expect(() => invite(["cli_helper"])).rejects.toThrow("只能邀请自己的机器人");
  });
  it("模块关闭时只保留 self 校验", async () => {
    await setup(false, true);
    await expect((() => invite(["self"]))()).resolves.not.toThrow();
    await expect(() => invite(["cli_main"])).rejects.toThrow("只能邀请自己的机器人");
  });
});
