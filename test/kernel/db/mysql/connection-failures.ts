import { expect } from "vitest";
import type { DbEngine } from "../../../../src/kernel/db/engine.ts";

export const command = (driver: DbEngine, sql: string) => driver.write("exec", sql, [], sql.startsWith("begin") ? "begin" : "tx");
const get = (driver: DbEngine, sql: string) => driver.write("get", sql, [], "tx") as Promise<Record<string, number>>;

export async function connectionFailures(driver: DbEngine, sleep: string, session: string, kill: (id: number) => Promise<unknown>) {
  const id = async () => (await get(driver, session)).pid;
  try {
    const first = await id();
    await expect(get(driver, sleep)).rejects.toMatchObject({ category: "timeout" });
    expect(await id()).not.toBe(first);
    await command(driver, "begin");
    await expect(get(driver, sleep)).rejects.toMatchObject({ category: "timeout" });
    await expect(id()).rejects.toMatchObject({ category: "disconnected" });
    await expect(command(driver, "rollback")).rejects.toMatchObject({ category: "disconnected" });
    await command(driver, "begin");
    await kill(await id());
    await expect(id()).rejects.toMatchObject({ category: "disconnected" });
    await expect(id()).rejects.toMatchObject({ category: "disconnected" });
    await expect(command(driver, "rollback")).rejects.toMatchObject({ category: "disconnected" });
    await command(driver, "begin");
    const dead = await id();
    await kill(dead);
    await expect(command(driver, "commit")).rejects.toMatchObject({ category: "unknown-result" });
    expect(await id()).not.toBe(dead);
    // Closed while nobody uses it: whoever comes next does not hear of it, whether they write, read or go row by row.
    const again = async (ask: () => Promise<number>) => {
      const before = await ask();
      await kill(before);
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(await ask()).not.toBe(before);
    };
    await again(id);
    await again(async () => (await driver.read("get", session, []) as Record<string, number>).pid);
    await again(async () => { for await (const [row] of driver.scan(session, [])) return (row as Record<string, number>).pid; return 0; });
  } finally { await driver.close(); }
}
