import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { App } from "../src/core/app.ts";
import { configSchema } from "../src/core/config.ts";
import { all } from "../src/core/db.ts";
import { judgeSqlDriver } from "../src/core/health.ts";
import { driverStatus, upgradeDriver } from "../src/core/sql-driver/setup.ts";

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
it("starts SQLite despite missing PostgreSQL packages and records an incident for health", () => {
  const dir = home(); writeFileSync(join(dir, "config.json"), JSON.stringify({ database: { backend: "postgres" } }));
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  const app = App.open(dir);
  try {
    expect(app.config.database.backend).toBe("postgres"); expect(all(app.db, "select 1 as n")).toEqual([{ n: 1 }]);
    expect(all(app.db, "select code,message from incidents where code='setup-sql-driver'")).toEqual([{ code: "setup-sql-driver", message: expect.stringContaining("omem setup database --install-driver --check") }]);
    expect(judgeSqlDriver(app)).toMatchObject({ bad: true, kind: "sql-driver" });
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("服务仍使用 SQLite"));
    expect(readdirSync(dir)).not.toContain("drivers");
  } finally { app.db.close(); }
});
it("the noninteractive CLI check reports missing packages without installing or saving", async () => {
  const dir = home(); const config = configSchema.parse({ database: { backend: "postgres" } });
  const { setupDatabaseSection } = await import("../src/setup.ts");
  const output = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  expect(await setupDatabaseSection(config, dir, { check: true })).toBe(false);
  expect(output).toHaveBeenCalledWith(expect.stringContaining("缺少 pg@")); expect(readdirSync(dir)).toEqual([]);
});
it("CLI --check exits unsuccessfully for missing packages without changing config", () => {
  const dir = home(), text = JSON.stringify({ database: { backend: "postgres" } }); writeFileSync(join(dir, "config.json"), text);
  const result = spawnSync(process.execPath, ["src/cli.ts", "--home", dir, "setup", "database", "--check"], { encoding: "utf8", timeout: 20000, env: { ...process.env, OMEM_SQL_DRIVER_DIR: join(dir, "missing-driver") } });
  expect(result.status).toBe(1); expect(result.stderr).toContain("缺少 pg@"); expect(result.stderr).toContain("服务仍使用 SQLite");
  expect(readFileSync(join(dir, "config.json"), "utf8")).toBe(text);
});
