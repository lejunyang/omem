import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import { cliRuntime } from "../../src/app/cli/runtime.ts";
import { serviceCommands } from "../../src/app/cli/service.ts";
import { formatService, launchService, manageService, serviceEnvironment, stillStarting } from "../../src/core/service.ts";
import { tail } from "../../src/kernel/peers/maintenance.ts";
import { one, openDb, run, sqliteExec, sqliteFilePath } from "../../src/core/db.ts";
import { sqliteTestApp } from "../helpers.ts";

describe("background service desktop environment", () => {
  it("carries desktop access from the terminal and clears values left by an earlier login", () => {
    expect(serviceEnvironment({ DISPLAY: ":12", XAUTHORITY: "/tmp/example-xauth", OMEM_TOOL_AAD: "/opt/example/aad", UNRELATED_SECRET: "private" })).toEqual({
      DISPLAY: ":12", XAUTHORITY: "/tmp/example-xauth", WAYLAND_DISPLAY: "", XDG_RUNTIME_DIR: "", DBUS_SESSION_BUS_ADDRESS: "", OMEM_TOOL_AAD: "/opt/example/aad",
    });
    expect(serviceEnvironment({}).DISPLAY).toBe("");
  });
});

describe("background service upgrades", () => {
  const file = "ecosystem.json";
  const script = join("app", "cli.js");
  const restart = ["startOrRestart", file, "--only", "omem", "--update-env"];

  it("preserves the existing registration on first install and same-path restarts", async () => {
    const command = vi.fn(async (_args: string[]) => "");
    await launchService(command, file, undefined, script);
    await launchService(command, file, script, script);
    expect(command.mock.calls).toEqual([[restart], [restart]]);
  });

  it("replaces only the server registration when switching installs, and stops on a failed shutdown", async () => {
    const command = vi.fn(async (_args: string[]) => "");
    const old = join("other", "cli.js");
    await launchService(command, file, old, script);
    expect(command.mock.calls).toEqual([[["delete", "omem"]], [restart]]);
    command.mockClear().mockRejectedValueOnce(new Error("busy"));
    await expect(launchService(command, file, old, script)).rejects.toThrow("busy");
    expect(command.mock.calls).toEqual([[["delete", "omem"]]]);
  });
});

it("service status does not initialize a missing store or migrate an older one", async () => {
  const app = await sqliteTestApp();
  const path = join(app.home, "omem.db");
  const missing = join(app.home, "no-store");
  const open = vi.fn(async () => { throw new Error("must not initialize"); });
  const status = async (home: string) => {
    const program = new Command().exitOverride();
    serviceCommands(program, { ...cliRuntime(program), home: () => home, open });
    await program.parseAsync(["service", "status"], { from: "user" });
  };
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
  try {
    await status(missing);
    expect(existsSync(missing)).toBe(false);
    expect(log.mock.calls.flat().join("\n")).toContain("找不到服务的数据库");
    const base = await manageService(missing, "status");
    expect(formatService(base)).not.toContain("另一个程序入口");
    expect(formatService({ ...base, differentEntry: true })).toContain("请等成员任务结束");
    log.mockClear();
    await status(app.home);
    expect(log).toHaveBeenCalledWith("当前有 0 个任务在运行，其中 0 个登记了托管进程。");
    expect(log.mock.calls.flat().join("\n")).toContain("服务状态：还没有记录");
    const inspection = openDb(path, { readOnly: true });
    try {
      expect(sqliteFilePath(inspection)).toBe(path);
      await expect(run(inspection, "insert into kv(key,value) values ('status_test','bad')")).rejects.toThrow(/readonly|read-only|只读/i);
    } finally { inspection.close(); }
    await sqliteExec(app.db, "pragma user_version=333");
    const config = existsSync(join(app.home, "config.json")) ? readFileSync(join(app.home, "config.json"), "utf8") : null;
    log.mockClear();
    await status(app.home);
    expect(log.mock.calls.flat().join("\n")).toMatch(/状态查询.*版本不一致.*当前 333/);
    expect(await one(app.db, "pragma user_version")).toMatchObject({ user_version: 333 });
    expect(existsSync(join(app.home, "config.json")) ? readFileSync(join(app.home, "config.json"), "utf8") : null).toBe(config);
    expect(open).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
    log.mockRestore();
    app.db.close();
    rmSync(app.home, { recursive: true, force: true });
  }
});

describe("service start without a web answer yet", () => {
  const online = (pid: number, restarts = 0) => ({ pid, pm2_env: { status: "online", restart_time: restarts } });
  it("is still starting while the same process stays online; a crash, restart or stop is a failure", () => {
    expect(stillStarting(false, online(10), online(10))).toBe(true);
    expect(stillStarting(true, online(10), online(10))).toBe(false);
    expect(stillStarting(false, online(10), online(11, 1))).toBe(false);
    expect(stillStarting(false, online(10), online(10, 1))).toBe(false);
    expect(stillStarting(false, online(10), { pid: 10, pm2_env: { status: "errored" } })).toBe(false);
    expect(stillStarting(false, null, online(10))).toBe(false);
    expect(stillStarting(false, online(10), null)).toBe(false);
  });
});

describe("service logs", () => {
  const file = () => join(mkdtempSync(join(tmpdir(), "omem-logs-")), "example.log");

  it.each(["", "\n", "\r\n"])("counts the last line once with ending %j and keeps blank lines", (end) => {
    const path = file();
    expect(tail(path, 1)).toBe("");
    writeFileSync(path, "");
    expect(tail(path, 1)).toBe("");
    writeFileSync(path, "早先\r\n上一行\r\n\r\n最后一行" + end);
    expect(tail(path, 1)).toBe("最后一行");
    expect(tail(path, 3)).toBe("上一行\n\n最后一行");
    expect(tail(path, 8)).toBe("早先\n上一行\n\n最后一行");
    writeFileSync(path, "早先\n上一行\n\n");
    expect(tail(path, 2)).toBe("上一行\n");
  });

  it("decodes UTF-8 across chunks and never exceeds the remote byte limit", () => {
    const path = file();
    const line = "测".repeat(750_000);
    writeFileSync(path, "前一行\n" + line);
    const remote = tail(path, 1);
    expect(Buffer.byteLength(remote)).toBeLessThanOrEqual(2_000_000);
    expect(remote).toBe("测".repeat(Math.floor(2_000_000 / 3)));
    expect(tail(path, 1, Infinity)).toBe(line);
  });

  it("reads both local files even with a broken config and rejects invalid counts", async () => {
    const home = mkdtempSync(join(tmpdir(), "omem-logs-"));
    writeFileSync(join(home, "config.json"), "{");
    const logs = join(home, "service", "logs");
    mkdirSync(logs, { recursive: true });
    for (const stream of ["out", "err"]) writeFileSync(join(logs, `omem.${stream}.log`), `早先\n${stream}\n`);
    const cli = async (n: string) => {
      const program = new Command().exitOverride().configureOutput({ writeErr() {} });
      serviceCommands(program, { ...cliRuntime(program), home: () => home });
      await program.parseAsync(["service", "logs", "-n", n], { from: "user" });
    };
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await cli("1");
      expect(log).toHaveBeenCalledWith("out");
      expect(log).toHaveBeenCalledWith("err");
      for (const n of ["0", "-1", "1.5", "abc"]) await expect(cli(n)).rejects.toThrow(/行数/);
    } finally { log.mockRestore(); }
  });
});
