import { seqMap } from "../../../../src/core/seq.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { callTool } from "../../../../src/agents/tools.ts";
import { appendToSource } from "../../../../src/context/sources/store.ts";
import { all, one, run, dbLater } from "../../../../src/core/db.ts";
import { createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { scheduleIngest } from "../../../../src/kernel/agent/jobs.ts";
import { __testHandlers, addRunEvent, getRun, runEvents } from "../../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import * as decision from "../../../../src/kernel/asks/decision.ts";
import { testApp } from "../../../helpers.ts";
import { answers, precheckIds } from "./precheck-model.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const task = "ingest-precheck";

beforeEach(async () => {
  app = await testApp();
  app.config.ingest.precheckAudit = 0;
  await createUser(app, { id: "lin", name: "小林" });
  vi.spyOn(decision, "decideMany").mockImplementation(async (_app, _material, questions) => answers("no", Object.keys(questions)));
  vi.spyOn(runner, "runRole").mockRejectedValue(new Error("各题都明确否定，应跳过精读"));
});
afterEach(() => {
  vi.restoreAllMocks();
  app.db.close();
});

const chatSource = async (user: string, chat: string) => (await appendToSource(app, {
  spaceId: personalSpaceId(user), uri: `lark:${chat}`, kind: "chat", title: "项目 A", lines: ["周五验收"],
})).id;

async function save(userId: string, scope: string, id: string, chat?: string) {
  const out = await callTool({
    app, userId, role: "assistant", actor: "agent", spaceId: personalSpaceId(userId), runId: null, tools: null, spaces: null,
  }, "save_decision_plan", { task, scope, chat, add: [{ id, instructions: "交付时间有变吗？" }], reason: id });
  expect(out.isError, out.text).toBe(false);
  return (await one<{ id: string }>(app.db, "select id from decision_plan_layers where reason=?", id))!.id;
}

async function read(user: string, sources: string[], added: string[], layers: string[]) {
  const { id } = (await scheduleIngest(app, personalSpaceId(user), sources))!;
  await run(app.db, "update runs set status='running' where id=?", id);
  const result = await __testHandlers.get("ingest")!({
    app, run: await getRun(app, id), signal: new AbortController().signal,
    event: (type, data) => dbLater(() => addRunEvent(app, id, type, data)), output() {},
  });
  expect(result).toMatchObject({ ingestOutcome: "skipped" });
  const rows = await all<{ scene: string }>(app.db, "select scene from decisions where ref=? and adopted=1 order by scene", id);
  expect(rows.map(r => r.scene)).toEqual([...precheckIds, ...added].sort());
  const events = (await runEvents(app, id)).map(e => e.data);
  expect(events).toContainEqual(expect.objectContaining({ task, layers, conclusion: "跳过" }));
  return events;
}

it("对话里加的题从下一次轻判开始问，个人题只出现在该成员的运行里", async () => {
  const owner = await chatSource("owner", "oc_project");
  const member = await chatSource("lin", "oc_project");
  const global = await save("owner", "global", "deadline");
  const chat = await save("owner", "chat", "release", owner);
  const mine = await save("lin", "mine", "review");
  await read("owner", [owner], ["deadline", "release"], [global, chat]);
  await read("lin", [member], ["deadline", "release", "review"], [global, chat, mine]);
});

it("多会话的一批跳过会话层，保留全局和成员层并说明原因", async () => {
  const sources = await seqMap(["oc_first", "oc_second"], chat => chatSource("lin", chat));
  const global = await save("owner", "global", "deadline");
  await save("owner", "chat", "release", "oc_first");
  const mine = await save("lin", "mine", "review");
  const events = await read("lin", sources, ["deadline", "review"], [global, mine]);
  expect(events).toContainEqual({ text: "这批有多个会话，没套用单个会话的方案" });
});

it("指定材料或会话都要在本次运行能读的空间里", async () => {
  const source = await chatSource("owner", "oc_project");
  for (const chat of [source, "oc_project"]) {
    const out = await callTool({
      app, userId: "owner", role: "assistant", actor: "agent", spaceId: "personal-lin", runId: null, tools: null, spaces: ["personal-lin"],
    }, "read_decision_plan", { task, chat });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("可读的会话");
  }
});
