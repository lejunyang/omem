import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { CredentialCommand } from "../../../../packages/plugin-sdk/credential.ts";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { commandGate, commandGateDir, gatePaths } from "../../../../src/kernel/agent/commands/command-gate.ts";
import { registerCredential } from "../../../../src/kernel/agent/credentials/credential-registry.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { acpPermission } from "../../../../src/kernel/agent/acp/acp-permission.ts";
import { testApp } from "../../../helpers.ts";
import { run, all } from "../../../../src/core/db.ts";

it("插件判定在用户规则之后，覆盖 ACP、离线垫片、按对象审批及判定失败", async () => {
  const app = await testApp();
  const runId = (await createRun(app, { userId: "owner", kind: "code", title: "判定验证" })).id;
  await run(app.db, "update runs set status='running' where id=?", runId);
  const ctx = { app, runId, userId: "owner", commandTurn: "turn", actor: "agent" as const, spaces: [], tools: null, spaceId: "" };
  const name = "sample";
  const call = (op: string, arg: string) => commandGate(app, ctx, { command: name, args: [op, arg], cwd: app.home });
  const judge = vi.fn<NonNullable<CredentialCommand["judge"]>>(c => ({ action: "approve", key: c.argv[0], approver: "caller", reason: "写入对象" }));
  const drop = await registerCredential("fixture", { id: "account", name: "示例", login: async () => ({ user: "sample" }), provides: { commands: [{ name, judge }] } });
  async function pending() {
    const ask = async () => (await listAsks(app, { status: "pending" }))[0];
    await vi.waitFor(async () => expect(await ask()).toBeDefined(), { timeout: 5000 });
    return (await ask())!;
  }
  try {
    commandGateDir(app);
    const offline = spawnSync(process.execPath, [gatePaths(app.home).script, name], { env: { ...process.env, OMEM_TOKEN: "", OMEM_URL: "" }, cwd: join(app.home) });
    expect(offline.status).toBe(126);
    app.config.security.operationRules = [{ id: "own", revision: 1, enabled: true, action: "allow", match: { kind: "command", executable: name } }];
    expect((await call("update", "first")).decision).toBe("allow");
    expect(judge).not.toHaveBeenCalled();
    app.config.security.operationRules = [];
    const request = call("update", "first");
    const first = await pending();
    expect(first.question).toContain("写入对象");
    await answerAsk(app, first.id, { by: "owner", approved: true, choice: 1 });
    expect((await request).decision).toBe("allow");
    expect((await call("update", "next")).decision).toBe("allow");
    const other = call("delete", "next");
    await answerAsk(app, (await pending()).id, { by: "owner", approved: false });
    expect((await other).decision).toBe("deny");
    judge.mockReturnValue({ action: "deny" });
    const acp = await acpPermission({ toolCall: { kind: "execute", toolCallId: "sample", rawInput: { command: [name, "write"] } },
      options: [{ kind: "reject_once", optionId: "no", name: "拒绝" }] , sessionId: "fixture" }, { app, runId, backend: "test", cwd: app.home, writable: true });
    expect(acp.optionId).toBe("no");
    for (const answer of [null, { action: "allow" }, { action: "log" }] as const) {
      judge.mockReturnValue(answer); expect((await call("read", "fixture")).decision).toBe("allow");
    }
    // The card shows the call (secrets masked) and offers "以后不再审批" when the judge says where to remember it.
    judge.mockReturnValue({ action: "approve", key: "Update", approver: "caller", remember: { setting: "interfaceWhitelist", value: "sample.Update" } });
    const remembered = commandGate(app, ctx, { command: name, args: ["call", "Update", "--token", "abc123"], cwd: app.home });
    const card = await pending();
    expect(card.question).toContain("sample call Update --token '[REDACTED]'");
    expect(card.question).not.toContain("abc123");
    expect(card.question).not.toContain("参数摘要");
    expect(card.options.map(o => o.label)).toEqual(["只这一次", "本轮对同一对象放行", "以后不再审批"]);
    await answerAsk(app, card.id, { by: "owner", approved: true, choice: 2 });
    expect((await remembered).decision).toBe("allow");
    // The fixture is not a loaded plugin: the entry cannot be saved, and the run says so.
    await vi.waitFor(async () => expect(JSON.stringify(await all(app.db, "select data from run_events where run_id=?", runId))).toContain("没记住"));
    judge.mockRejectedValue(new Error("test"));
    const failed = call("other", "one");
    const fallback = await pending();
    expect(fallback.question).toContain("插件判定失败");
    await answerAsk(app, fallback.id, { approved: false, by: "owner" });
    expect((await failed).decision).toBe("deny");
  } finally { drop(); app.db.close(); }
}, 20000);

