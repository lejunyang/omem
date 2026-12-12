import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { all, inTx, one, run } from "../../../src/core/db.ts";
import { backfillFileRefs } from "../../../src/kernel/db/file-refs.ts";
import { codeChainFor, settleCodeChain } from "../../../src/loops/coding/tasks/code-chain.ts";
import { queueStandaloneFix, workRuns } from "../../../src/loops/coding/review/review-fix.ts";
import { createRun, runUser, getRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { createAsk, getAsk } from "../../../src/kernel/asks/asks.ts";
import { createThread } from "../../../src/kernel/agent/session/threads.ts";
import { loadPlugins } from "../../../src/kernel/modules/plugins/registry.ts";
import { packStoredVectors } from "../../../src/context/search/vectors/vectors.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { testApp } from "../../helpers.ts";
import { dropFailure, failWrites } from "../../db-backends.ts";

const apps: ReturnType<typeof testApp>[] = [];
const fixture = () => { const app = testApp(); apps.push(app); return app; };
afterEach(() => {
  for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});

it("code-chain 写交回消息失败时回滚链状态，提前返回仍结束事务", () => {
  const app = fixture();
  const thread = createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
  const ask = createRun(app, { userId: "owner", kind: "ask", title: "交办", input: { conversationId: thread.id }, lane: thread.id });
  const code = createRun(app, { userId: runUser(app, ask.id), kind: "code", title: "修改", input: { task: "修改" }, parentId: ask.id });
  run(app.db, "update runs set status='running' where id=?", code.id);
  codeChainFor(app, getRun(app, code.id));
  setRunOutput(app, code.id, { verdict: "changes-requested" });
  run(app.db, "update runs set status='done' where id=?", code.id);
  const before = all(app.db, "select id,output from runs order by id");
  const handoff = failWrites(app.db, "messages", "insert", "handoff failure");
  expect(() => settleCodeChain(app, code.id)).toThrow(handoff.error);
  expect(inTx(app.db)).toBe(false);
  expect(all(app.db, "select id,output from runs order by id")).toEqual(before);
  dropFailure(app.db, "messages", handoff);
  setRunOutput(app, code.id, { verdict: "awaiting-design" });
  settleCodeChain(app, code.id);
  expect(inTx(app.db)).toBe(false);
  expect(all(app.db, "select * from messages")).toEqual([]);
});

it("review-fix 新轮次写入后交付备注失败回滚，关闭旧询问失败保留已提交轮次", () => {
  const app = fixture();
  const code = createRun(app, { userId: "owner", kind: "code", title: "修改", input: { task: "修改", repos: ["personal"] } });
  run(app.db, "update runs set status='done' where id=?", code.id);
  setRunOutput(app, code.id, { worktrees: [{ space: "personal", path: app.home, branch: "feature/test", base: "test" }], notes: [{ text: "补充", at: "2026-12-05T00:00:00Z", id: "note-1" }] });
  const before = getRun(app, code.id).output;
  const note = failWrites(app.db, "runs", "update of output", "note failure", `new.id = '${code.id}'`);
  expect(() => queueStandaloneFix(app, code.id, code.id, "继续", "owner")).toThrow(note.error);
  expect(workRuns(app, code.id)).toEqual([code.id]);
  expect(getRun(app, code.id).output).toEqual(before);
  expect(inTx(app.db)).toBe(false);
  dropFailure(app.db, "runs", note);
  const ask = createAsk(app, { userId: "owner", runId: code.id, question: "继续吗", context: { handler: "review-done", held: true } });
  const askFailure = failWrites(app.db, "asks", "update", "ask failure");
  expect(() => queueStandaloneFix(app, code.id, code.id, "继续", "owner")).toThrow(askFailure.error);
  expect(workRuns(app, code.id)).toHaveLength(2);
  expect(getAsk(app, ask.id).status).toBe("pending");
  expect(inTx(app.db)).toBe(false);
});

it("插件规则登记失败回滚新规则，其他规则仍继续导入，保留普通 BEGIN", async () => {
  const app = fixture();
  const dir = join(app.home, "plugins", "sample"); mkdirSync(join(dir, "rules"), { recursive: true });
  writeFileSync(join(dir, "plugin.yaml"), "id: sample\nname: 示例\nrules: [first, second]\n");
  for (const name of ["first", "second"]) writeFileSync(join(dir, "rules", name + ".yaml"), `name: ${name}\ndescription: 示例提醒\njudge: ai\nactions: [{ type: notify }]\n`);
  failWrites(app.db, "plugin_records", "insert", "registration failure", "new.collection = '_setup' and json_type(new.data, '$.first') is not null");
  await loadPlugins(app, undefined, manifest => manifest.id === "sample");
  expect(all(app.db, "select name from rules order by name")).toEqual([{ name: "second" }]);
  expect(inTx(app.db)).toBe(false);
});

it("向量压缩写游标失败回滚整个批次，保留原二进制与日志", () => {
  const app = fixture();
  upsertSource(app, { spaceId: "personal", kind: "note", uri: "vector", title: "向量", text: "正文" });
  const vector = new Uint8Array(new Float32Array([1, 0, 0, 0]).buffer);
  run(app.db, "update chunks set embedding=?", vector);
  const before = all(app.db, "select id,embedding from chunks order by id");
  const log = all(app.db, "select * from vector_log order by seq");
  const cursor = failWrites(app.db, "kv", "insert", "cursor failure", "new.key='vector_pack_cursor'");
  expect(() => packStoredVectors(app)).toThrow(cursor.error);
  expect(all(app.db, "select id,embedding from chunks order by id")).toEqual(before);
  expect(all(app.db, "select * from vector_log order by seq")).toEqual(log);
  expect(one(app.db, "select value from kv where key='vector_pack_cursor'")).toBeUndefined();
  expect(inTx(app.db)).toBe(false);
});

it("文件引用回填删游标失败回滚引用与进度，重试正常结束", () => {
  const app = fixture();
  upsertSource(app, { spaceId: "personal", kind: "doc", uri: "file", title: "附件", text: "正文", meta: { original: "example.pdf" } });
  run(app.db, "delete from stored_file_refs where origin='sources'");
  run(app.db, "insert into stored_file_backfill select 'sources',0,max(rowid) from sources");
  const before = all(app.db, "select * from stored_file_backfill");
  const backfill = failWrites(app.db, "stored_file_backfill", "delete", "backfill failure");
  expect(() => backfillFileRefs(app.db)).toThrow(backfill.error);
  expect(all(app.db, "select * from stored_file_backfill")).toEqual(before);
  expect(all(app.db, "select * from stored_file_refs where origin='sources'")).toEqual([]);
  expect(inTx(app.db)).toBe(false);
  dropFailure(app.db, "stored_file_backfill", backfill);
  backfillFileRefs(app.db);
  expect(one(app.db, "select name from stored_file_refs where name='example.pdf'")).toMatchObject({ name: "example.pdf" });
  expect(all(app.db, "select * from stored_file_backfill")).toEqual([]);
});
