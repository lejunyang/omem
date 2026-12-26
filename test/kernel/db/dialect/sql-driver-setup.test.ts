import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { App } from "../../../../src/core/app.ts";
import { configSchema } from "../../../../src/core/config.ts";
import { all } from "../../../../src/core/db.ts";
import { judgeSqlDriver } from "../../../../src/kernel/base/diagnostics/health.ts";
import { driverStatus, upgradeDriver } from "../../../../src/kernel/db/sql-driver/setup.ts";

const dirs: string[] = [];
const home = () => {
  const dir = mkdtempSync(join(tmpdir(), "omem-driver-setup-")); dirs.push(dir);
  vi.stubEnv("OMEM_SQL_DRIVER_DIR", join(dir, "missing-driver")); return dir;
};
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
it("SQLite selection has no driver status or upgrade work", () => {
  const dir = home(), config = configSchema.parse({});
  expect(driverStatus(config, dir)).toBeUndefined(); expect(upgradeDriver(config, dir)).toBe(false); expect(readdirSync(dir)).toEqual([]);
});
it("does not start when PostgreSQL is selected but its packages are missing, and never falls back to SQLite", async () => {
  const dir = home(); writeFileSync(join(dir, "config.json"), JSON.stringify({ database: { backend: "postgres" } }));
  await expect(() => App.open(dir)).rejects.toThrow(/驱动依赖没有装好.*omem setup database --install-driver --check.*不会改用 SQLite/);
  expect(readdirSync(dir)).not.toContain("omem.db");
  expect(readdirSync(dir)).not.toContain("drivers");
});
it("health names missing packages of the selected PostgreSQL; SQLite has nothing to report", async () => {
  const dir = home(), app = await App.open(dir);
  try {
    expect(judgeSqlDriver(app)).toMatchObject({ bad: false, kind: "sql-driver" });
    app.config.database = { backend: "postgres" };
    expect(judgeSqlDriver(app)).toMatchObject({ bad: true, kind: "sql-driver", body: expect.stringContaining("下次启动会因此失败") });
    expect(await all(app.db, "select code from incidents where code='setup-sql-driver'")).toEqual([]);
  } finally { app.db.close(); }
});
it("the noninteractive CLI check reports missing packages without installing or saving", async () => {
  const dir = home(); const config = configSchema.parse({ database: { backend: "postgres" } });
  const { setupDatabaseSection } = await import("../../../../src/setup.ts");
  const output = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  expect(await setupDatabaseSection(config, dir, { check: true })).toBe(false);
  expect(output).toHaveBeenCalledWith(expect.stringContaining("缺少 pg@")); expect(readdirSync(dir)).toEqual([]);
});
it("CLI --check exits unsuccessfully for missing packages without changing config", () => {
  const dir = home(), text = JSON.stringify({ database: { backend: "postgres" } }); writeFileSync(join(dir, "config.json"), text);
  const result = spawnSync(process.execPath, ["src/cli.ts", "--home", dir, "setup", "database", "--check"], { encoding: "utf8", timeout: 20000, env: { ...process.env, OMEM_SQL_DRIVER_DIR: join(dir, "missing-driver") } });
  expect(result.status).toBe(1); expect(result.stderr).toContain("缺少 pg@"); expect(result.stderr).not.toContain("开发");
  expect(readFileSync(join(dir, "config.json"), "utf8")).toBe(text);
});
