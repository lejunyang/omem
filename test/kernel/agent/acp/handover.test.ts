import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { policySchema } from "../../../../src/kernel/agent/ai/ai-policy-schema.ts";
import { setKey, useKeyHome } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { addRunEvent } from "../../../../src/kernel/agent/runs/events.ts";
import { runRole } from "../../../../src/kernel/agent/run/runner.ts";
import { createRun, getRun, runEvents } from "../../../../src/kernel/agent/run/runs.ts";
import { testApp } from "../../../helpers.ts";

let app: App, log: string;
beforeEach(async () => {
  app = await testApp();
  app.baseUrl = "http://127.0.0.1:1";
  useKeyHome(app.home);
  setKey(app.home, "example", "example-key");
  log = join(app.home, "prompts.log");
  // FAKE_MODE=long: 20K tokens a step; the limited key is full after its fifth and may not compact.
  const long = (id: string, extra: Record<string, unknown> = {}) => agentProfileSchema.parse({ id, name: id, transport: "acp", command: process.execPath,
    args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "long", FAKE_STEPS: "12", FAKE_PROMPT_LOG: log }, ...extra });
  const keyed = (id: string) => long(id, { model: "ep-example", keyRef: "example", keyVars: ["OMEM_AI_KEY"], keyModels: ["ep-example"], keyLimits: { tpm: 400_000, compactTimes: 0 } });
  app.config.agents.profiles.push(keyed("limited"), keyed("limited-2"), long("free"));
  app.config.agents.fallback = [];
});
afterEach(() => app.db.close());

const go = async (use: string[], checkRead = false) => {
  app.config.agents.policy = policySchema.parse({ classes: { agents: { use: use.map(id => `ai:${id}`), order: "fixed", strict: true } } });
  const run = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "整理", input: {} });
  let source = "";
  if (checkRead) {
    source = (await upsertSource(app, { spaceId: "personal", title: "报销时点", kind: "note", uri: "time.md",
      text: "只适用于上个月的记录\n以回执为准" })).id;
    const read = await callTool({ app, userId: "owner", actor: "agent", runId: run.id, spaceId: "personal", spaces: ["personal"], tools: null },
      "read_source", { source, from: 1, to: 2 });
    expect(read.isError).toBe(false);
    const profile = app.config.agents.profiles.find(p => p.id === "limited")!;
    profile.env = { ...profile.env, FAKE_READ_RESPONSE: read.text };
  }
  const echoes: Promise<unknown>[] = [];
  const result = await runRole(app, { role: "assistant", runId: run.id, spaceId: "personal", task: "整理本月的报销材料", userId: "owner", requiredTools: [],
    onEvent: (e) => {
      if (e.type === "status") said.push(e.text);
      if (checkRead && e.type === "tool" && e.status === "completed") echoes.push(addRunEvent(app, run.id, e.type, e));
    } });
  await Promise.all(echoes);
  return { result, source, run: await getRun(app, run.id) };
};
let said: string[] = [];
beforeEach(() => { said = []; });
const prompts = () => readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string);

it("限额 key 的会话满了，剩下的先交给允许范围里不限额的 AI，带上交接和原任务", async () => {
  const { result, run } = await go(["limited", "limited-2", "free"]);
  expect(result.text).toContain("做完了，共 12 步。");
  expect(result.ai.profile).toBe("free");
  expect(run.ai?.profile).toBe("free");
  // 跳过了另一个同样有上限的；没有当成出错。
  expect(said.filter(t => t.includes("改用"))).toEqual([expect.stringMatching(/^剩下的交给没有每分钟限额的 AI，改用 free/)]);
  expect(said.join("\n")).toMatch(/交接：\n交接：做到第 \d+ 步/);
  const last = prompts().at(-1)!;
  expect(last).toMatch(/<handover>\n交接：做到第 \d+ 步\n<\/handover>/);
  expect(last).toContain("整理本月的报销材料");
  expect((await runEvents(app, run.id)).some(e => e.type === "status" && /出错|不可用/.test(String((e.data as { text?: string }).text)))).toBe(false);
}, 60_000);

it("范围里只有限额的 AI 时，留在原来的 key 上换新会话", async () => {
  const { result, run, source } = await go(["limited", "limited-2"], true);
  expect((await runEvents(app, run.id)).some(e => e.type === "source-echo")).toBe(true);
  expect(prompts().at(-1)!).toContain("src:" + source + "#L1-L2");
  expect(result.ai.profile).toBe("limited");
  expect(result.text).toContain("做完了，共 12 步。");
  expect(said.some(t => t.includes("换第 2 个会话接着做"))).toBe(true);
  expect(said.some(t => t.includes("改用"))).toBe(false);
}, 60_000);

it("不限额的 AI 出过故障或停用了，就不换过去", async () => {
  const { markDown } = await import("../../../../src/kernel/agent/backends/capacity.ts");
  markDown(app, app.config.agents.profiles.find(p => p.id === "free")!, "刚断开");
  const { result } = await go(["limited", "free"]);
  expect(result.ai.profile).toBe("limited");
}, 60_000);
