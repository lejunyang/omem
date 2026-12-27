import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createRun, getRun, registerHandler, requeueRun, startWorker, stopWorker, waitForRun } from "../../src/kernel/agent/run/runs.ts";
import { recordRunAI } from "../../src/kernel/agent/accounts/run-account.ts";
import { agentProfileSchema } from "../../src/core/config.ts";
import { one, openDb, run, SCHEMA_VERSION } from "../../src/core/db.ts";
import { createUser } from "../../src/core/users.ts";
import { activeAssignment, assignRun, beneficiaryFor, pinReaders, readersFor, runBeneficiary, runSubjects, runUser } from "../../src/kernel/identity/run-subjects.ts";
import { actingFor, actingMember, endActing } from "../../src/loops/rules/acting.ts";
import { testApp } from "../helpers.ts";

it("重开后缺少用户的历史子运行能沿父运行找到受益人，临时授权仍为空", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omem-subjects-"));
  try {
    const path = join(dir, "db.sqlite");
    const before = openDb(path);
    try {
      await run(before, "insert into runs(id,kind,user_id,created_at) values(?,?,?,?)", "original", "ask", "editor", new Date().toISOString());
      await run(before, "insert into runs(id,kind,parent_id,created_at) values(?,?,?,?)", "old-child", "agent", "original", new Date().toISOString());
    } finally { before.close(); }
    const db = openDb(path);
    try {
      expect(await one(db, "pragma user_version")).toEqual({ user_version: SCHEMA_VERSION });
      expect(await runSubjects({ db }, "old-child")).toEqual({ beneficiaryId: "editor", identityId: "editor", payerId: null });
      expect(await one(db, "select beneficiary_id, identity_id, payer_id from runs where id='original'"))
        .toEqual({ beneficiary_id: null, identity_id: null, payer_id: null });
      expect(activeAssignment("old-child")).toBeUndefined();
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("借用身份、替成员做事和实际选择模型账号互不覆盖，输入里的身份声明无效", async () => {
  const app = await testApp();
  const member = await createUser(app, { id: "editor", name: "编辑成员" });
  const parent = await createRun(app, { kind: "agent", title: "整理", userId: "owner", input: { identityId: member.id, beneficiaryId: member.id, payerId: member.id } });
  const { id } = parent;
  const ctx = { app, actor: "agent", runId: id, userId: "owner" };
  const key = agentProfileSchema.parse({ id: "demo", command: "demo", transport: "acp", keyRef: "example" });
  try {
    expect(await runSubjects(app, id)).toEqual({ beneficiaryId: "owner", identityId: "owner", payerId: null });
    await recordRunAI(app, id, key, false);
    await assignRun(app, id, member.id);
    expect(actingMember(ctx)).toBe(member.id);
    expect(readersFor(ctx)).toEqual(["owner"]);
    expect(beneficiaryFor(ctx)).toBe("owner");
    expect(await runSubjects(app, id)).toEqual({ beneficiaryId: "owner", identityId: member.id, payerId: "owner" });
    await assignRun(app, id, member.id, true);
    expect(beneficiaryFor(ctx)).toBe(member.id);
    const call = pinReaders(ctx);
    expect(readersFor(call)).toEqual(["owner", member.id]);
    expect(readersFor({ ...ctx, actor: "user" })).toEqual(["owner"]);
    expect(readersFor({ ...ctx, userId: member.id })).toEqual([member.id]);
    expect(actingFor({ ...ctx, actor: "user" })).toBeNull();
    expect(actingMember({ ...ctx, userId: "someone" })).toBeNull();
    expect(await runUser(app, id)).toBe("owner");
    expect(await runSubjects(app, id)).toEqual({ beneficiaryId: member.id, identityId: member.id, payerId: "owner" });
    endActing(id);
    expect(actingMember(ctx)).toBeNull();
    expect(readersFor({ ...call })).toEqual(["owner", member.id]);
    expect(readersFor(ctx)).toEqual(["owner"]);
    expect(beneficiaryFor(ctx)).toBe("owner");
    expect((await runSubjects(app, id)).identityId).toBe(member.id);
    const child = await createRun(app, { kind: "ask", title: "后续", userId: member.id, parentId: id });
    expect(await runBeneficiary(app, child.id)).toBe(member.id);
    await expect(() => assignRun(app, child.id, "someone", true)).rejects.toThrow(/本人/);
    await recordRunAI(app, child.id, { ...key, keyRef: undefined, transport: "doubao" }, true);
    expect(await runSubjects(app, child.id)).toEqual({ beneficiaryId: member.id, identityId: member.id, payerId: member.id });
    await recordRunAI(app, child.id, { ...key, peer: { id: "sample", agent: "demo" } }, true);
    expect((await runSubjects(app, child.id)).payerId).toBeNull();
    expect((await getRun(app, child.id)).ai?.account).toBeUndefined();
  } finally { endActing(id); app.db.close(); }
});

it("运行结束释放临时身份，原运行重新排队时也须重新授权", async () => {
  const app = await testApp();
  const member = await createUser(app, { id: "editor", name: "成员" });
  const r = await createRun(app, { kind: "agent", title: "核实", userId: "owner" });
  let attempt = 0;
  registerHandler("agent", async ctx => {
    expect(activeAssignment(ctx.run.id)).toBeUndefined();
    expect(await runSubjects(app, ctx.run.id)).toMatchObject({ beneficiaryId: "owner", identityId: "owner" });
    if (++attempt === 1) await assignRun(app, ctx.run.id, member.id, true);
  });
  await startWorker(app);
  try {
    expect((await waitForRun(app, r.id)).status).toBe("done");
    expect(activeAssignment(r.id)).toBeUndefined();
    expect((await runSubjects(app, r.id)).identityId).toBe(member.id);
    expect(await requeueRun(app, r.id)).toBe(true);
    expect((await waitForRun(app, r.id)).status).toBe("done");
    expect(attempt).toBe(2);
    expect((await runSubjects(app, r.id)).beneficiaryId).toBe("owner");
  } finally { stopWorker(); app.db.close(); }
});
