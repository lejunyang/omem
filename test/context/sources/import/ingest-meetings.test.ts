import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { callTool } from "../../../../src/agents/tools.ts";
import { recordChange } from "../../../../src/context/items/changes/changes.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import type { IngestInput } from "../../../../src/context/sources/jobs/ingest-schedule.ts";
import { appendToSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { all, run, dbLater } from "../../../../src/core/db.ts";
import { scheduleIngest } from "../../../../src/kernel/agent/jobs.ts";
import { __testHandlers, addRunEvent, createRun, getRun, ResumeRunAt } from "../../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { testApp } from "../../../helpers.ts";
import { openBatch } from "./results/opened.ts";

let app: Awaited<ReturnType<typeof testApp>>, record: string;
let agent: { mock: { calls: [unknown, { task: string }][] } };
const task = () => agent.mock.calls.at(-1)![1].task;
const MARK = "已经整理过一遍";

beforeEach(async () => {
  app = await testApp();
  agent = vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
    await openBatch(app, input.runId!);
    return { text: "整理完了", profileId: "fake", ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
  }) as unknown as typeof agent;
  record = (await upsertSource(app, { spaceId: "personal", kind: "meeting", uri: "lark:meeting:m_demo", title: "会议：退款评审会", text: "# 会议：退款评审会\n小王：运费跟着商品一起退" })).id;
  const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  await run(app.db, "insert into lark_meetings(meeting_id,topic,status,started_at,ended_at,updated_at,chat_id,source_id,space_id,minutes_token,plan) values('m_demo','退款评审会','ended',?,?,?,'oc_refund',?,'personal','tok_demo','{}')", at(90), at(30), at(30), record);
});
afterEach(async () => { vi.restoreAllMocks(); app.db.close(); await new Promise<void>((r) => setImmediate(r)); });

const summary = async (status: string, input: object = {}) => {
  const { id } = await createRun(app, { kind: "agent", userId: "owner", spaceId: "personal", lane: "meeting:m_demo", title: "会后", input: { meetingId: "m_demo", ...input } });
  await run(app.db, "update runs set status = ? where id = ?", status, id);
  return id;
};
async function read(id: string) {
  await run(app.db, "update runs set status = 'running' where id = ?", id);
  const result = await __testHandlers.get("ingest")!({ app, run: await getRun(app, id), signal: new AbortController().signal, event: (type, data) => dbLater(() => addRunEvent(app, id, type, data)), output() {} });
  await run(app.db, "update runs set status = 'done' where id = ?", id);
  return result;
}
const ingest = async (...ids: string[]) => read((await scheduleIngest(app, "personal", ids, "新材料"))!.id);

it("会后已经记下的交给精读：会议记录、妙记、纪要和转发到群里的都认得，别的材料没有这段", async () => {
  const id = await summary("done");
  const item = await upsertItem(app, undefined, { title: "项目 A 退款改造", kind: "todo" }, "user");
  await run(app.db, "update runs set status = 'running' where id = ?", id);
  await recordChange(app, { itemId: item.id, type: "decision", origin: "meeting", runId: id, refs: [`src:${record}#L2`], summary: "小王：运费跟着商品一起退", source: "meeting:m_demo#L2" });
  const r = await callTool({ app, runId: id, userId: "owner", spaceId: "personal", spaces: null, tools: null, actor: "agent" }, "remember", { kind: "decision", content: "项目 A 退款时运费跟着商品一起退。", source_refs: [`src:${record}#L2`] });
  expect(r.isError, r.text).toBe(false);
  await run(app.db, "update runs set status = 'done' where id = ?", id);
  const minutes = (await upsertSource(app, { spaceId: "personal", kind: "meeting", uri: "lark:minutes:tok_demo", title: "妙记：下午的会", text: "总结：运费一起退" })).id;
  const doc = (await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "lark:doc:d1", title: "智能纪要：退款评审会", text: "运费一起退" })).id;
  const shared = (await appendToSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_other", title: "别的群", lines: ["小林：退款评审会的纪要发一下，运费一起退"] })).id;
  const group = (await appendToSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_refund", title: "退款群", lines: ["小林：运费的结论大家看下"] })).id;
  await ingest(record, minutes, doc, shared, group);
  const text = task();
  expect(text).toContain(MARK);
  expect(text).toMatch(/会议「退款评审会」（.+），见材料 .+：已经记下/);
  const line = text.split("\n").find((l) => l.startsWith("- 会议「退款评审会」"))!;
  for (const x of [record, minutes, doc, shared, group]) expect(line).toContain(x);
  expect(text).toContain(`决定：小王：运费跟着商品一起退（记在事项 ${item.id}「项目 A 退款改造」）`);
  expect(text).toMatch(/记忆 mem:m\w+：.*运费跟着商品一起退/);

  const other = (await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "lark:doc:d2", title: "报销制度", text: "每月 5 号前提交" })).id;
  await ingest(other);
  expect(task()).not.toContain(MARK);
});

it("只认替这个人做完的会后整理，会中旁听的不算；没记下什么也告诉它整理过", async () => {
  const window = await summary("done", { meetingWindow: true });
  await ingest(record);
  expect(task()).not.toContain(MARK);
  await run(app.db, "update runs set input = json_remove(input, '$.meetingWindow'), user_id = 'lin' where id = ?", window);
  await ingest(record);
  expect(task()).not.toContain(MARK);
  await summary("done");
  await ingest(record);
  expect(task()).toContain("整理过，没有记下什么");
});

it("会后整理还没做完时，会议记录先等它，同一批里别的材料照读；等太久就不等了", async () => {
  const id = await summary("running");
  const other = (await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "lark:doc:d2", title: "报销制度", text: "每月 5 号前提交" })).id;
  await ingest(record, other);
  expect(task()).toContain(other);
  expect(task()).not.toContain(record);
  const [rest] = await all<{ id: string; input: string }>(app.db, "select id, input from runs where kind = 'ingest' and status = 'queued'");
  expect((JSON.parse(rest.input) as IngestInput).sourceIds).toEqual([record]);
  // 只剩它时由这次运行接着等。
  await expect(read(rest.id)).rejects.toBeInstanceOf(ResumeRunAt);
  expect(agent.mock.calls).toHaveLength(1);
  await run(app.db, "update runs set created_at = ? where id = ?", new Date(Date.now() - 2 * 3600_000).toISOString(), id);
  await read(rest.id);
  expect(task()).toContain(record);
});
