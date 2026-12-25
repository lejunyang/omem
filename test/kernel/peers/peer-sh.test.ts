import { spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { runPeerCommand, sh } from "../../../src/kernel/peers/peer-exec.ts";
import { testApp } from "../../helpers.ts";

const control = vi.hoisted(() => ({ updateCode: 0 }));
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, spawn: (file: string, args: string[], opts: import("node:child_process").SpawnOptions) => {
    // The update handler is exercised with a local fixture, never the real upgrade script.
    if (/[\\/]scripts[\\/]upgrade\.ts$/.test(args[0] ?? "")) return actual.spawn(process.execPath, ["-e", `setTimeout(() => { console.log('fixture update'); process.exitCode = ${control.updateCode}; }, 100)`], opts);
    // Nor the network: on a shallow CI checkout, fetching a main that moved on meanwhile downloads the whole history.
    if (file === "git" && args.includes("fetch")) return actual.spawn(process.execPath, ["-e", "process.exitCode = 1"], opts);
    return actual.spawn(file, args, opts);
  } };
});

describe("异步远程命令", () => {
  it("等待退出期间事件循环继续运行，并保留返回码和输出", async () => {
    let ticked = false;
    const timer = setTimeout(() => { ticked = true; }, 20);
    const result = await sh(process.execPath, ["-e", "setTimeout(() => { process.stdout.write('done'); process.stderr.write('warning'); process.exitCode = 7; }, 100)"], process.cwd());
    clearTimeout(timer);
    expect(ticked).toBe(true);
    expect(result).toEqual({ code: 7, stdout: "done", stderr: "warning" });
  });

  it("超时与启动失败返回 null，不抛出错误", async () => {
    expect(await sh(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], process.cwd(), 100)).toEqual({ code: null, stdout: "", stderr: "" });
    expect(await sh(process.execPath, [], "missing-command-directory")).toEqual({ code: null, stdout: "", stderr: "" });
  });

  it.skipIf(process.platform === "win32")("子进程处理超时信号后自行退出时保留它的退出码", async () => {
    const script = "process.on('SIGTERM', () => process.exit(7)); console.log('ready'); setInterval(() => {}, 1000)";
    const original = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", timeout: 500 });
    expect(await sh(process.execPath, ["-e", script], process.cwd(), 500)).toEqual({ code: original.status, stdout: original.stdout, stderr: original.stderr });
  });

  it("按原来的字符数保留末尾，包含多字节输出", async () => {
    const script = "process.stdout.write('前'.repeat(210000) + '结尾'); process.stderr.write('后'.repeat(60000) + '末尾')";
    const original = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", maxBuffer: 50_000_000 });
    expect(await sh(process.execPath, ["-e", script], process.cwd())).toEqual({ code: original.status, stdout: original.stdout.slice(-200_000), stderr: original.stderr.slice(-50_000) });
  });

  it("两条输出流合计超出原 maxBuffer 时中止进程", async () => {
    const script = "const b = Buffer.alloc(1000000, 'x'); setInterval(() => { process.stdout.write(b); process.stderr.write(b); }, 2)";
    const result = await sh(process.execPath, ["-e", script], process.cwd(), 10000);
    expect(result.code).toBeNull();
    expect(result.stdout).toBe("x".repeat(200_000));
    expect(result.stderr).toBe("x".repeat(50_000));
  });

  it("升级处理器等待命令结束再判断成败，保留原返回字段", async () => {
    const app = await testApp();
    try {
      expect(await runPeerCommand(app, "update", { restart: false })).toEqual({ ok: true, output: "fixture update\n", restarting: false });
      control.updateCode = 3;
      expect(await runPeerCommand(app, "update", { restart: false })).toEqual({ ok: false, code: 3, output: "fixture update\n" });
    } finally { control.updateCode = 0; app.db.close(); }
  });
});
