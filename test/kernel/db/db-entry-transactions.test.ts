import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { all, inTx, one, run, tx } from "../../../src/core/db.ts";
import { backfillFileRefs } from "../../../src/kernel/db/file-refs.ts";
import { codeChainFor, settleCodeChain } from "../../../src/loops/coding/tasks/code-chain.ts";
import { queueStandaloneFix, workRuns } from "../../../src/loops/coding/review/review-fix.ts";
import { createRun, runUser, getRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { createAsk, getAsk } from "../../../src/kernel/asks/asks.ts";
import { createThread } from "../../../src/kernel/agent/session/threads.ts";
import { loadPlugins } from "../../../src/kernel/modules/plugins/registry.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { testApp } from "../../helpers.ts";
import { dropFailure, failWrites } from "../../db-backends.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
const fixture = async () => { const app = await testApp(); apps.push(app); return app; };
afterEach(() => {
  for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});

it("事务里的一段单独撤回，其余照常提交", async () => {
  const { db } = await fixture(), put = (key: string) => run(db, "insert into kv(key,value) values(?,'1')", key);
  await tx(db, async () => {
    await put("nested:before");
    await expect(tx(db, async () => { await put("nested:undone"); throw new Error("这一段不要"); })).rejects.toThrow("这一段不要");
    await tx(db, async () => { await put("nested:kept"); await tx(db, () => put("nested:deeper")); });
  });
  expect((await all<{ key: string }>(db, "select key from kv where key like 'nested:%' order by key")).map((r) => r.key)).toEqual(["nested:before", "nested:deeper", "nested:kept"]);
});

it("code-chain 写交回消息失败时回滚链状态，提前返回仍结束事务", async () => {
  const app = await fixture();
  const thread = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
  const ask = await createRun(app, { userId: "owner", kind: "ask", title: "交办", input: { conversationId: thread.id }, lane: thread.id });
  const code = await createRun(app, { userId: await runUser(app, ask.id), kind: "code", title: "修改", input: { task: "修改" }, parentId: ask.id });
  await run(app.db, "update runs set status='running' where id=?", code.id);
  await codeChainFor(app, await getRun(app, code.id));
  await setRunOutput(app, code.id, { verdict: "changes-requested" });
  await run(app.db, "update runs set status='done' where id=?", code.id);
  const before = await all(app.db, "select id,output from runs order by id");
  const handoff = await failWrites(app.db, "messages", "insert", "handoff failure");
  await expect(() => settleCodeChain(app, code.id)).rejects.toThrow(handoff.error);
  expect(inTx(app.db)).toBe(false);
  expect(await all(app.db, "select id,output from runs order by id")).toEqual(before);
  await dropFailure(app.db, "messages", handoff);
  await setRunOutput(app, code.id, { verdict: "awaiting-design" });
  await settleCodeChain(app, code.id);
  expect(inTx(app.db)).toBe(false);
  expect(await all(app.db, "select * from messages")).toEqual([]);
});

it("review-fix 新轮次写入后交付备注失败回滚，关闭旧询问失败保留已提交轮次", async () => {
  const app = await fixture();
  const code = await createRun(app, { userId: "owner", kind: "code", title: "修改", input: { task: "修改", repos: ["personal"] } });
  await run(app.db, "update runs set status='done' where id=?", code.id);
  await setRunOutput(app, code.id, { worktrees: [{ space: "personal", path: app.home, branch: "feature/test", base: "test" }], notes: [{ text: "补充", at: "2026-12-05T00:00:00Z", id: "note-1" }] });
  const before = (await getRun(app, code.id)).output;
  const note = await failWrites(app.db, "runs", "update of output", "note failure", `new.id = '${code.id}'`);
  await expect(() => queueStandaloneFix(app, code.id, code.id, "继续", "owner")).rejects.toThrow(note.error);
  expect(await workRuns(app, code.id)).toEqual([code.id]);
  expect((await getRun(app, code.id)).output).toEqual(before);
  expect(inTx(app.db)).toBe(false);
  await dropFailure(app.db, "runs", note);
  const ask = await createAsk(app, { userId: "owner", runId: code.id, question: "继续吗", context: { handler: "review-done", held: true } });
  const askFailure = await failWrites(app.db, "asks", "update", "ask failure");
  await expect(() => queueStandaloneFix(app, code.id, code.id, "继续", "owner")).rejects.toThrow(askFailure.error);
  expect(await workRuns(app, code.id)).toHaveLength(2);
  expect((await getAsk(app, ask.id)).status).toBe("pending");
  expect(inTx(app.db)).toBe(false);
});

it("插件规则登记失败回滚新规则，其他规则仍继续导入，保留普通 BEGIN", async () => {
  const app = await fixture();
  const dir = join(app.home, "plugins", "sample"); mkdirSync(join(dir, "rules"), { recursive: true });
  writeFileSync(join(dir, "plugin.yaml"), "id: sample\nname: 示例\nrules: [first, second]\n");
  for (const name of ["first", "second"]) writeFileSync(join(dir, "rules", name + ".yaml"), `name: ${name}\ndescription: 示例提醒\njudge: ai\nactions: [{ type: notify }]\n`);
  await failWrites(app.db, "plugin_records", "insert", "registration failure", "new.collection = '_setup' and json_type(new.data, '$.first') is not null");
  await loadPlugins(app, undefined, manifest => manifest.id === "sample");
  expect(await all(app.db, "select name from rules order by name")).toEqual([{ name: "second" }]);
  expect(inTx(app.db)).toBe(false);
});

it("文件引用回填删游标失败回滚引用与进度，重试正常结束", async () => {
  const app = await fixture();
  await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "file", title: "附件", text: "正文", meta: { original: "example.pdf" } });
  await run(app.db, "delete from stored_file_refs where origin='sources'");
  await run(app.db, "insert into stored_file_backfill select 'sources',0,max(rowid) from sources");
  const before = await all(app.db, "select * from stored_file_backfill");
  const backfill = await failWrites(app.db, "stored_file_backfill", "delete", "backfill failure");
  await expect(() => backfillFileRefs(app.db)).rejects.toThrow(backfill.error);
  expect(await all(app.db, "select * from stored_file_backfill")).toEqual(before);
  expect(await all(app.db, "select * from stored_file_refs where origin='sources'")).toEqual([]);
  expect(inTx(app.db)).toBe(false);
  await dropFailure(app.db, "stored_file_backfill", backfill);
  await backfillFileRefs(app.db);
  expect(await one(app.db, "select name from stored_file_refs where name='example.pdf'")).toMatchObject({ name: "example.pdf" });
  expect(await all(app.db, "select * from stored_file_backfill")).toEqual([]);
});