it("回答不是 omem 用户的同事时，插件命令等本人批准（开了本人登录兜底的只读调用直接跑），插件拒绝的照样拒绝", async () => {
  const app = await testApp();
  const runId = (await createRun(app, { userId: "owner", kind: "ask", title: "同事提问" })).id;
  await run(app.db, "update runs set status='running', trigger=? where id=?", JSON.stringify({ via: "chat", by: { key: "lark:ou_x", name: "小王" } }), runId);
  const ctx = { app, runId, userId: "owner", commandHomeUser: null, commandTurn: "turn", actor: "agent" as const, role: "assistant", spaces: [], tools: null, spaceId: "" };
  const name = "sample";
  const judge = vi.fn<NonNullable<CredentialCommand["judge"]>>(() => ({ action: "log" }));
  const drop = await registerCredential("fixture", { id: "account", name: "示例", login: async () => ({ user: "sample" }), provides: { commands: [{ name, judge }] } });
  const pending = async () => {
    await vi.waitFor(async () => expect((await listAsks(app, { status: "pending" }))[0]).toBeDefined(), { timeout: 5000 });
    return (await listAsks(app, { status: "pending" }))[0]!;
  };
  try {
    // The owner's own turn: a read the plugin lets through runs without a card.
    expect((await commandGate(app, { ...ctx, commandHomeUser: "owner" }, { command: name, args: ["get", "a"], cwd: app.home })).decision).toBe("allow");
    const read = commandGate(app, ctx, { command: name, args: ["get", "a"], cwd: app.home });
    const card = await pending();
    expect(card.userId).toBe("owner");
    expect(card.question).toContain("小王");
    // No lasting choice on this card: the rest of this run at most.
    expect(card.options.map(o => o.label)).toEqual(["只这一次", "这次运行里的同类操作"]);
    await expect(answerAsk(app, card.id, { by: "owner", approved: true, choice: 2 })).rejects.toThrow();
    await answerAsk(app, card.id, { by: "owner", approved: true });
    expect((await read).decision).toBe("allow");
    // Approved once: the same call asks again.
    const again = commandGate(app, ctx, { command: name, args: ["get", "a"], cwd: app.home });
    await answerAsk(app, (await pending()).id, { by: "owner", approved: false });
    expect((await again).decision).toBe("deny");
    // A write the plugin holds for its caller goes to the owner, never to the colleague.
    judge.mockReturnValue({ action: "approve", approver: "caller", reason: "写入" });
    const write = commandGate(app, ctx, { command: name, args: ["update", "a"], cwd: app.home });
    const held = await pending();
    expect(held.userId).toBe("owner");
    await answerAsk(app, held.id, { by: "owner", approved: false });
    expect((await write).decision).toBe("deny");
    judge.mockReturnValue({ action: "deny" });
    expect((await commandGate(app, ctx, { command: name, args: ["drop", "a"], cwd: app.home })).decision).toBe("deny");
    expect(await listAsks(app, { status: "pending" })).toHaveLength(0);
    // "这次运行里的同类操作": later calls of this run pass without a card; a write the plugin holds still asks.
    judge.mockReturnValue({ action: "log" });
    const first = commandGate(app, ctx, { command: name, args: ["get", "b"], cwd: app.home });
    await answerAsk(app, (await pending()).id, { by: "owner", approved: true, choice: 1 });
    expect((await first).decision).toBe("allow");
    expect((await commandGate(app, ctx, { command: name, args: ["get", "c"], cwd: app.home })).decision).toBe("allow");
    judge.mockReturnValue({ action: "approve", approver: "caller", reason: "写入" });
    const held2 = commandGate(app, ctx, { command: name, args: ["update", "c"], cwd: app.home });
    await answerAsk(app, (await pending()).id, { by: "owner", approved: false });
    expect((await held2).decision).toBe("deny");
  } finally { drop(); app.db.close(); }
}, 20000);

