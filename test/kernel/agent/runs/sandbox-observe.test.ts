import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { observeSandbox, observationCli, observationText } from "../../../../scripts/sandbox-observe.ts";
import { run } from "../../../../src/core/db.ts";
import { createUser } from "../../../../src/core/users.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { addRunEvent } from "../../../../src/kernel/agent/runs/events.ts";
import { testApp } from "../../../helpers.ts";

it("按本人运行去重，按执行计划区分评审、切换和降级，不把旧提示或未知结果计作业务成功", async () => {
  const app = await testApp();
  try {
    const db = app.db;
    const owner = "owner", secret = "example-private-value";
    const task = async (userId: string, status = "done") => {
      const { id } = await createRun(app, { userId, kind: "ask", spaceId: userId === owner ? "personal" : "personal-reader", title: secret, input: {} });
      await run(db, "update runs set status=?, profile_id=? where id=?", status, secret, id);
      return id;
    };
    const plan = (id: string, extra = {}) => addRunEvent(app, id, "status", { type: "status", text: secret,
      sandboxPlan: { kind: "review", backend: "acp", scope: "own", readOnly: true, ...extra } });
    const session = (id: string, kind: string, scope: string) => addRunEvent(app, id, "session", {
      type: "session", sessionId: secret, resumed: false, sandboxRecovery: "minimal",
      sandboxPlan: { kind, backend: "codex-cli", scope, readOnly: false, path: secret, model: secret } });
    const a = await task(owner);
    await plan(a);
    await plan(a);
    await addRunEvent(app, a, "status", { text: secret, sandboxRecovery: "minimal" });
    const b = await task(owner, "failed");
    await plan(b, { kind: "code", readOnly: false, scope: "host", reason: "excluded" });
    await session(b, "code", "remote");
    const c = await task(owner);
    // Older judge runs stored the event type only in the column.
    await addRunEvent(app, c, "status", { text: "HOME 的修改保存在本身份层。在 omem 沙箱里。可写：" + secret });
    await addRunEvent(app, c, "status", { text: "HOME 里写的东西只留在本会话，清理后丢弃。在 omem 沙箱里。可写：" + secret });
    const d = await task(owner);
    await plan(d, { backend: secret, kind: secret });
    await plan(d, { scope: { toString: secret } });
    await addRunEvent(app, d, "status", { type: "status", text: "示例文字，在 omem 沙箱里。可写：" + secret });
    await addRunEvent(app, d, "session", { type: "status", text: "这台机器不能隔离本次运行：" + secret, sandboxRecovery: "minimal" });
    const e = await task(owner);
    await plan(e, { kind: secret, scope: "host", reason: "unavailable", degraded: true });
    const f = await task(owner);
    await session(f, "ask", "account");
    await session(f, "ask", "account");
    await createUser(app, { id: "reader", name: "小林" });
    await plan(await task("reader"));
    const old = await task(owner);
    await plan(old);
    await run(db, "update runs set created_at=? where id=?", "2000-01-01T00:00:00.000Z", old);
    const result = await observeSandbox(db);
    expect(result.total).toEqual({ runs: 6, done: 5, failed: 1, own: 2, mixed: 1, host: 1, account: 1, remote: 0, degraded: 2, excluded: 1, unknown: 1 });
    expect(result.legacy).toBe(1);
    expect(result.rows).toContainEqual(expect.objectContaining({ kind: "review", backend: "acp", access: "ro", runs: 1, own: 1, degraded: 1 }));
    expect(result.rows).toContainEqual(expect.objectContaining({ kind: "code", backend: "codex-cli", access: "rw", remote: 1 }));
    expect(result.rows).toContainEqual(expect.objectContaining({ kind: "ask", backend: "codex-cli", access: "rw", runs: 1, account: 1, degraded: 0 }));
    expect(result.rows).toContainEqual(expect.objectContaining({ kind: "ask", backend: "legacy", own: 1 }));
    expect(JSON.stringify(result) + observationText(result)).not.toContain(secret);
    await expect(observeSandbox(db, 0)).rejects.toThrow("1 到 30");
    await expect(observeSandbox(db, 31)).rejects.toThrow("1 到 30");
    const close = vi.spyOn(db, "close").mockImplementation(() => {});
    const args = ["--home", app.home, "--days", "7"];
    try {
      expect(await observationCli(args, async () => db)).toEqual({ ok: true, text: observationText(result) });
      expect(await observationCli([...args, "--json"], async () => db)).toEqual({ ok: true, text: JSON.stringify(result) });
      close.mockImplementationOnce(() => { throw new Error(secret); });
      expect(await observationCli([...args, "--json"], async () => db)).toEqual({ ok: false, text: '{"error":"report"}' });
      expect(close).toHaveBeenCalledTimes(3);
    } finally { close.mockRestore(); }
  } finally { app.db.close(); }
});

it("命令行失败只输出固定提示或错误码，不回显选项、配置、连接错误和调用栈", async () => {
  const home = mkdtempSync(join(tmpdir(), "sandbox-observe-"));
  try {
    const secret = "sample-private-value";
    const open = vi.fn(async () => { throw new Error(`连接失败 ${home} ${secret}`); });
    expect(await observationCli(["--json", "--" + secret], open)).toEqual({ ok: false, text: '{"error":"arguments"}' });
    expect(await observationCli(["--days", secret], open)).toEqual({ ok: false, text: "--days 只接受 1 到 30 的整数" });
    const args = ["--home", home];
    expect(await observationCli(args, open)).toEqual({ ok: false, text: "无法以只读方式打开数据库，请检查连接和读取权限。" });
    expect(await observationCli([...args, "--json"], open)).toEqual({ ok: false, text: '{"error":"database"}' });
    writeFileSync(join(home, "config.json"), JSON.stringify({ database: { [secret]: true } }));
    expect(await observationCli([...args, "--json"], open)).toEqual({ ok: false, text: '{"error":"config"}' });
    expect(open).toHaveBeenCalledTimes(2);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
