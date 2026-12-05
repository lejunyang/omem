import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { all, exec, inTx, one, run } from "../src/core/db.ts";
import { backfillFileRefs } from "../src/core/file-refs.ts";
import { codeChainFor, settleCodeChain } from "../src/agents/code-chain.ts";
import { queueStandaloneFix, workRuns } from "../src/agents/review-fix.ts";
import { createRun, getRun, setRunOutput } from "../src/agents/runs.ts";
import { createAsk, getAsk } from "../src/agents/asks.ts";
import { createThread } from "../src/agents/threads.ts";
import { loadPlugins } from "../src/plugins/registry.ts";
import { packStoredVectors } from "../src/search/vectors.ts";
import { upsertSource } from "../src/sources/store.ts";
import { testApp } from "./helpers.ts";

const apps: ReturnType<typeof testApp>[] = [];
const fixture = () => { const app = testApp(); apps.push(app); return app; };
afterEach(() => {
  for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});

it("code-chain 写交回消息失败时回滚链状态，提前返回仍结束事务", () => {
  const app = fixture();
  const thread = createThread(app, { spaceId: "personal", channel: "web" });
  const ask = createRun(app, { kind: "ask", title: "交办", input: { conversationId: thread.id }, lane: thread.id });
  const code = createRun(app, { kind: "code", title: "修改", input: { task: "修改" }, parentId: ask.id });
  run(app.db, "update runs set status='running' where id=?", code.id);
  codeChainFor(app, getRun(app, code.id));
  setRunOutput(app, code.id, { verdict: "changes-requested" });
  run(app.db, "update runs set status='done' where id=?", code.id);
  const before = all(app.db, "select id,output from runs order by id");
  exec(app.db, "create trigger fail_handoff before insert on messages begin select raise(abort,'handoff failure'); end");
  expect(() => settleCodeChain(app, code.id)).toThrow("handoff failure");
  expect(inTx(app.db)).toBe(false);
  expect(all(app.db, "select id,output from runs order by id")).toEqual(before);
  exec(app.db, "drop trigger fail_handoff");
  setRunOutput(app, code.id, { verdict: "awaiting-design" });
  settleCodeChain(app, code.id);
  expect(inTx(app.db)).toBe(false);
  expect(all(app.db, "select * from messages")).toEqual([]);
});

it("review-fix 新轮次写入后交付备注失败回滚，关闭旧询问失败保留已提交轮次", () => {
  const app = fixture();
  const code = createRun(app, { kind: "code", title: "修改", input: { task: "修改", repos: ["personal"] } });
  run(app.db, "update runs set status='done' where id=?", code.id);
  setRunOutput(app, code.id, { worktrees: [{ space: "personal", path: app.home, branch: "feature/test", base: "test" }], notes: [{ text: "补充", at: "2026-12-05T00:00:00Z", id: "note-1" }] });
  const before = getRun(app, code.id).output;
  exec(app.db, `create trigger fail_note before update of output on runs
    when new.id = '${code.id}' begin select raise(abort,'note failure'); end`);
  expect(() => queueStandaloneFix(app, code.id, code.id, "继续", "owner")).toThrow("note failure");
  expect(workRuns(app, code.id)).toEqual([code.id]);
  expect(getRun(app, code.id).output).toEqual(before);
  expect(inTx(app.db)).toBe(false);
  exec(app.db, "drop trigger fail_note");
  const ask = createAsk(app, { runId: code.id, question: "继续吗", context: { handler: "review-done", held: true } });
  exec(app.db, "create trigger fail_ask before update on asks begin select raise(abort,'ask failure'); end");
  expect(() => queueStandaloneFix(app, code.id, code.id, "继续", "owner")).toThrow("ask failure");
  expect(workRuns(app, code.id)).toHaveLength(2);
  expect(getAsk(app, ask.id).status).toBe("pending");
  expect(inTx(app.db)).toBe(false);
});

it("插件规则登记失败回滚新规则，其他规则仍继续导入，保留普通 BEGIN", async () => {
  const app = fixture();
  const dir = join(app.home, "plugins", "sample"); mkdirSync(join(dir, "rules"), { recursive: true });
  writeFileSync(join(dir, "plugin.yaml"), "id: sample\nname: 示例\nrules: [first, second]\n");
  for (const name of ["first", "second"]) writeFileSync(join(dir, "rules", name + ".yaml"), `name: ${name}\ndescription: 示例提醒\njudge: ai\nactions: [{ type: notify }]\n`);
  exec(app.db, `create trigger fail_registration before insert on plugin_records
    when new.collection = '_setup' and json_type(new.data, '$.first') is not null
    begin select raise(abort,'registration failure'); end`);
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
  exec(app.db, "create trigger fail_cursor before insert on kv when new.key='vector_pack_cursor' begin select raise(abort,'cursor failure'); end");
  expect(() => packStoredVectors(app)).toThrow("cursor failure");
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
  exec(app.db, "create trigger fail_backfill before delete on stored_file_backfill begin select raise(abort,'backfill failure'); end");
  expect(() => backfillFileRefs(app.db)).toThrow("backfill failure");
  expect(all(app.db, "select * from stored_file_backfill")).toEqual(before);
  expect(all(app.db, "select * from stored_file_refs where origin='sources'")).toEqual([]);
  expect(inTx(app.db)).toBe(false);
  exec(app.db, "drop trigger fail_backfill");
  backfillFileRefs(app.db);
  expect(one(app.db, "select name from stored_file_refs where name='example.pdf'")).toMatchObject({ name: "example.pdf" });
  expect(all(app.db, "select * from stored_file_backfill")).toEqual([]);
});
