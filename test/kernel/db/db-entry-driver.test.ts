import { describe, expect, it, vi } from "vitest";
import { all, exec, inTx, run, sqlDriverDb, stmt, tx } from "../../../src/core/db.ts";

// The adapter only exposes execution; App/openDb still own SQLite file operations.
describe("independent driver SQL entries", () => {
  it("routes statements and transaction control to the synchronous facade", async () => {
    const statement = { all: vi.fn(() => [{ id: 1 }]), get: vi.fn(), run: vi.fn(() => ({ changes: 1, lastInsertRowid: 1 })), iterate: vi.fn(), columns: vi.fn(() => []) };
    const driver = { stmt: vi.fn(() => statement), exec: vi.fn(), inTx: false, begin: vi.fn(() => { driver.inTx = true; }), commit: vi.fn(() => { driver.inTx = false; }), rollback: vi.fn(() => { driver.inTx = false; }), tx<T>(fn: () => T): T {
      driver.begin();
      try { const result = fn(); driver.commit(); return result; }
      catch (error) { if (driver.inTx) driver.rollback(); throw error; }
    } };
    const db = sqlDriverDb(driver);
    expect(await all(db, "select id from example")).toEqual([{ id: 1 }]);
    expect(await stmt(db, "select id from example").all()).toEqual([{ id: 1 }]);
    await tx(db, async () => { expect(inTx(db)).toBe(true); await run(db, "insert into example values(?)", 1); });
    expect(inTx(db)).toBe(false);
    expect(driver.begin).toHaveBeenCalledTimes(1);
    expect(driver.commit).toHaveBeenCalledTimes(1);
    await expect(() => tx(db, () => { throw new Error("rollback"); })).rejects.toThrow("rollback");
    expect(driver.rollback).toHaveBeenCalledTimes(1);
    await exec(db, "create table example(id integer)");
    expect(driver.exec).toHaveBeenCalledWith("create table example(id integer)");
  });
});
