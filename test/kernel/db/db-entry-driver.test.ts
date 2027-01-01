import { describe, expect, it, vi } from "vitest";
import { all, exec, inTx, onTxEnd, run, sqlDriverDb, stmt, tx } from "../../../src/core/db.ts";

describe("independent driver SQL entries", () => {
  it("routes statements and transaction control through the asynchronous engine", async () => {
    const read = vi.fn(async () => [{ id: 1 }]), write = vi.fn(async () => ({ changes: 1, lastInsertRowid: 1 }));
    const db = sqlDriverDb({ read, write, scan: vi.fn(), queued: vi.fn(), close: vi.fn() });
    expect(() => db.prepare("select 1")).toThrow(/同步 prepare/);
    expect(() => db.exec("select 1")).toThrow(/同步 exec/);
    expect(await all(db, "select id from example")).toEqual([{ id: 1 }]);
    expect(await stmt(db, "select id from example").all()).toEqual([{ id: 1 }]);
    await tx(db, async () => { expect(inTx(db)).toBe(true); await run(db, "insert into example values(?)", 1); });
    expect(inTx(db)).toBe(false);
    expect(write.mock.calls).toEqual([
      ["exec", "begin immediate", [], "begin"], ["run", "insert into example values(?)", [1], "tx"], ["exec", "commit", [], "tx"],
    ]);
    await expect(() => tx(db, () => { throw new Error("rollback"); })).rejects.toThrow("rollback");
    expect(write).toHaveBeenLastCalledWith("exec", "rollback", [], "tx");
    await exec(db, "create table example(id integer)");
    expect(write).toHaveBeenLastCalledWith("exec", "create table example(id integer)", [], "alone");
  });

  it("驱动提交失败只触发回滚回调，保留提交错误", async () => {
    const failure = new Error("提交失败"), calls: string[] = [];
    const db = sqlDriverDb({ read: vi.fn(), scan: vi.fn(), queued: vi.fn(), close: vi.fn(),
      write: async (_, sql) => { calls.push(sql); if (sql === "commit") throw failure; },
    });
    await expect(tx(db, () => onTxEnd(db, {
      rollback: () => calls.push("恢复"), committed: () => calls.push("已提交"),
    }))).rejects.toBe(failure);
    expect(calls).toEqual(["begin immediate", "commit", "rollback", "恢复"]);
  });
});
