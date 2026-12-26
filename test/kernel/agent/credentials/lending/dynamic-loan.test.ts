import { describe, expect, it, vi } from "vitest";
import { args, name, kind, resource, app, token, server, runId, drop, registerFixture, verify, pendingConfirmation, gate } from "../execution-fixture.ts";
import { answerAsk, listAsks } from "../../../../../src/kernel/asks/asks.ts";
import { knownAccess, recordAccess } from "../../../../../src/kernel/agent/credentials/credential-access.ts";
import { createRun, setRunOutput } from "../../../../../src/kernel/agent/run/runs.ts";
import { callTool, issueToolToken, revokeToolToken, toolContextForToken } from "../../../../../src/agents/tools.ts";
import { all, run } from "../../../../../src/core/db.ts";

const scope = "view:fields-ab";
async function dynamic(exact: string | undefined = scope) {
  drop();
  await registerFixture(undefined, () => ({ op: "inspect", effect: "read", dynamic: true, ...(exact ? { resource: exact } : {}) }));
  app.config.credentials.ownerFallback = true;
}
async function grants() { return all(app.db, "select * from credential_run_grants"); }

describe("按本次查询核对出借权限", () => {
  it("持有人无权：不执行、不发卡，旧命令范围的成功记录和整个任务允许使用本人账号都不能覆盖", async () => {
    await dynamic();
    await setRunOutput(app, runId, { ownerLogin: true });
    await recordAccess(app, kind, resource, "owner", true, "test");
    verify.mockResolvedValue({ allowed: false });
    const result = await gate();
    expect(result).toMatchObject({ decision: "deny" });
    expect(result.execution).toBeUndefined();
    expect(verify).toHaveBeenCalledWith(expect.objectContaining({ userId: "owner" }),
      { resource: scope, user: "owner", command: { name, args } });
    expect(await listAsks(app, { userId: "owner" })).toHaveLength(0);
    expect((await knownAccess(app, kind, scope, "owner"))?.allowed).toBe(0);
  });

  it("持有人对完整调用有读取权才自动运行；同一资源的新调用也会重查", async () => {
    await dynamic();
    verify.mockResolvedValueOnce({ allowed: true, verifiedRead: true }).mockResolvedValueOnce({ allowed: false });
    expect((await gate()).execution?.code).toBe(0);
    const other = [...args, "--field", "b"];
    expect((await gate(other)).decision).toBe("deny");
    expect(verify.mock.calls.map(([ctx, request]) => [ctx.userId, request.user, request.resource, request.command?.args]))
      .toEqual([["owner", "owner", scope, args], ["owner", "owner", scope, other]]);
    expect(await grants()).toHaveLength(0);
  });

  it("部分证明须逐条确认；不继承旧批准，也不把本次同意存为任务批准", async () => {
    await dynamic();
    verify.mockResolvedValue({ allowed: true }); // Resource visible, exact field access unverified.
    const first = gate();
    const card = await pendingConfirmation();
    expect(card.question).toContain("未能核实");
    expect(card.options.map(o => o.label)).toEqual(["这一次可以", "不行"]);
    await answerAsk(app, card.id, { by: "owner", choice: 0 });
    expect((await first).execution?.code).toBe(0);
    expect(await knownAccess(app, kind, scope, "owner")).toBeUndefined(); // An accepted invocation is not evidence of a grant.
    const next = gate();
    const second = await pendingConfirmation();
    expect(second.id).not.toBe(card.id);
    await answerAsk(app, second.id, { by: "owner", choice: 1 });
    expect((await next).decision).toBe("deny");
    expect(await grants()).toHaveLength(0);
  });

  it("确认等待期间由未知变成无权，点击同意仍不执行", async () => {
    await dynamic();
    verify.mockResolvedValueOnce({ allowed: null }).mockResolvedValueOnce({ allowed: false });
    const first = gate(), card = await pendingConfirmation();
    await answerAsk(app, card.id, { by: "owner", choice: 0 });
    const result = await first;
    expect(result.decision).toBe("deny");
    expect(result.execution).toBeUndefined();
    expect((await knownAccess(app, kind, scope, "owner"))?.allowed).toBe(0);
  });

  it("缺少本次作用范围：不拿静态命令或通用任务当作权限凭据", async () => {
    await dynamic("");
    await setRunOutput(app, runId, { ownerLogin: true });
    await recordAccess(app, kind, resource, "owner", true, "test");
    const first = gate(), card = await pendingConfirmation();
    expect(card.question).toContain("未能核实");
    await answerAsk(app, card.id, { by: "owner", choice: 1 });
    expect((await first).decision).toBe("deny");
    expect(verify).not.toHaveBeenCalled();
  });

  it("短期的确切拒绝先不打扰；过期重新查，不用一个月前的判断阻止今天的授权", async () => {
    await dynamic();
    await recordAccess(app, kind, scope, "owner", false, "test");
    expect((await gate()).decision).toBe("deny");
    expect(await listAsks(app, { userId: "owner" })).toHaveLength(0);
    await run(app.db, "update credential_access set observed_at=? where kind=? and resource=? and user_id=?",
      new Date(Date.now() - 6 * 60_000).toISOString(), kind, scope, "owner");
    verify.mockResolvedValue({ allowed: true, verifiedRead: true });
    expect((await gate()).execution?.code).toBe(0);
    expect((await knownAccess(app, kind, scope, "owner", true))?.allowed).toBe(1);
  });

  it("普通访客的内联查询：权限待确认时一次批准，真实执行入口不会替换参数或隐式再次借用", async () => {
    await dynamic();
    const guestRun = (await createRun(app, { userId: "owner", kind: "ask", title: "访客代做", spaceId: "personal" })).id;
    await run(app.db, "update runs set status='running' where id=?", guestRun);
    const auth = issueToolToken({ actor: "agent", userId: "owner", commandHomeUser: null, runId: guestRun,
      spaceId: "personal", spaces: [], tools: new Set() });
    try {
      verify.mockResolvedValue({ allowed: null });
      app.config.credentials.lending = "auto";
      const pending = (async () => gate(args, {}, auth))();
      await vi.waitFor(async () => expect(await listAsks(app, { status: "pending" })).toHaveLength(1));
      const ask = (await listAsks(app, { status: "pending" }))[0]!;
      expect(ask.options.map(o => o.label)).toEqual(["只这一次"]);
      await answerAsk(app, ask.id, { by: "owner", choice: 0, approved: true });
      const result = await pending;
      expect(result.execution?.code, JSON.stringify(result)).toBe(0);
      expect(JSON.parse(Buffer.from(result.execution.stdout, "base64").toString()).args).toEqual(args);

      verify.mockResolvedValue({ allowed: false });
      const denied = await gate(args, {}, auth);
      expect(denied.decision).toBe("deny");
      expect(denied.execution).toBeUndefined();
      expect(await listAsks(app, { status: "pending" })).toEqual([]);
    } finally { await revokeToolToken(auth); }
  });

  it("普通访客的内联查询：已核实读取权限才自动用持有人的登录，不弹审批", async () => {
    await dynamic();
    const guestRun = (await createRun(app, { userId: "owner", kind: "ask", title: "访客代做", spaceId: "personal" })).id;
    await run(app.db, "update runs set status='running' where id=?", guestRun);
    const auth = issueToolToken({ actor: "agent", userId: "owner", commandHomeUser: null, runId: guestRun,
      spaceId: "personal", spaces: [], tools: new Set() });
    try {
      app.config.credentials.lending = "auto";
      verify.mockResolvedValue({ allowed: true, verifiedRead: true });
      const result = await gate(args, {}, auth);
      expect(result.execution?.code, JSON.stringify(result)).toBe(0);
      expect(await listAsks(app, { status: "pending" })).toEqual([]);
    } finally { await revokeToolToken(auth); }
  });

  it("不能识别的自身执行错误不借其他账号重跑，也不写权限判断", async () => {
    await dynamic();
    const result = await server.inject({ method: "POST", url: "/api/credentials/outcome", headers: { authorization: "Bearer " + token },
      payload: { command: name, args, code: 1, output: "service unavailable for this job" } });
    expect(result.json()).toMatchObject({ reason: "failed" });
    expect(result.json().retryUnknown).toBeUndefined();
    expect(await knownAccess(app, kind, scope, "reader")).toBeUndefined();
    expect(await knownAccess(app, kind, resource, "reader")).toBeUndefined();
    const auth = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "reader", runId,
      spaceId: "personal-reader", spaces: [], tools: new Set(["report_command_trouble"]) });
    try {
      const note = await callTool((await toolContextForToken(app, auth))!, "report_command_trouble", { command: name, args, kind: "expired", why: "猜测登录过期" });
      expect(note.text).toContain("没有证据");
    } finally { await revokeToolToken(auth); }
    expect(verify).not.toHaveBeenCalled();
  });

  it("收到确切拒绝时只记录这次查询的范围，不污染整条命令的其他资源", async () => {
    await dynamic();
    const result = await server.inject({ method: "POST", url: "/api/credentials/outcome", headers: { authorization: "Bearer " + token },
      payload: { command: name, args, code: 1, output: JSON.stringify({ code: "DENIED" }) } });
    expect(result.json()).toMatchObject({ reason: "denied" });
    expect((await knownAccess(app, kind, scope, "reader"))?.allowed).toBe(0);
    expect(await knownAccess(app, kind, resource, "reader")).toBeUndefined();
  });
});
