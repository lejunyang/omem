import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { testApp, testLarkConfig } from "../../helpers.ts";
import { all } from "../../../src/core/db.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { deliverFirst, deliverDeep, firstLookCardSpec, type FirstLookInput } from "../../../src/kernel/agent/first-look/first-look.ts";
import { buildCard, setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import "../../../src/adapters/channels/lark/hooks/rules-cards.ts";

let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => { app = await testApp(); testLarkConfig(app).ownerOpenId = "ou_owner"; });
afterEach(() => { syncModules({}); setLarkClient(null); app.db.close(); });
it("先看一眼保留的按钮、表单和状态卡逐字段等于改造前 JSON", () => {
  const fixtures = JSON.parse(readFileSync(new URL("../../adapters/channels/lark/cards/rules-card-fixtures/looks.json", import.meta.url), "utf8"));
  for (const { body, buttons, note, expected } of fixtures) expect(buildCard(firstLookCardSpec(body, buttons, note) as never)).toEqual(expected);
});
it("飞书模块关着时先看一眼和深查不发卡，原运行保留", async () => {
  const input: FirstLookInput = { source: "rule", userId: "owner", brief: "核对导出", probes: [], to: "dm", direct: false,
    chat: { id: "oc_example", name: "项目 A", kind: "group" }, messages: [{ id: "om_question", text: "导出失败", sender: "小王", at: "2026-12-13T11:00:00Z" }] };
  const look = await createRun(app, { userId: "owner", kind: "first-look", title: "项目 A", input: input as never });
  const calls: unknown[] = []; setLarkClient({ im: { message: { create: async (...args: unknown[]) => { calls.push(args); throw new Error("不应发送"); } } } });
  app.config.modules.disabled = ["lark"]; syncModules(app.config);
  const result = await deliverFirst(app, look, input, input.messages, { outcome: "answered", text: "模板需要更新。", by: "model" });
  expect(result).toMatchObject({ to: "none", messageId: null, interactionId: null });
  expect(result.why.join("；")).toContain("飞书机器人未连接");
  const deep = await createRun(app, { userId: "owner", kind: "agent", title: "深查", input: { firstLook: { runId: look.id } } });
  await expect(deliverDeep(app, deep, "模板需要更新。")).resolves.toBeUndefined();
  expect(calls).toEqual([]); expect(await all(app.db, "select id from asks")).toEqual([]); expect(await all(app.db, "select id from card_interactions")).toEqual([]);
});
