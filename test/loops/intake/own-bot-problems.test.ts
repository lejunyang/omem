import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../../../src/core/app.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { registerChannel } from "../../../src/kernel/channels/registry.ts";
import { larkChannelInstance } from "../../../src/adapters/channels/lark/channel/instance.ts";
import { followProblemMessages, trackProblem } from "../../../src/loops/intake/listen-problems.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { testApp, testHome, testLarkConfig } from "../../helpers.ts";

let app: App;
const undos: (() => void)[] = [];
afterEach(async () => {
  for (const undo of undos.splice(0)) undo();
  await app.events.emit("close"); app.db.close(); rmSync(app.home, { force: true, recursive: true });
  syncModules({ modules: { disabled: [] } });
});
afterEach(() => new Promise<void>(resolve => setImmediate(resolve)));

async function setup(main: boolean, disabled = false) {
  app = await testApp(await testHome({ modules: { disabled: disabled ? ["lark"] : [] } }));
  testLarkConfig(app).appId = "cli_main";
  testLarkConfig(app).bots.push({ id: "helper", enabled: true, appId: "cli_helper", agent: "assistant" });
  if (main) undos.push(registerChannel(app, larkChannelInstance(app, "main")));
  if (!disabled) undos.push(registerChannel(app, larkChannelInstance(app, "helper")));
  const handling = await createRun(app, { userId: "owner", kind: "agent", title: "项目 A 问题", input: { spec: "assistant", task: "检查项目 A", mention: { chatId: "oc_project" } } });
  await trackProblem(app, handling.id, { title: "项目 A 等待确认", state: "waiting", awaiting: "小王确认", done_when: "确认已完成" });
}
async function follow(senderId?: string, botOpenId?: string) {
  return followProblemMessages(app, "oc_project", [{ id: "om_next", time: String(Date.now() + 1000), senderId }], { botOpenId });
}

describe("问题跟进的自有机器人", () => {
  it("主实例排除主应用和传入的 botOpenId，额外应用仍触发跟进", async () => {
    await setup(true);
    expect(await follow("cli_main")).toBe(0);
    expect(await follow("ou_main", "ou_main")).toBe(0);
    expect(await follow("cli_helper")).toBe(1);
  });
  it("只有额外实例时只按 botOpenId 排除，配置的主应用仍触发跟进", async () => {
    await setup(false);
    expect(await follow("ou_main", "ou_main")).toBe(0);
    expect(await follow("cli_main")).toBe(1);
  });
  it("模块关闭时保留 botOpenId 回退，不读取旧主应用配置", async () => {
    await setup(false, true);
    expect(await follow("ou_main", "ou_main")).toBe(0);
    expect(await follow("cli_main")).toBe(1);
  });
  it("没有发送人 id 的新消息继续触发跟进", async () => {
    await setup(true);
    expect(await follow()).toBe(1);
  });
});
