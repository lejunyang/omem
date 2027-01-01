import { spawn } from "node:child_process";
import { once } from "node:events";
import { availableParallelism } from "node:os";
import { expect, it } from "vitest";
import config from "../vitest.config.ts";

it("默认最多开 16 个测试进程，小机器保留原来的并发数", () => {
  expect(config.test?.maxWorkers).toBe(Math.min(16, Math.max(1, availableParallelism() - 1)));
});

it("测试还在等待时，父进程断开 IPC 后 worker 也会退出", async () => {
  const args = config.test?.poolOptions?.forks?.execArgv ?? [];
  const child = spawn(process.execPath, [...args, "-e", `
    process.exit = () => { throw new Error("Vitest intercepted process.exit"); };
    setInterval(() => {}, 1000);
    process.send("ready");
  `], { stdio: ["ignore", "ignore", "inherit", "ipc"], timeout: 5000 });
  try {
    const exited = once(child, "exit");
    expect(await Promise.race([once(child, "message"), exited])).toEqual(["ready", undefined]);
    child.disconnect();
    expect(await exited).toEqual([1, null]);
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
  }
});
