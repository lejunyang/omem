import { rmSync } from "node:fs";
import { afterEach, beforeEach, vi } from "vitest";
import YAML from "yaml";
import { testApp } from "../../helpers.ts";
import type { App } from "../../../src/core/app.ts";
import { decide, decisionReady } from "../../../src/kernel/asks/decision.ts";
import { createAsk } from "../../../src/kernel/asks/asks.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { saveFlow } from "../../../src/loops/flows/definitions.ts";
import { reportStage, startFlow } from "../../../src/loops/flows/engine.ts";
import { changeStage, getStage, itemFlow } from "../../../src/loops/flows/store.ts";

vi.mock("../../../src/kernel/asks/decision.ts", async (original) => ({ ...await original<typeof import("../../../src/kernel/asks/decision.ts")>(), decisionReady: vi.fn(() => false), decide: vi.fn() }));
const apps: App[] = [];
export const owner = { actor: "owner", userId: "owner" };
export const appFor = async () => { const app = await testApp(); apps.push(app); return app; };
export const yaml = (stages: object[], rest = {}) => YAML.stringify({ id: "demo", name: "示例交付", ...rest, stages });
export const stage = (id: string, extra = {}) => ({ id, name: id, by: { run: {} }, ...extra });
export async function setup(stages: object[], opts: { autoAdvance?: number } = {}) {
  const app = await appFor();
  if (opts.autoAdvance) app.config.flows.autoAdvance = opts.autoAdvance;
  const item = await upsertItem(app, undefined, { title: "示例商城退款", detail: "按行退款", dueAt: "2026-12-01", spaceId: "personal" }, "user");
  await saveFlow(app, yaml(stages), "user");
  await startFlow(app, item.id, "demo", owner);
  return { app, item, s: (id: string) => getStage(app, item.id, id) };
}
export async function done(app: App, itemId: string, id: string) {
  const s = await getStage(app, itemId, id);
  const r = (s.by === s.control.runId && !!s.by) ? s.by : (await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "验证依据" })).id;
  return reportStage(app, itemId, id, { state: "done", note: "已验证", evidence: [r] }, { actor: "assistant", ...((s.by === s.control.runId && !!s.by) ? { runId: r } : {}) });
}
export async function oldOwnerAsk(app: App, itemId: string, stageId: string) {
  const ask = await createAsk(app, { runId: null, userId: "owner", question: "轮到你了。做完点‘做完了’。", options: [{ label: "做完了" }, { label: "这一段跳过" }],
    context: { handler: "flow-stage", itemId, stageId, startedAt: (await itemFlow(app, itemId))!.startedAt, kind: "owner" } });
  const s = await getStage(app, itemId, stageId);
  await changeStage(app, itemId, stageId, s.state, { askId: ask.id, control: { ...s.control, question: "owner" } }, { actor: "host" }, s.note);
  return ask;
}
beforeEach(() => { vi.mocked(decisionReady).mockResolvedValue(false); vi.mocked(decide).mockReset(); });
afterEach(async () => {
  vi.restoreAllMocks();
  // Drain asynchronous ask display/event callbacks before removing their temporary libraries.
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});
