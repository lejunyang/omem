import { rmSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterEach, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import type { App } from "../../../src/core/app.ts";
import { run } from "../../../src/core/db.ts";
import { now } from "../../../src/core/util.ts";
import { type ToolContext } from "../../../src/agents/tools.ts";
import { answerAsk } from "../../../src/kernel/asks/asks.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { saveFlow } from "../../../src/loops/flows/definitions.ts";
import { advance, reportStage, startFlow } from "../../../src/loops/flows/engine.ts";
import { getStage } from "../../../src/loops/flows/store.ts";
import { proposeDirections, reportTrial } from "../../../src/loops/studies/service.ts";

export const apps: App[] = [], servers: FastifyInstance[] = [];
export const owner = { actor: "owner", userId: "owner" };
export async function fixture() { const a = await testApp(); a.config.flows.autoAdvance = 20; apps.push(a); return a; }
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) { await app.events.emit("close"); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});
export const planned = (n = 3) => ({ goal: "逐项核验命令", approach: "用 demo-cli 逐个走入口", acceptance: `${n} 项跑完`, env: "local", estimate: "30 分钟", trials: Array.from({ length: n }, (_, i) => ({ object: `功能 ${i + 1}`, check: "执行帮助命令" })) });
export function definition(extra: object = {}, every: unknown = "manual") {
  return JSON.stringify({ id: "demo-study", name: "示例研究", repeat: { from: "plan", every }, stages: [
    { id: "plan", name: "定方向", by: { run: {} }, tools: ["propose_directions"] },
    { id: "try", name: "试验", by: { object: "trials" }, budget: { trials: 8, minutes: 240 }, ...extra },
    { id: "summary", name: "小结", by: { run: {} }, tools: ["read_ledger", "record_finding", "close_direction"] },
  ] });
}
export async function setup(extra: object = {}, every: unknown = "manual", follow = false) {
  const app = await fixture(), item = await upsertItem(app, undefined, { spaceId: "personal", title: "示例商城研究", kind: "watch" }, "user");
  app.config.longTasks.auto.studies = follow;
  if (follow) configureFollow(app);
  await saveFlow(app, definition(extra, every), "user"); await startFlow(app, item.id, "demo-study", owner);
  const s = (id: string) => getStage(app, item.id, id);
  const by = async () => ({ actor: "assistant", userId: "owner", runId: (await s("plan")).control.runId });
  return { app, item, s, by };
}
export async function select(f: Awaited<ReturnType<typeof setup>>, n = 3) {
  await proposeDirections(f.app, { item: f.item.id, directions: [planned(n)] }, await f.by());
  await answerAsk(f.app, (await f.s("plan")).askId!, { choice: 0, text: "仅用测试样本", by: "owner" });
}
export async function terminal(f: Awaited<ReturnType<typeof setup>>, status = "done", error: string | null = null) {
  const r = (await f.s("try")).control.runId!;
  await run(f.app.db, "update runs set status=?,finished_at=?,error=? where id=?", status, now(), error, r);
  await advance(f.app, f.item.id);
}
export async function result(f: Awaited<ReturnType<typeof setup>>, value: "passed" | "failed" | "blocked" | "unclear" = "passed", unsure = false) {
  const s = await f.s("try");
  await reportTrial(f.app, { trial: s.control.trialId!, result: value, summary: "按步骤执行，关键输出可复现", unsure }, { actor: "assistant", runId: s.control.runId!, userId: "owner" });
  await terminal(f);
}
export async function summary(f: Awaited<ReturnType<typeof setup>>) {
  const r = (await f.s("summary")).control.runId!;
  await reportStage(f.app, f.item.id, "summary", { state: "done", note: "本轮核验结束，没有新发现", evidence: [r] }, { actor: "assistant", userId: "owner", runId: r });
}
export const ctx = (f: Awaited<ReturnType<typeof setup>>, id?: string): ToolContext => ({ app: f.app, runId: id ?? null, spaceId: "personal", spaces: ["personal"], writable: ["personal"], tools: null, actor: "agent", userId: "owner", role: "assistant" });

export function configureFollow(app: App) {
  app.config.agents.profiles.push(agentProfileSchema.parse({ id: "demo-follow", command: process.execPath, transport: "acp" }));
  app.config.longTasks.supervisor = { profile: "demo-follow" };
}
