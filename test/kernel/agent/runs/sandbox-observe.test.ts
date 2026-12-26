import { expect, it } from "vitest";
import { observeSandbox, observationText } from "../../../../scripts/sandbox-observe.ts";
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
    const a = await task(owner);
    await plan(a);
    await plan(a);
    await addRunEvent(app, a, "status", { text: secret, sandboxRecovery: "minimal" });
    const b = await task(owner, "failed");
    await plan(b, { kind: "code", readOnly: false, scope: "host", reason: "excluded" });
    await plan(b, { kind: "code", readOnly: false, scope: "remote", backend: "codex-cli" });
    const c = await task(owner);
    await addRunEvent(app, c, "status", { type: "status", text: "HOME 的修改保存在本身份层。在 omem 沙箱里。可写：" + secret });
    const d = await task(owner);
    await plan(d, { backend: secret, kind: secret });
    await plan(d, { scope: { toString: secret } });
    await addRunEvent(app, d, "status", { type: "status", text: "示例文字，在 omem 沙箱里。可写：" + secret });
    const e = await task(owner);
    await plan(e, { kind: secret, scope: "host", reason: "unavailable", degraded: true });
    await createUser(app, { id: "reader", name: "小林" });
    await plan(await task("reader"));
    const old = await task(owner);
    await plan(old);
    await run(db, "update runs set created_at=? where id=?", "2000-01-01T00:00:00.000Z", old);
    const result = await observeSandbox(db);
    expect(result.total).toEqual({ runs: 5, done: 4, failed: 1, own: 2, mixed: 1, host: 1, account: 0, remote: 0, degraded: 2, excluded: 1, unknown: 1 });
    expect(result.legacy).toBe(1);
    expect(result.rows).toContainEqual(expect.objectContaining({ kind: "review", backend: "acp", access: "ro", runs: 1, own: 1, degraded: 1 }));
    expect(result.rows).toContainEqual(expect.objectContaining({ kind: "code", backend: "codex-cli", access: "rw", remote: 1 }));
    expect(result.rows).toContainEqual(expect.objectContaining({ kind: "ask", backend: "legacy", own: 1 }));
    expect(JSON.stringify(result) + observationText(result)).not.toContain(secret);
    await expect(observeSandbox(db, 0)).rejects.toThrow("1 到 30");
    await expect(observeSandbox(db, 31)).rejects.toThrow("1 到 30");
  } finally { app.db.close(); }
});
