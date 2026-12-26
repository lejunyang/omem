import { rmSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { toolList } from "../../../../src/agents/tools.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { roleNames } from "../../../../src/kernel/agent/role-catalog.ts";
import { answerAsk, getAsk } from "../../../../src/kernel/asks/asks.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { contextActive, consumerActive } from "../../../../src/kernel/modules/context-state.ts";
import { disabledRunModule, handlers } from "../../../../src/kernel/runs/handlers.ts";
import { saveFlow } from "../../../../src/loops/flows/definitions.ts";
import { followAnchor } from "../../../../src/loops/flows/follow/sources.ts";
import { setItemListening } from "../../../../src/loops/intake/listen-items.ts";
import { startFlow } from "../../../../src/loops/flows/engine.ts";
import { getStage } from "../../../../src/loops/flows/store.ts";
import { testApp } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>> | undefined;
let server: FastifyInstance | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
  if (app) { await app.events.emit("close"); app.db.close(); rmSync(app.home, { recursive: true, force: true }); app = undefined; }
  syncModules({});
});

it("流程关闭只撤阶段的入口，旧数据留着，未答卡不能推进，重新打开恢复登记", async () => {
  app = await testApp();
  const item = await upsertItem(app, undefined, { title: "事项甲", spaceId: "personal" }, "user");
  await saveFlow(app, "id: demo\nname: 示例流程\nstages:\n  - id: check\n    name: 核验\n    note: 核验材料后再交付。\n    by: wait\n    gate: confirm\n", "owner");
  await startFlow(app, item.id, "demo", { actor: "owner", userId: "owner" });
  const plain = await upsertItem(app, undefined, { title: "普通关注", spaceId: "personal" }, "user");
  await setItemListening(app, plain.id, true);
  const before = await getStage(app, item.id, "check");
  expect(before.askId).toBeTruthy();

  syncModules({ modules: { disabled: ["flows"] } });
  expect(contextActive("flows")).toBe(false);
  expect(consumerActive("flows.engine")).toBe(false);
  expect(consumerActive("item-follow")).toBe(true);
  expect(await followAnchor(app, item.id)).toBeNull();
  expect(await followAnchor(app, plain.id)).toMatchObject({ flow: null });
  expect(roleNames).not.toContain("flow-reconcile");
  expect(roleNames).toContain("item-follow");
  expect(handlers.has("flow-stage")).toBe(false);
  for (const kind of ["flow-stage", "flow-runner", "flow-reconcile", "flow-blocker-check", "flow-review"])
    expect(await disabledRunModule({ kind, input: "{}" }, () => undefined)).toBe("flows");
  expect(await disabledRunModule({ kind: "item-follow", input: "{}" }, () => undefined)).toBeUndefined();
  expect(await disabledRunModule({ kind: "study-trial", input: JSON.stringify({ flowStartedAt: "旧轮次" }) }, () => undefined)).toBe("flows");
  expect(toolList().map(t => t.name)).not.toContain("stage_report");
  expect(toolList().map(t => t.name)).toContain("note_item_change");
  await expect(answerAsk(app, before.askId!, { choice: 0, by: "owner" })).rejects.toThrow("模块 flows 已关闭");
  expect((await getAsk(app, before.askId!)).lapsedAs).toBe("模块已关闭");
  expect((await getStage(app, item.id, "check")).state).toBe(before.state);

  server = await startServer(app, { port: 0, quiet: true });
  expect((await server.inject("/api/items")).statusCode).toBe(200);
  const off = await server.inject("/api/flows");
  expect(off.statusCode).toBeGreaterThanOrEqual(400);
  const oldStage = await server.inject(`/api/items/${item.id}/flow`);
  expect(oldStage.statusCode).toBeGreaterThanOrEqual(400);
  await server.close(); server = undefined;

  syncModules({});
  expect(contextActive("flows")).toBe(true);
  expect(roleNames).toContain("flow-reconcile");
  expect(handlers.has("flow-stage")).toBe(true);
  expect(toolList().map(t => t.name)).toContain("stage_report");
  server = await startServer(app, { port: 0, quiet: true });
  expect((await server.inject(`/api/items/${item.id}/flow`)).statusCode).toBe(200);
  expect((await getStage(app, item.id, "check")).state).toBe(before.state);
  await expect(answerAsk(app, before.askId!, { choice: 0, by: "owner" })).rejects.toThrow();
});
