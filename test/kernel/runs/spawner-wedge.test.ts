import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileAsync, setSpawnerTimingForTests, spawnerStats, stopSpawner, type ExecError } from "../../../src/kernel/runs/spawner.ts";

// A file of its own: each stuck helper counts as a crash, and three in a row switch to running commands directly.
const node = process.execPath;
const failure = (p: Promise<unknown>) => p.then(() => { throw new Error("expected a failure"); }, (e: ExecError) => e);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(() => setSpawnerTimingForTests({ grace: 300, pingWait: 300, stale: 400, checkEvery: 100 }));
afterAll(() => stopSpawner());

describe("a helper that stops answering", () => {
  it("is stopped when a timed command has not come back after its deadline, and the next call gets a new one", async () => {
    // This case is about the deadline: the check for long waits (stale) must not get there first.
    setSpawnerTimingForTests({ stale: 60_000 });
    await execFileAsync(node, ["-e", ""]);
    const stuck = spawnerStats().pid!;
    const crashes = spawnerStats().crashes;
    const started = Date.now();
    const waiting = failure(execFileAsync(node, ["-e", "setTimeout(() => {}, 2000)"], { timeout: 200 }));
    await wait(50);
    process.kill(stuck, "SIGSTOP");
    const e = await waiting;
    expect(e.message).toMatch(/辅助进程没有响应/);
    expect(e.message).not.toMatch(/Command failed/);
    // timeout + grace, then the unanswered ping.
    expect(Date.now() - started).toBeGreaterThanOrEqual(750);
    expect(spawnerStats().crashes).toBe(crashes + 1);
    const r = await execFileAsync(node, ["-e", "process.stdout.write(String(process.ppid))"]);
    expect(Number(r.stdout)).not.toBe(stuck);
    expect(Number(r.stdout)).toBe(spawnerStats().pid);
    setSpawnerTimingForTests({ stale: 400 });
  });

  it("keeps a helper that answers, even when a command outlives its timeout", async () => {
    await execFileAsync(node, ["-e", ""]);
    const pid = spawnerStats().pid!;
    const crashes = spawnerStats().crashes;
    // Ignores the SIGTERM sent at its timeout and exits on its own later: execFile waits for it.
    const e = await failure(execFileAsync(node, ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => process.exit(5), 1500)"], { timeout: 200 }));
    expect(e.message).toMatch(/^Command failed/);
    expect(e.killed).toBe(true);
    expect(spawnerStats()).toMatchObject({ pid, crashes });
  });

  it("is stopped when a command without a timeout waits long and the helper does not answer a ping", async () => {
    await execFileAsync(node, ["-e", ""]);
    const stuck = spawnerStats().pid!;
    const waiting = failure(execFileAsync(node, ["-e", "setTimeout(() => {}, 2000)"]));
    await wait(50);
    process.kill(stuck, "SIGSTOP");
    const e = await waiting;
    expect(e.message).toMatch(/辅助进程没有响应/);
    const r = await execFileAsync(node, ["-e", "process.stdout.write(String(process.ppid))"]);
    expect(Number(r.stdout)).not.toBe(stuck);
  });
});
