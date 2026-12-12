import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, describe, expect, it, vi } from "vitest";
import { execFileAsync, spawnerStats, stopSpawner, type ExecError } from "../../../src/kernel/runs/spawner.ts";

const node = process.execPath;
const direct = promisify(execFile);
const failure = (p: Promise<unknown>) => p.then(() => { throw new Error("expected a failure"); }, (e: ExecError) => e);

afterAll(() => stopSpawner());

describe("spawner helper answers like promisify(execFile)", () => {
  it("runs a command in the helper, not in this process", async () => {
    const before = spawnerStats().handled;
    const r = await execFileAsync(node, ["-e", "process.stdout.write(String(process.ppid)); process.stderr.write('note')"]);
    expect(r.stderr).toBe("note");
    const stats = spawnerStats();
    expect(stats.pid).toBeTypeOf("number");
    expect(Number(r.stdout)).toBe(stats.pid);
    expect(Number(r.stdout)).not.toBe(process.pid);
    expect(stats.handled).toBe(before + 1);
  });

  it("rejects a non-zero exit the way execFile does, with its output", async () => {
    const args = ["-e", "process.stdout.write('{\"ok\":false}'); process.stderr.write('bad thing'); process.exit(3)"];
    const [ours, theirs] = await Promise.all([failure(execFileAsync(node, args)), failure(direct(node, args))]);
    expect(ours).toBeInstanceOf(Error);
    expect(ours.message).toMatch(/^Command failed/);
    expect(ours.message).toBe(theirs.message);
    expect({ code: ours.code, killed: ours.killed, signal: ours.signal, cmd: ours.cmd, stdout: ours.stdout, stderr: ours.stderr })
      .toEqual({ code: 3, killed: false, signal: null, cmd: (theirs as ExecError).cmd, stdout: '{"ok":false}', stderr: "bad thing" });
  });

  it("kills a command that runs past its timeout", async () => {
    const e = await failure(execFileAsync(node, ["-e", "setTimeout(() => {}, 30000)"], { timeout: 300 }));
    expect(e.message).toMatch(/^Command failed/);
    expect(e).toMatchObject({ killed: true, signal: "SIGTERM", code: null });
  });

  it("carries large output whole, and cuts it at maxBuffer like execFile", async () => {
    const big = ["-e", "const s = 'é'.repeat(1 << 20); for (let i = 0; i < 24; i++) process.stdout.write(s)"];
    const r = await execFileAsync(node, big, { maxBuffer: 64 * 1024 * 1024 });
    expect(r.stdout.length).toBe(24 << 20);
    const [ours, theirs] = await Promise.all([failure(execFileAsync(node, big, { maxBuffer: 1000 })), failure(direct(node, big, { maxBuffer: 1000 }))]);
    expect(ours.code).toBe("ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
    expect(ours.message).toBe(theirs.message);
    expect(Buffer.byteLength(ours.stdout as string)).toBeLessThanOrEqual(1000);
  });

  it("returns Buffers when asked", async () => {
    const r = await execFileAsync(node, ["-e", "process.stdout.write(Buffer.from([0, 255, 1]))"], { encoding: "buffer" });
    expect(Buffer.isBuffer(r.stdout)).toBe(true);
    expect([...r.stdout]).toEqual([0, 255, 1]);
  });

  it("writes input to stdin and closes it", async () => {
    const r = await execFileAsync(node, ["-e", "let s = ''; process.stdin.on('data', d => s += d).on('end', () => process.stdout.write(s.toUpperCase()))"], { input: "项目 a" });
    expect(r.stdout).toBe("项目 A");
  });

  it("uses the given env, and the service's env as it is now when none is given", async () => {
    const show = ["-e", "process.stdout.write(String(process.env.OMEM_SPAWNER_PROBE ?? '-'))"];
    expect((await execFileAsync(node, show, { env: { OMEM_SPAWNER_PROBE: "given" } })).stdout).toBe("given");
    vi.stubEnv("OMEM_SPAWNER_PROBE", "changed later");
    try { expect((await execFileAsync(node, show)).stdout).toBe("changed later"); }
    finally { vi.unstubAllEnvs(); }
    expect((await execFileAsync(node, show)).stdout).toBe("-");
  });

  it("runs in the given cwd and reports a missing program like execFile", async () => {
    expect((await execFileAsync(node, ["-e", "process.stdout.write(process.cwd())"], { cwd: "/" })).stdout).toBe("/");
    const e = await failure(execFileAsync("omem-no-such-program", []));
    expect(e.code).toBe("ENOENT");
  });

  it("stops a command when the caller aborts", async () => {
    const stop = new AbortController();
    const running = failure(execFileAsync(node, ["-e", "setTimeout(() => {}, 30000)"], { signal: stop.signal }));
    setTimeout(() => stop.abort(), 200);
    const e = await running;
    expect(e.name).toBe("AbortError");
    const already = await failure(execFileAsync(node, ["-e", ""], { signal: AbortSignal.abort() }));
    expect(already.name).toBe("AbortError");
  });

  it("answers commands in flight when the helper dies, and starts a new one for the next", async () => {
    await execFileAsync(node, ["-e", ""]);
    const first = spawnerStats().pid!;
    const crashes = spawnerStats().crashes;
    const waiting = failure(execFileAsync(node, ["-e", "setTimeout(() => {}, 30000)"]));
    await new Promise((r) => setTimeout(r, 200));
    process.kill(first, "SIGKILL");
    const e = await waiting;
    expect(e.message).toMatch(/辅助进程意外退出/);
    expect(e.message).not.toMatch(/Command failed/);
    expect(spawnerStats().crashes).toBe(crashes + 1);
    const r = await execFileAsync(node, ["-e", "process.stdout.write(String(process.ppid))"]);
    expect(Number(r.stdout)).not.toBe(first);
    expect(Number(r.stdout)).toBe(spawnerStats().pid);
  });

  it("runs commands in this process for a while after the helper keeps dying", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (let i = 0; i < 3 && !spawnerStats().directUntil; i++) {
        await execFileAsync(node, ["-e", ""]);
        const pid = spawnerStats().pid!;
        const exited = new Promise<void>((r) => { const t = setInterval(() => { if (spawnerStats().pid !== pid) { clearInterval(t); r(); } }, 20); });
        process.kill(pid, "SIGKILL");
        await exited;
      }
      expect(spawnerStats().directUntil).not.toBeNull();
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/辅助进程连续退出/));
      const direct = spawnerStats().direct;
      const r = await execFileAsync(node, ["-e", "process.stdout.write(String(process.ppid))"]);
      expect(Number(r.stdout)).toBe(process.pid);
      expect(spawnerStats().direct).toBe(direct + 1);
    } finally { warn.mockRestore(); }
  });
});
