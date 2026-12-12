import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createRun, getRun, registerHandler, requeueRun, startWorker, stopWorker, waitForRun } from "../../src/kernel/agent/run/runs.ts";
import { recordRunAI } from "../../src/kernel/agent/accounts/run-account.ts";
import { agentProfileSchema } from "../../src/core/config.ts";
import { migrations, one, openDb, run } from "../../src/core/db.ts";
import { createUser } from "../../src/core/users.ts";
import { activeAssignment, assignRun, beneficiaryFor, runSubjects, runUser } from "../../src/kernel/identity/run-subjects.ts";
import { actingFor, actingMember, endActing } from "../../src/loops/rules/acting.ts";
import { testApp } from "../helpers.ts";

it("旧库不回填临时授权，缺少用户的历史子运行仍能沿父运行找到受益人", () => {
  const dir = mkdtempSync(join(tmpdir(), "omem-subjects-"));
  try {
    const path = join(dir, "db.sqlite");
    const before = openDb(path, { through: 279 });
    try {
      run(before, "insert into runs(id,kind,user_id,created_at) values(?,?,?,?)", "original", "ask", "editor", new Date().toISOString());
      run(before, "insert into runs(id,kind,parent_id,created_at) values(?,?,?,?)", "old-child", "agent", "original", new Date().toISOString());
    } finally { before.close(); }
    const db = openDb(path);
    try {
      expect(one(db, "pragma user_version")).toEqual({ user_version: migrations.length });
      expect(runSubjects({ db }, "old-child")).toEqual({ beneficiaryId: "editor", identityId: "editor", payerId: null });
      expect(one(db, "select beneficiary_id, identity_id, payer_id from runs where id='original'"))
        .toEqual({ beneficiary_id: null, identity_id: null, payer_id: null });
      expect(activeAssignment("old-child")).toBeUndefined();
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("借用身份、替成员做事和实际选择模型账号互不覆盖，输入里的身份声明无效", () => {
  const app = testApp();
  const member = createUser(app, { id: "editor", name: "编辑成员" });
  const parent = createRun(app, { kind: "agent", title: "整理", userId: "owner", input: { identityId: member.id, beneficiaryId: member.id, payerId: member.id } });
  const { id } = parent;
  const ctx = { app, actor: "agent", runId: id, userId: "owner" };
  const key = agentProfileSchema.parse({ id: "demo", command: "demo", transport: "acp", keyRef: "example" });
  try {
    expect(runSubjects(app, id)).toEqual({ beneficiaryId: "owner", identityId: "owner", payerId: null });
    recordRunAI(app, id, key, false);
    assignRun(app, id, member.id);
    expect(actingMember(ctx)).toBe(member.id);
    expect(beneficiaryFor(ctx)).toBe("owner");
    expect(runSubjects(app, id)).toEqual({ beneficiaryId: "owner", identityId: member.id, payerId: "owner" });
    assignRun(app, id, member.id, true);
    expect(beneficiaryFor(ctx)).toBe(member.id);
    expect(actingFor({ ...ctx, actor: "user" })).toBeNull();
    expect(actingMember({ ...ctx, userId: "someone" })).toBeNull();
    expect(runUser(app, id)).toBe("owner");
    expect(runSubjects(app, id)).toEqual({ beneficiaryId: member.id, identityId: member.id, payerId: "owner" });
    endActing(id);
    expect(actingMember(ctx)).toBeNull();
    expect(beneficiaryFor(ctx)).toBe("owner");
    expect(runSubjects(app, id).identityId).toBe(member.id);
    const child = createRun(app, { kind: "ask", title: "后续", userId: member.id, parentId: id });
    expect(beneficiaryFor({ app, runId: child.id, actor: "agent" })).toBe(member.id);
    expect(() => assignRun(app, child.id, "someone", true)).toThrow(/本人/);
    recordRunAI(app, child.id, { ...key, keyRef: undefined, transport: "doubao" }, true);
    expect(runSubjects(app, child.id)).toEqual({ beneficiaryId: member.id, identityId: member.id, payerId: member.id });
    recordRunAI(app, child.id, { ...key, peer: { id: "sample", agent: "demo" } }, true);
    expect(runSubjects(app, child.id).payerId).toBeNull();
    expect(getRun(app, child.id).ai?.account).toBeUndefined();
  } finally { endActing(id); app.db.close(); }
});

it("运行结束释放临时身份，原运行重新排队时也须重新授权", async () => {
  const app = testApp();
  const member = createUser(app, { id: "editor", name: "成员" });
  const r = createRun(app, { kind: "agent", title: "核实", userId: "owner" });
  let attempt = 0;
  registerHandler("agent", async ctx => {
    expect(activeAssignment(ctx.run.id)).toBeUndefined();
    expect(runSubjects(app, ctx.run.id)).toMatchObject({ beneficiaryId: "owner", identityId: "owner" });
    if (++attempt === 1) assignRun(app, ctx.run.id, member.id, true);
  });
  startWorker(app);
  try {
    expect((await waitForRun(app, r.id)).status).toBe("done");
    expect(activeAssignment(r.id)).toBeUndefined();
    expect(runSubjects(app, r.id).identityId).toBe(member.id);
    expect(requeueRun(app, r.id)).toBe(true);
    expect((await waitForRun(app, r.id)).status).toBe("done");
    expect(attempt).toBe(2);
    expect(runSubjects(app, r.id).beneficiaryId).toBe("owner");
  } finally { stopWorker(); app.db.close(); }
});
