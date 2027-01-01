import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { all, exec, inTx, one, onTxEnd, openSqliteFile, run, sqliteAll, sqliteExec, sqliteFunction, sqliteOne, sqliteRun, tx, withinTx, type Db } from "../../../src/core/db.ts";
import * as sync from "../../../src/kernel/db/sync.ts";
import { loopStats, resetLoopStats } from "../../../src/kernel/base/diagnostics/loop-monitor.ts";

const handles: Db[] = [];
const dirs: string[] = [];
const memory = () => { const db = openSqliteFile(":memory:"); handles.push(db); return db; };
afterEach(() => {
  vi.restoreAllMocks();
  for (const db of handles.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  resetLoopStats();
});

describe("SQL 入口", () => {
  it("复用写语句时保留超大行号，随后读取的普通整数仍为 number", () => {
    const db = memory();
    sync.exec(db, "create table t(id integer primary key, v integer)");
    const insert = sync.stmt(db, "insert into t values(?, 7) returning v");
    const large = -(2n ** 53n + 1n);
    expect(insert.run(large)).toEqual({ changes: 1, lastInsertRowid: large });
    expect(() => insert.run(large)).toThrow(/UNIQUE/);
    expect(insert.get(1)).toEqual({ v: 7 });
    expect(insert.run(2)).toEqual({ changes: 1, lastInsertRowid: 2 });
  });
  it("录制默认关闭；打开后各入口保存去重文本，不保存绑定值", () => {
    const dir = mkdtempSync(join(tmpdir(), "omem-sql-record-")); dirs.push(dir);
    const file = join(dir, "queries.jsonl");
    const source = `import {all,one,run,stmt,iterate,exec,openSqliteFile} from './src/kernel/db/sync.ts';
      const db=openSqliteFile(':memory:'); await exec(db,'create table things(id integer,value text)');
      await run(db,'insert into things values(?,?)',1,'private-bound-value');
      for(let i=0;i<3;i++) await all(db,'select id from things where value=?','private-bound-value');
      await one(db,'select id from things where value=?','private-bound-value');
      stmt(db,'select id from things').all(); [...iterate(db,'select value from things')]; db.close();`;
    const env = { ...process.env }; delete env.OMEM_SQL_RECORD; delete env.OMEM_SQL_RECORD_RESULTS;
    execFileSync(process.execPath, ["--input-type=module", "-e", source], { env, stdio: "pipe" });
    expect(existsSync(file)).toBe(false);
    execFileSync(process.execPath, ["--input-type=module", "-e", source], { env: { ...env, OMEM_SQL_RECORD: file }, stdio: "pipe" });
    const text = readFileSync(file, "utf8"), records = text.trim().split("\n").map(line => JSON.parse(line));
    expect(text).not.toContain("private-bound-value");
    const queries = records.filter(r => r.kind === "sql");
    expect(new Set(queries.map(r => r.sql)).size).toBe(queries.length);
    expect(queries.filter(r => r.sql === "select id from things where value=?")).toHaveLength(1);
    expect(new Set(records.filter(r => r.kind === "site").map(r => r.entry))).toEqual(new Set(["all", "one", "run", "stmt", "exec"]));
  });
  it("参数结果录制默认关闭，各读写方法只在开启后记录摘要和绑定值", () => {
    const dir=mkdtempSync(join(tmpdir(),"omem-result-record-"));dirs.push(dir);
    const file=join(dir,"results.jsonl");
    const source=`import {all,one,run,stmt,iterate,exec,openSqliteFile} from './src/kernel/db/sync.ts';
      const db=openSqliteFile(':memory:');await exec(db,'create table t(id integer,value text)');
      await run(db,'insert into t values(?,?)',1,'bound');
      await all(db,'select * from t');await one(db,'select * from t');stmt(db,'select * from t').all();
      stmt(db,'select * from t').get();stmt(db,'update t set value=?').run('changed');
      [...iterate(db,'select * from t')];
      const params={from:new Uint8Array([0])};const cursor=stmt(db,'select :from x').iterate(params);
      params.from[0]=255;const row=cursor.next().value;row.x[0]=42;cursor.return();db.close();`;
    const env={...process.env};delete env.OMEM_SQL_RECORD;delete env.OMEM_SQL_RECORD_RESULTS;
    execFileSync(process.execPath,["--input-type=module","-e",source],{env,stdio:"pipe"});expect(existsSync(file)).toBe(false);
    execFileSync(process.execPath,["--input-type=module","-e",source],{env:{...env,OMEM_SQL_RECORD_RESULTS:file},stdio:"pipe"});
    const calls=readFileSync(file,"utf8").trim().split("\n").map(line=>JSON.parse(line)).filter(r=>r.kind==='call');
    expect(calls).toHaveLength(9);expect(calls[1].params).toEqual([1,'bound']);expect(calls[1].result).toEqual({changes:1});
    expect(calls[2].result).toMatchObject({rows:1,preview:[{id:1,value:'bound'}]});
    expect(calls.at(-2).method).toBe('iterate');expect(calls.at(-2).result.preview).toEqual([{id:1,value:'changed'}]);
    expect(calls.at(-1).params).toEqual([{named:{from:{blob:'00'}}}]);expect(calls.at(-1).result.preview).toEqual([{x:{blob:'00'}}]);
    // The disabled branch must not allocate a wrapper or encode values.
    const dbSource=readFileSync(new URL('../../../src/kernel/db/sync.ts',import.meta.url),'utf8');
    for(const name of ['all','one','run']) {
      const body=dbSource.slice(dbSource.indexOf('export function '+name+'<')>=0?dbSource.indexOf('export function '+name+'<'):dbSource.indexOf('export function '+name+'(')).split('\n}')[0];
      expect((body.match(/SQL_RECORDING/g)??[]).length).toBe(1);expect(body).not.toContain('SQL_RESULT_RECORDING');
    }
  });
  it("文件连接不跑迁移、不改 pragma，只读连接拒绝写入", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omem-sql-entry-")); dirs.push(dir);
    const path = join(dir, "copy.db");
    const db = openSqliteFile(path); handles.push(db);
    expect(await sqliteAll(db, "select name from sqlite_schema")).toEqual([]);
    expect(await sqliteOne(db, "pragma journal_mode")).toMatchObject({ journal_mode: "delete" });
    await exec(db, "create table things(id integer primary key, value text)");
    await run(db, "insert into things values(?, ?)", 1, "A");
    const reader = openSqliteFile(path, { readOnly: true }); handles.push(reader);
    expect(await one(reader, "select value from things")).toMatchObject({ value: "A" });
    await expect(() => run(reader, "delete from things")).rejects.toThrow(/readonly/);
  });
  it("预编译只做一次，保留绑定、结果、列信息和迭代提前结束", async () => {
    const db = memory(); await exec(db, "create table things(id integer primary key, value text)");
    const prepare = vi.spyOn(db, "prepare");
    const write = sync.stmt(db, "insert into things values(?, ?)");
    for (let i = 1; i <= 100; i++) expect(await write.run(i, `A${i}`)).toMatchObject({ changes: 1, lastInsertRowid: i });
    expect(prepare).toHaveBeenCalledTimes(1);
    const read = sync.stmt(db, "select id, value from things where id >= :from order by id");
    expect(await read.get({ from: 99 })).toMatchObject({ id: 99, value: "A99" });
    expect(await read.all({ from: 99 })).toHaveLength(2);
    expect(read.columns().map(c => c.name)).toEqual(["id", "value"]);
    for (const row of read.iterate({ from: 1 })) { expect(row.id).toBe(1); break; }
    expect(await read.all({ from: 100 })).toHaveLength(1);
    const params = { from: 99 };
    const cursor = read.iterate(params);
    params.from = 100;
    expect(cursor.next().value).toMatchObject({ id: 99 });
    cursor.return!();
    const unused = read.iterate({ from: 1 });
    unused.return!();
    expect(await read.get({ from: 100 })).toMatchObject({ id: 100 });
    expect([...sync.iterate(db, "select id from things where id >= ? order by id", 99)]).toEqual([{ id: 99 }, { id: 100 }]);
    expect(await all(db, "select value from things where id = ?", 1)).toEqual([{ value: "A1" }]);
    expect(await one(db, "select value from things where id = :id", { id: 1 })).toMatchObject({ value: "A1" });
    expect(await all(db, "select id from things where id = :id", { id: 2 })).toEqual([{ id: 2 }]);
    expect((await run(db, "update things set value=:value where id=:id", { id: 1, value: "B" })).changes).toBe(1);
  });
  it.each(["immediate", "deferred"] as const)("%s 事务异常回滚，提前返回提交，withinTx 加入已有事务", async mode => {
    const db = memory(); await exec(db, "create table things(id integer)");
    const execute = vi.spyOn(db, "exec");
    await expect(() => tx(db, async () => {
      expect(inTx(db)).toBe(true);
      await withinTx(db, () => run(db, "insert into things values(?)", 1));
      throw new Error("stop");
    }, { mode })).rejects.toThrow("stop");
    expect(execute.mock.calls[0][0]).toBe(mode === "deferred" ? "begin" : "begin immediate");
    expect(inTx(db)).toBe(false);
    expect(await all(db, "select * from things")).toEqual([]);
    expect(await tx(db, async () => { await run(db, "insert into things values(?)", 2); return "done"; }, { mode })).toBe("done");
    expect(await all(db, "select * from things")).toEqual([{ id: 2 }]);
  });
  it("事务里再开事务：里层失败只撤里层，外层失败全撤", async () => {
    const db = memory(); await exec(db, "create table things(id integer primary key)");
    const add = (id: number) => run(db, "insert into things values(?)", id);
    const ids = async () => (await all<{ id: number }>(db, "select id from things order by id")).map((r) => r.id);
    expect(await tx(db, async () => {
      await add(1);
      await expect(() => tx(db, async () => { await add(2); await tx(db, () => add(3)); throw new Error("里层"); })).rejects.toThrow("里层");
      expect(await ids()).toEqual([1]);
      // A statement that fails takes back what was written with it.
      await expect(() => tx(db, async () => { await add(4); await add(1); })).rejects.toThrow(/UNIQUE/);
      return tx(db, async () => { await add(5); return "里层的结果"; });
    })).toBe("里层的结果");
    expect(inTx(db)).toBe(false);
    expect(await ids()).toEqual([1, 5]);
    await expect(() => tx(db, async () => { await tx(db, () => add(6)); throw new Error("外层"); })).rejects.toThrow("外层");
    expect(await ids()).toEqual([1, 5]);
  });
  it("事务收尾只跟随本库，内层成功等外层提交，内层失败只逆序撤回该保存点的操作", async () => {
    const db = memory(), other = memory(), calls: string[] = [];
    const note = (key: string) => onTxEnd(db, {
      rollback: () => calls.push("-" + key),
      committed: () => { expect(inTx(db)).toBe(false); calls.push("+" + key); },
    });
    expect(() => note("outside")).toThrow(/打开的事务/);
    await tx(db, async () => {
      expect(() => onTxEnd(other, { rollback: () => {} })).toThrow(/打开的事务/);
      note("a");
      await expect(tx(db, async () => {
        note("b");
        await tx(db, () => note("c"));
        throw new Error("内层");
      })).rejects.toThrow("内层");
      expect(calls).toEqual(["-c", "-b"]);
      await tx(db, () => note("d"));
      await withinTx(db, () => note("e"));
      expect(calls).toEqual(["-c", "-b"]);
    });
    expect(calls).toEqual(["-c", "-b", "+a", "+d", "+e"]);
  });

  it("外层回滚会撤销已释放的保存点，恢复失败仍继续并保留原错误", async () => {
    const db = memory(), calls: string[] = [], original = new Error("外层"), failure = new Error("恢复失败");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(tx(db, async () => {
      onTxEnd(db, { rollback: () => calls.push("a") });
      await tx(db, () => onTxEnd(db, { rollback: () => { calls.push("b"); throw failure; }, committed: () => calls.push("错误提交") }));
      await withinTx(db, () => onTxEnd(db, { rollback: () => calls.push("c") }));
      throw original;
    })).rejects.toBe(original);
    expect(calls).toEqual(["c", "b", "a"]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("回滚"), [failure]);
  });

  it("数据库提交后收尾失败仍执行其余回调，不回滚已提交的记录", async () => {
    const db = memory(), rollback = vi.fn(), done = vi.fn(), failure = new Error("收尾失败");
    await exec(db, "create table things(id integer)");
    const execute = vi.spyOn(db, "exec");
    await expect(withinTx(db, async () => {
      await run(db, "insert into things values(?)", 1);
      onTxEnd(db, { rollback, committed: () => { throw failure; } });
      onTxEnd(db, { rollback, committed: done });
    })).rejects.toMatchObject({ message: expect.stringContaining("已提交"), errors: [failure] });
    expect(done).toHaveBeenCalledOnce();
    expect(rollback).not.toHaveBeenCalled();
    expect(execute.mock.calls.map(([sql]) => sql)).toEqual(["begin immediate", "commit"]);
    expect(await all(db, "select * from things")).toEqual([{ id: 1 }]);
  });

  it("事务收尾只允许同步回调，不能从中再开事务或查询数据库", async () => {
    const db = memory(), rollback = vi.fn();
    await tx(db, () => {
      expect(() => onTxEnd(db, { rollback: async () => {} })).toThrow(/必须同步/);
      onTxEnd(db, { rollback, committed: () => {
        expect(() => tx(db, () => {})).toThrow(/事务收尾/);
        expect(() => one(db, "select 1")).toThrow(/事务收尾/);
      } });
    });
    expect(rollback).not.toHaveBeenCalled();
  });

  it("入口与句柄执行计时，迭代不计消费者停留时间", async () => {
    const db = memory(); await exec(db, "create table things(id integer); insert into things values(1),(2)");
    sqliteFunction(db, "identity_value", { deterministic: true }, v => v);
    expect(await sqliteOne(db, "select identity_value(1) n")).toMatchObject({ n: 1 });
    await sqliteExec(db, "pragma query_only = off");
    expect((await sqliteRun(db, "insert into things values(?)", 3)).changes).toBe(1);
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock += 101);
    const read = sync.stmt(db, "select id from things order by id");
    await read.get(); await read.all(); read.columns(); [...read.iterate()];
    await exec(db, "create table more(id integer)"); await one(db, "select id from things"); await all(db, "select id from things"); await run(db, "insert into more values(1)");
    expect(loopStats().slowestSync.some(s => s.name === "sql select id from things order by id" && s.n >= 8)).toBe(true);
    const now = vi.mocked(performance.now);
    now.mockClear();
    expect(inTx(db)).toBe(false);
    expect(now).not.toHaveBeenCalled();
    openSqliteFile(":memory:").close();
    expect(loopStats().slowestSync.some(s => s.name === "sqlite open file")).toBe(true);
    resetLoopStats();
    vi.mocked(performance.now).mockImplementation(() => clock);
    for (const row of read.iterate()) { clock += 1000; expect(row.id).toBeGreaterThan(0); }
    expect(loopStats().slowestSync).toEqual([]);
  });
});