it("开了本人登录兜底时，替同事跑的只读调用不发卡片、留审计；不是只读的和插件要批准的照旧问本人", async () => {
  const app = await testApp();
  app.config.credentials = { ...app.config.credentials, lending: "auto", ownerFallback: true };
  const runId = (await createRun(app, { userId: "owner", kind: "ask", title: "同事提问" })).id;
  await run(app.db, "update runs set status='running', trigger=? where id=?", JSON.stringify({ via: "chat", by: { key: "lark:ou_x", name: "小王" } }), runId);
  const ctx = { app, runId, userId: "owner", commandHomeUser: null, commandTurn: "turn", actor: "agent" as const, role: "assistant", spaces: [], tools: null, spaceId: "" };
  const name = "sample";
  const judge = vi.fn<NonNullable<CredentialCommand["judge"]>>(() => null);
  const readOnlyCall = vi.fn<NonNullable<CredentialCommand["readOnlyCall"]>>(call => call.argv[0] === "lookup");
  const drop = await registerCredential("fixture", { id: "account", name: "示例", login: async () => ({ user: "sample" }),
    provides: { commands: [{ name, judge, readOnlyCall, readOnly: [{ subcommand: ["get"] }] }] } });
  const pending = async () => {
    await vi.waitFor(async () => expect((await listAsks(app, { status: "pending" }))[0]).toBeDefined(), { timeout: 5000 });
    return (await listAsks(app, { status: "pending" }))[0]!;
  };
  const audits = async () => await all<{ detail: string }>(app.db, "select detail from audit_events where action='credentials.command'");
  try {
    // A declared read and a read the plugin recognizes at call time, whatever options follow.
    expect((await commandGate(app, ctx, { command: name, args: ["get", "a", "--with-desc"], cwd: app.home })).decision).toBe("allow");
    expect((await commandGate(app, ctx, { command: name, args: ["lookup", "--keyword", "a"], cwd: app.home })).decision).toBe("allow");
    expect(await listAsks(app, { status: "pending" })).toHaveLength(0);
    expect(await audits()).toHaveLength(2);
    expect(JSON.parse((await audits())[0]!.detail)).toMatchObject({ runId, holder: "owner", asker: "小王" });
    expect(JSON.stringify(await all(app.db, "select data from run_events where run_id=?", runId))).toContain("替群里的同事 小王 运行只读命令");
    // Not a read: the owner is asked as before.
    const other = commandGate(app, ctx, { command: name, args: ["change", "a"], cwd: app.home });
    await answerAsk(app, (await pending()).id, { by: "owner", approved: false });
    expect((await other).decision).toBe("deny");
    // The plugin holds a call for approval, read-only or not: asked.
    judge.mockReturnValue({ action: "approve", approver: "caller", reason: "写入" });
    const held = commandGate(app, ctx, { command: name, args: ["get", "a"], cwd: app.home });
    await answerAsk(app, (await pending()).id, { by: "owner", approved: false });
    expect((await held).decision).toBe("deny");
    // The fallback switched off: reads ask again.
    judge.mockReturnValue(null);
    app.config.credentials = { ...app.config.credentials, ownerFallback: false };
    const asked = commandGate(app, ctx, { command: name, args: ["get", "a"], cwd: app.home });
    await answerAsk(app, (await pending()).id, { by: "owner", approved: true });
    expect((await asked).decision).toBe("allow");
    expect(await audits()).toHaveLength(2);
  } finally { drop(); app.db.close(); }
}, 20000);

it("并发判定各自等设置就绪，插件仍限三秒，超时和无效结果仍需人工核对", async () => {
  const { credentialMethod } = await import("../../../../src/kernel/agent/credentials/credential-registry.ts");
  const { judgeCredential, describeCredential, readOnlyCredentialCall } = await import("../../../../src/kernel/agent/credentials/credential-hooks.ts");
  const app = await testApp();
  const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  let wait = 3600;
  const drop = await registerCredential("demo", { id: "slow", name: "示例", login: async () => ({ user: "sample" }),
    provides: { commands: [{ name: "reports" }] } }, async () => { await delay(wait); return { enabled: true }; }, undefined, () => ({}));
  const method = credentialMethod("demo:slow")!;
  const call = { command: "reports", argv: ["query"], member: "owner", cwd: app.home, runId: null };
  const judge = vi.fn<NonNullable<CredentialCommand["judge"]>>(async (_, ctx) => {
    await delay(2000);
    return ctx.settings.enabled ? null : { action: "deny" };
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const calls = Array.from({ length: 6 }, () => judgeCredential(app, method, judge, call));
    const describe = describeCredential(app, method, () => ({ op: "reports.query", effect: "read" }), call);
    const read = readOnlyCredentialCall(app, method, () => true, call);
    await vi.advanceTimersByTimeAsync(5601);
    expect(await Promise.all(calls)).toEqual(Array(6).fill(null));
    expect(judge).toHaveBeenCalledTimes(6);
    expect(await describe).toMatchObject({ effect: "read" });
    expect(await read).toBe(true);
    wait = 0;
    const slow = judgeCredential(app, method, async () => { await delay(3100); return null; }, call);
    await vi.advanceTimersByTimeAsync(3001);
    expect(await slow).toMatchObject({ action: "approve", reason: expect.stringContaining("回调超时") });
    const invalid = judgeCredential(app, method, () => ({ action: "bad" } as never), call);
    await vi.advanceTimersByTimeAsync(1);
    expect(await invalid).toMatchObject({ action: "approve", reason: expect.stringContaining("返回值无效") });
    wait = 21_000;
    const stalled = judgeCredential(app, method, judge, call);
    await vi.advanceTimersByTimeAsync(22_000);
    expect(await stalled).toMatchObject({ action: "approve", reason: expect.stringContaining("读取设置超时") });
    expect(judge).toHaveBeenCalledTimes(6);
  } finally { vi.useRealTimers(); drop(); app.db.close(); }
});
