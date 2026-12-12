import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { checkDriver, inspectDriver, manifestDigest, postgresManifest, installCommand, runInstall, installDriver, driverDirectory, nativeArtifacts, type DriverSnapshot, type Executor } from "../../../../src/kernel/db/sql-driver/dependencies.ts";
import { databaseSchema, databaseSelection, postgresOptions, savePostgresPassword } from "../../../../src/kernel/db/sql-driver/config.ts";

const dirs: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "omem-driver-unit-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const versions = Object.fromEntries(Object.entries(JSON.parse(postgresManifest.lock).packages as Record<string, { version: string }>).filter(([path]) => path.startsWith("node_modules/")).map(([path, entry]) => [path.slice(13), entry.version]));
const snapshot = (): DriverSnapshot => ({ versions: { ...versions }, digest: manifestDigest(postgresManifest) });
describe("optional driver dependencies", () => {
  it("accepts the locked installation without network access", () => { expect(checkDriver(postgresManifest, snapshot()).ready).toBe(true); });
  it("reports every missing direct dependency and an install command", () => {
    const check = checkDriver(postgresManifest, { versions: {} });
    for (const name of ["pg", "synckit", "pg-cursor"]) expect(check.message).toContain(`缺少 ${name}@`);
    expect(check.command).toBe("omem setup database --install-driver --check");
  });
  it("rejects mismatched direct and transitive versions", () => {
    const state = snapshot(); state.versions.pg = "0.0.1"; delete state.versions["pg-protocol"];
    expect(checkDriver(postgresManifest, state).problems).toEqual(expect.arrayContaining(["pg 版本 0.0.1，需要 8.23.1", expect.stringContaining("缺少 pg-protocol")]));
  });
  it("detects an application manifest/lock change even when package versions agree", () => {
    expect(checkDriver({ ...postgresManifest, manifest: postgresManifest.manifest + "\n" }, snapshot()).ready).toBe(false);
    expect(checkDriver({ ...postgresManifest, lock: postgresManifest.lock + "\n" }, snapshot()).ready).toBe(false);
  });
  it("reads a missing installation offline", () => { expect(inspectDriver(temp()).ready).toBe(false); });
  it("keeps these packages out of the app and its workspace lock", () => {
    const root = JSON.parse(readFileSync("package.json", "utf8"));
    for (const group of ["dependencies", "optionalDependencies", "devDependencies"]) for (const name of ["pg", "synckit", "pg-cursor"]) expect(root[group]?.[name]).toBeUndefined();
    expect(readFileSync("pnpm-lock.yaml", "utf8")).not.toMatch(/^\s+(?:pg|synckit|pg-cursor)(?:@|:)/m);
    for (const entry of Object.values(JSON.parse(postgresManifest.lock).packages) as { resolved?: string }[]) if (entry.resolved) expect(entry.resolved).toMatch(/^https:\/\/registry\.npmjs\.org\//);
  });
  it.each(["linux", "win32"] as const)("uses osdk/npm fixed argv on %s", platform => {
    const npm = installCommand("driver", false, platform), osdk = installCommand("driver", true, platform);
    expect(npm.args).toEqual(["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"]);
    expect(osdk.args).toEqual(["exec", "--no-deps", "--", "npm", ...npm.args]);
    expect(osdk.shell).toBe(platform === "win32"); expect(npm.cwd).toBe("driver");
  });
  it("uses osdk first, then falls back once to npm", () => {
    const commands: string[] = []; const run: Executor = cmd => { commands.push(cmd.command); return { status: cmd.command === "osdk" ? 1 : 0 }; };
    expect(runInstall("driver", true, run)).toBe("npm"); expect(commands).toEqual(["osdk", "npm"]);
    commands.length = 0; expect(runInstall("driver", false, run)).toBe("npm"); expect(commands).toEqual(["npm"]);
  });
  it("does not invoke npm again after osdk succeeds", () => {
    const commands: string[] = []; expect(runInstall("driver", true, cmd => { commands.push(cmd.command); return { status: 0 }; })).toBe("osdk"); expect(commands).toEqual(["osdk"]);
  });
  it("preserves the previous installation after a failed update", () => {
    const dir = join(temp(), "postgres"); mkdirSync(dir); writeFileSync(join(dir, "previous"), "keep");
    expect(() => installDriver(dir, { osdk: false, run: () => ({ status: 1 }) })).toThrow("安装失败");
    expect(readFileSync(join(dir, "previous"), "utf8")).toBe("keep");
  });
  it("verifies packages before recording successful installation", () => {
    const dir = join(temp(), "postgres");
    const run: Executor = cmd => {
      for (const [name, version] of Object.entries(versions)) { const path = join(cmd.cwd, "node_modules", name); mkdirSync(path, { recursive: true }); writeFileSync(join(path, "package.json"), JSON.stringify({ version })); }
      return { status: 0 };
    };
    installDriver(dir, { osdk: true, run }); expect(inspectDriver(dir).ready).toBe(true); expect(nativeArtifacts(dir)).toEqual([]);
  });
  it("refuses native artifacts and removes its staging directory", () => {
    const dir = join(temp(), "postgres");
    expect(() => installDriver(dir, { osdk: false, run: cmd => { mkdirSync(join(cmd.cwd, "node_modules")); writeFileSync(join(cmd.cwd, "node_modules", "native.node"), ""); return { status: 0 }; } })).toThrow("原生编译产物");
  });
  it("resolves the explicit test installation independently of the home", () => { expect(driverDirectory("home", { OMEM_SQL_DRIVER_DIR: "test-driver" })).toMatch(/test-driver$/); });
  it("loads source modules under native ESM without optional packages", () => {
    expect(execFileSync(process.execPath, ["--input-type=module", "-e", "await import('./src/kernel/db/sql-driver/dependencies.ts'); await import('./src/kernel/db/sql-driver/config.ts'); console.log('loaded')"], { encoding: "utf8", env: { ...process.env, OMEM_SQL_DRIVER_DIR: temp() } }).trim()).toBe("loaded");
  });
});
it("keeps the setup presence check aligned with the formal baseline", () => {
  const tables = [...readFileSync("schema/postgres/baseline.sql", "utf8").matchAll(/^create table "([^"]+)"/gm)].map(match => match[1]);
  const functions = [...new Set([...readFileSync("schema/postgres/compat.sql", "utf8").matchAll(/^create function omem_compat\.([a-z_]+)/gm)].map(match => match[1]))];
  expect(JSON.parse(readFileSync("drivers/postgres/baseline-check.json", "utf8"))).toEqual({ tables, functions });
});
describe("pre-database configuration", () => {
  it("defaults to SQLite and validates the backend env override", () => {
    expect(databaseSchema.parse(undefined)).toEqual({ backend: "sqlite" });
    expect(databaseSelection({ backend: "sqlite" }, { OMEM_DATABASE_BACKEND: "postgres" }).backend).toBe("postgres");
    expect(() => databaseSelection({ backend: "sqlite" }, { OMEM_DATABASE_BACKEND: "other" })).toThrow("sqlite 或 postgres");
  });
  it("rejects persisted URL passwords and password query options", () => {
    for (const connectionString of ["postgresql://user:secret@localhost/db", "postgresql://localhost/db?password=secret"]) expect(databaseSchema.safeParse({ postgres: { connectionString } }).success).toBe(false);
  });
  it("reads passwords from environment before a private secret file", () => {
    const dir = temp(), config = databaseSchema.parse({ backend: "postgres", postgres: { host: "localhost", passwordEnv: "DB_SECRET" } });
    savePostgresPassword(dir, "file-secret"); expect(postgresOptions(config, dir, {}).connection.password).toBe("file-secret");
    if (process.platform !== "win32") chmodSync(join(dir, "secrets", "postgres.json"), 0o644);
    expect(postgresOptions(config, dir, { DB_SECRET: "env-secret" }).connection.password).toBe("env-secret");
    expect(JSON.stringify(config)).not.toContain("secret");
  });
  it.skipIf(process.platform === "win32")("rejects a 0644 password file until its permissions are 0600", () => {
    const dir = temp(), config = databaseSchema.parse({ backend: "postgres", postgres: { connectionString: "postgresql://localhost/db" } });
    const file = join(dir, "secrets", "postgres.json");
    mkdirSync(join(dir, "secrets")); writeFileSync(file, JSON.stringify({ password: "file-secret" })); chmodSync(file, 0o644);
    expect(() => postgresOptions(config, dir, { OMEM_POSTGRES_URL: "postgresql://user:url-secret@localhost/db" }))
      .toThrow(new Error("PostgreSQL 密钥文件权限过宽；请执行 chmod 600 secrets/postgres.json"));
    chmodSync(file, 0o600);
    expect(postgresOptions(config, dir, {}).connection.password).toBe("file-secret");
  });
  it("rejects a directory as the password file", () => {
    const dir = temp(), config = databaseSchema.parse({ backend: "postgres" });
    mkdirSync(join(dir, "secrets", "postgres.json"), { recursive: true });
    expect(() => postgresOptions(config, dir, {})).toThrow("必须是普通文件");
    expect(postgresOptions(config, dir, { OMEM_POSTGRES_PASSWORD: "env-secret" }).connection.password).toBe("env-secret");
  });
  it.skipIf(process.platform === "win32")("rejects password file symlinks including dangling links", () => {
    const dir = temp(), config = databaseSchema.parse({ backend: "postgres" });
    const target = join(dir, "password.json");
    mkdirSync(join(dir, "secrets")); writeFileSync(target, JSON.stringify({ password: "file-secret" }), { mode: 0o600 });
    symlinkSync(target, join(dir, "secrets", "postgres.json"));
    expect(() => postgresOptions(config, dir, {})).toThrow("必须是普通文件");
    rmSync(target);
    expect(() => postgresOptions(config, dir, {})).toThrow("必须是普通文件");
  });
  it("passes TLS and timeout options but rejects URL TLS overriding explicit TLS", () => {
    const config = databaseSchema.parse({ backend: "postgres", postgres: { ssl: { ca: "certificate" }, statement_timeout: 20, connectionTimeoutMillis: 50 } });
    expect(postgresOptions(config, temp(), {}).connection).toMatchObject({ ssl: { ca: "certificate", rejectUnauthorized: true }, statement_timeout: 20, connectionTimeoutMillis: 50 });
    expect(() => postgresOptions(config, temp(), { OMEM_POSTGRES_URL: "postgresql://localhost/db?sslmode=require" })).toThrow("TLS 参数混用");
  });
});
