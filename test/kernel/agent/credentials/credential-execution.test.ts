import { seqEach } from "../../../../src/core/seq.ts";
import { name, kind, args, resource, url, app, token, runId, ownerHome, drop, linuxSandbox, check, verify, readOnlyCall, waitingLogin, hold, registerFixture, gate, wrapper, pendingConfirmation, setLogin } from "./execution-fixture.ts";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { accountHome } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { knownAccess, recordAccess } from "../../../../src/kernel/agent/credentials/credential-access.ts";
import { checkCredential, credentialHold, setCredentialSharing } from "../../../../src/kernel/agent/credentials/credentials.ts";
import { createRun, runUser } from "../../../../src/kernel/agent/run/runs.ts";
import { setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { issueToolToken, revokeToolToken } from "../../../../src/agents/tools.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createUser } from "../../../../src/core/users.ts";

it("旧调用只带运行编号时，登录等待仍归借用 AI 的成员", async () => {
  const { credentialExecution } = await import("../../../../src/kernel/agent/credentials/credential-execution.ts");
  const { credentialCommand, borrowedAiLogin, guestCredential, reportable } = await import("../../../../src/kernel/agent/credentials/credential-outcome.ts");
  const { credentialReady, credentialWaits } = await import("../../../../src/kernel/agent/credentials/credential-wait.ts");
  const { createThread } = await import("../../../../src/kernel/agent/session/threads.ts");
  const { addMember, removeMember } = await import("../../../../src/core/users.ts");
  const { createSpace } = await import("../../../../src/core/spaces.ts");
  // The fixture only waits for a login link. No sandbox process is launched.
  setSandboxSupportForTests({ ok: true, bwrap: process.execPath });
  app.config.credentials.lending = "off";
  app.config.credentials.ownerFallback = false;
  await createSpace(app, { id: "proj", name: "项目 A" });
  await addMember(app, "proj", "reader");
  const thread = await createThread(app, { userId: "reader", channel: "web", spaceId: "personal-reader" });
  const job = await createRun(app, { userId: "reader", kind: "ask", spaceId: thread.spaceId, title: "读取", input: { conversationId: thread.id } });
  const ctx = { userId: "reader", app, runId: job.id, actor: "agent" as const, commandHomeUser: "owner", spaceId: thread.spaceId, spaces: [], tools: new Set<string>() };
  expect(borrowedAiLogin(ctx)).toBe(true);
  expect(reportable(ctx)).toBe(false);
  expect(await guestCredential({ ...ctx, commandHomeUser: null }, name, args)).toBeUndefined();
  const result = await credentialExecution(ctx, credentialCommand(name, args)!, args, () => true, new AbortController().signal);
  expect(result).toMatchObject({ decision: "deny" });
  expect(await credentialWaits(app, "reader", kind)).toMatchObject([{ requester: "reader", runId: job.id, conversationId: thread.id }]);
  expect(await credentialWaits(app, "owner", kind)).toEqual([]);
  await removeMember(app, "proj", "reader");
  expect(await credentialReady(app, "reader", kind, "示例账号")).toBe(0);
});

it("缺登录且服务确认发起人有权时由出借人执行，垫片保留两个输出流，空工作目录用后删除", async () => {
  const result = await wrapper();
  expect(result.code).toBe(0);
  const out = JSON.parse(result.stdout);
  expect(out).toMatchObject({ args, files: [], token: false });
  expect(existsSync(out.cwd)).toBe(false);
  expect(result.stderr.includes(Buffer.from([0xff, 0x0a]))).toBe(true);
  // Someone else's login runs in a throwaway directory, and the agent is told how to keep what it prints.
  expect(result.stderr.toString()).toContain("一次性的隔离目录");
  expect(verify).toHaveBeenCalledWith(expect.objectContaining({ userId: "owner" }), { resource, user: "reader", command: { name, args } });
  expect((await knownAccess(app, kind, resource, "owner"))?.allowed).toBe(1);
  expect(await all(app.db, "select action from audit_events where action in ('credentials.command','credentials.precheck')")).toHaveLength(2);
  expect(await all(app.db, "select seq from run_events where run_id=? and data like '%发起人缺少有效登录%'", runId)).toHaveLength(1);
});

it("本人登录检查超时后仍按发起人的实时读取权选人，明确缺失后停止出借", async () => {
  check.mockImplementationOnce(() => new Promise(() => {}));
  vi.useFakeTimers();
  try {
    const pending = checkCredential(app, "owner", kind);
    // The login record can arrive over the network. The timeout starts after that read.
    await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(120_001);
    await pending;
  } finally { vi.useRealTimers(); }
  expect(await credentialHold(app, "owner", kind)).toMatchObject({ state: "none", error: "检查失败，请稍后重试" });
  verify.mockResolvedValueOnce({ allowed: null });
  expect((await gate()).execution).toBeUndefined();
  expect((await gate()).execution?.code).toBe(0);
  check.mockResolvedValueOnce({ state: "missing" });
  await checkCredential(app, "owner", kind);
  expect((await gate()).execution).toBeUndefined();
  expect(verify).toHaveBeenCalledTimes(2);
});

it("没权限时没有可用出借：保留本地拒绝结果，再次调用直接给申请链接", async () => {
  await hold("reader", "self");
  verify.mockResolvedValue({ allowed: true }); // An advisory result is not enough to lend.
  const first = await wrapper();
  expect(first.code).toBe(7);
  expect(first.stdout).toBe("");
  expect(first.stderr.toString()).toContain(JSON.stringify({ code: "DENIED", url }));
  expect(first.stderr.toString()).toContain("可前往 " + url);
  expect((await knownAccess(app, kind, resource, "reader"))?.allowed).toBe(0);
  const next = await wrapper();
  expect(next.code).toBe(126);
  expect(next.stderr.toString()).toContain("可前往 " + url);
  expect(verify.mock.calls.map(([ctx, req]) => [ctx.userId, req.user])).toEqual([["owner", "owner"], ["owner", "owner"]]);
});

it("成员有登录被拒后同一次调用借开放的持有，原 stdout 由借来的结果替换", async () => {
  await hold("reader", "self");
  verify.mockResolvedValue({ allowed: true, verifiedRead: true });
  const result = await wrapper(token, "stdout");
  expect(result.code, result.stderr.toString()).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ args });
  expect(result.stderr.toString()).toContain("发起人没有这个资源的权限");
  expect(await listAsks(app, { status: "pending" })).toHaveLength(0);
  expect(verify).toHaveBeenCalledWith(expect.objectContaining({ userId: "owner" }), { command: { name, args }, resource, user: "owner" });
  expect((await knownAccess(app, kind, resource, "reader"))?.allowed).toBe(0);
  expect(await all(app.db, "select 1 from audit_events where action='credentials.command' and detail like '%发起人没有这个资源的权限%'")).toHaveLength(1);
});

it.skipIf(!linuxSandbox)("本人首次被拒可直接借已经开放、预检通过的成员登录，保留命令结果记录", async () => {
  await hold("reader", "all");
  verify.mockResolvedValue({ allowed: true, verifiedRead: true });
  const owner = issueToolToken({ actor: "agent", userId: "owner", commandHomeUser: "owner", runId, spaceId: "personal", spaces: [], tools: new Set() });
  try {
    const lent = await wrapper(owner, "stdout");
    expect(lent.code, lent.stderr.toString()).toBe(0);
    expect(JSON.parse(lent.stdout)).toMatchObject({ args });
    expect(verify).toHaveBeenCalledWith(expect.objectContaining({ userId: "reader" }), { command: { name, args }, resource, user: "reader" });
    expect((await knownAccess(app, kind, resource, "owner"))?.allowed).toBe(0);
    const events = await all<{ data: string }>(app.db, "select data from run_events where run_id=? and data like '%credential-loan-result%'", runId);
    expect(events.map(e => JSON.parse(e.data).loan)).toMatchObject([{ result: "ok", code: 0, route: "resource", holder: "reader" }]);
    expect(events[0]!.data).not.toContain("--project");
    expect(await listAsks(app, { status: "pending" })).toEqual([]);
  } finally { await revokeToolToken(owner); }
});

it("未授权令牌、操作规则拒绝、缺资源、非只读、私有出借和 off 都不使用其他登录", async () => {
  expect((await gate(args, {}, "invalid")).status).toBe(401);
  app.config.security.operationRules = [{ id: "deny", revision: 1, enabled: true, action: "deny", match: { kind: "command", executable: name } }];
  expect((await gate()).decision).toBe("deny");
  app.config.security.operationRules = [];
  for (const argv of [["edit", "--project", "sample"], ["show"]]) expect((await gate(argv)).execution).toBeUndefined();
  app.config.credentials.lending = "off";
  expect((await gate()).execution).toBeUndefined();
  app.config.credentials.lending = "auto";
  await run(app.db, "update credential_holds set sharing=?", JSON.stringify({ scope: "self" }));
  expect((await gate()).execution).toBeUndefined();
  expect(verify).not.toHaveBeenCalled();
});

it("缓存、持有人权限及提示性预检不授予执行权；异常、未知、拒绝和多余参数均留在本地", async () => {
  for (const user of ["owner", "reader"]) await recordAccess(app, kind, resource, user, true, runId);
  for (const answer of [{ allowed: true }, { allowed: null }, { allowed: false, applyUrl: url }]) {
    verify.mockResolvedValueOnce(answer);
    expect((await gate(args, { user: "owner" })).execution).toBeUndefined();
    expect(verify.mock.lastCall?.[1].user).toBe("reader");
  }
  await run(app.db, "delete from credential_access where user_id='reader'");
  verify.mockRejectedValueOnce(new Error("fixture"));
  expect((await gate()).execution).toBeUndefined();
  expect((await gate([...args, "--project", "another"])).execution).toBeUndefined();
  expect(await all(app.db, "select 1 from audit_events where action='credentials.command'")).toHaveLength(0);
});

it("资源服务回复期间撤回出借时不启动命令", async () => {
  verify.mockImplementationOnce(async () => {
    await run(app.db, "update credential_holds set sharing=?", JSON.stringify({ scope: "self" }));
    return { allowed: true, verifiedRead: true };
  });
  expect((await gate()).execution).toBeUndefined();
  expect(await all(app.db, "select 1 from audit_events where action='credentials.command'")).toHaveLength(0);
});

// /bin/echo substitutes for bubblewrap to inspect the POSIX mount arguments.
it.skipIf(process.platform === "win32")("成员出借只挂载该命令的登录目录，沙箱不可用时不代跑", async () => {
  await createUser(app, { id: "lender", name: "出借人" }); await hold("lender", "all");
  await setCredentialSharing(app, "owner", kind, { scope: "self" });
  const state = join(accountHome(app, "lender"), ".sample"); mkdirSync(state);
  setSandboxSupportForTests({ ok: false });
  expect((await gate()).execution).toBeUndefined();
  expect(verify).not.toHaveBeenCalled();
  setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
  const response = await gate();
  const plan = Buffer.from(response.execution.stdout, "base64").toString();
  expect(plan).toContain("--bind " + state + " " + state);
  expect(plan).not.toContain(accountHome(app, "reader"));
  expect(verify.mock.lastCall?.[0].home).toBe(accountHome(app, "lender"));
});


// Real namespaces require Linux with working bubblewrap.
it.skipIf(!linuxSandbox)("在成员沙箱中用出借人的登录运行假命令，只读结果返回发起人", async () => {
  await createUser(app, { id: "lender", name: "出借人" }); await hold("lender", "all");
  await setCredentialSharing(app, "owner", kind, { scope: "self" });
  const home = accountHome(app, "lender");
  mkdirSync(join(home, ".sample"));
  writeFileSync(join(home, ".sample", "fixture-account"), "sample-lender");
  mkdirSync(join(home, "unshared-fixture"));
  writeFileSync(join(home, "unshared-fixture", "private"), "fixture");
  const result = await wrapper();
  expect(result.code, result.stderr.toString()).toBe(0);
  const out = JSON.parse(result.stdout);
  expect(out).toMatchObject({ args, files: [], token: false, login: "sample-lender", privateVisible: false });
  expect(existsSync(out.cwd)).toBe(false);
});


it.skipIf(!linuxSandbox)("本人启用沙箱时从本人 HOME 读取，隐藏目录仍不可见", async () => {
  const home = ownerHome;
  mkdirSync(join(home, ".sample"));
  writeFileSync(join(home, ".sample", "fixture-account"), "sample-owner");
  const hidden = join(home, "unshared-fixture");
  mkdirSync(hidden);
  app.config.agents.ownSandbox = { mode: "require", hidden: [hidden], writable: [] };
  // Hidden directories are replaced by empty mounts. Probe a file inside the hidden directory.
  writeFileSync(join(hidden, "private"), "fixture");
  const result = await wrapper();
  expect(result.code, result.stderr.toString()).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ login: "sample-owner", privateVisible: false, token: false });
});

it.skipIf(!linuxSandbox)("用本人登录代跑的命令在 HOME 里写没声明的缓存：写得进，不留在真实的 HOME 里", async () => {
  mkdirSync(join(ownerHome, ".sample"));
  writeFileSync(join(ownerHome, ".sample", "fixture-account"), "sample-owner");
  writeFileSync(join(ownerHome, ".sample", "fixture-cache"), "");
  app.config.agents.ownSandbox = { mode: "require", hidden: [], writable: [] };
  const result = await wrapper();
  expect(result.code, result.stderr.toString()).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ login: "sample-owner" });
  expect(existsSync(join(ownerHome, ".sample-cache"))).toBe(false);
});

it.skipIf(!linuxSandbox)("先用已知有权的持有人，随后用本人；两位都被拒绝时保留退出码并结束", async () => {
  for (const id of ["first", "third"]) {
    await createUser(app, { id, name: id }); await hold(id, "all");
  }
  await recordAccess(app, kind, resource, "first", true, runId);
  for (const home of [accountHome(app, "first"), ownerHome]) {
    mkdirSync(join(home, ".sample"));
    writeFileSync(join(home, ".sample", "fixture-denied"), "");
  }
  const result = await wrapper();
  expect(result.code).toBe(7);
  expect(result.stderr.toString()).toContain("DENIED");
  expect(verify.mock.calls.map(([ctx, req]) => [ctx.userId, req.user])).toEqual([["first", "reader"], ["owner", "reader"]]);
  for (const id of ["first", "owner"]) expect((await knownAccess(app, kind, resource, id))?.allowed).toBe(0);
  expect((await knownAccess(app, kind, resource, "reader"))?.allowed).toBe(1);
});

it.each([1, 2])("没权限时先用发起人的登录预检未开放的持有人，有权才发卡，任务里不重复发卡（选择 %s）", async choice => {
  await hold("reader", "self");
  await setCredentialSharing(app, "owner", kind, { scope: "self" });
  verify.mockResolvedValue({ allowed: true, verifiedRead: true });
  const result = wrapper();
  const ask = await pendingConfirmation();
  expect(ask.question).toContain(resource);
  expect(ask.question).toContain([name, ...args].join(" "));
  // Checked with the requester's own login, about the holder, before the card went out.
  expect(verify.mock.calls.map(([ctx, req]) => [ctx.userId, req.user, !!req.command])).toEqual([["reader", "owner", false]]);
  await answerAsk(app, ask.id, { by: "owner", choice });
  if (choice === 1) {
    expect((await result).code).toBe(0);
    expect((await gate()).execution?.code).toBe(0);
    expect(verify).toHaveBeenCalledTimes(3);
  } else {
    const denied = await result;
    expect(denied.code).toBe(7);
    expect(denied.stderr.toString()).toContain("持有人没同意");
    expect(denied.stderr.toString()).toContain(url);
    expect(await gate()).toMatchObject({ decision: "deny", message: expect.stringContaining(url) });
    expect(verify).toHaveBeenCalledTimes(1);
  }
  expect(await listAsks(app, { userId: "owner" })).toHaveLength(1);
  expect(await all(app.db, "select 1 from audit_events where action='credentials.confirm'")).toHaveLength(1);
});

it.each([false, null])("没权限时预检查不到持有人有权限（%s）就不发卡，说明里写没问他们", async allowed => {
  await hold("reader", "self");
  await setCredentialSharing(app, "owner", kind, { scope: "self" });
  verify.mockResolvedValue({ allowed });
  const result = await wrapper();
  expect(result.code).toBe(7);
  expect(result.stderr.toString()).toContain("没有发卡问他们");
  expect(await listAsks(app, { userId: "owner" })).toHaveLength(0);
  expect(verify.mock.calls.map(([ctx, req]) => [ctx.userId, req.user])).toEqual([["reader", "owner"]]);
  expect((await knownAccess(app, kind, resource, "owner"))?.allowed).toBe(allowed === false ? 0 : undefined);
});

it("同一轮里几条命令同时缺同一资源的权限只发一张卡，没借到时其余的直接结束", async () => {
  await hold("reader", "self");
  await recordAccess(app, kind, resource, "reader", false, runId, url);
  await setCredentialSharing(app, "owner", kind, { scope: "self" });
  await createUser(app, { id: "lender", name: "小林" }); await hold("lender", "self");
  // Only the owner can read it: 小林 is prechecked and left alone.
  verify.mockImplementation(async (_ctx, req) => ({ allowed: req.user === "owner", verifiedRead: req.user === "owner" || undefined }));
  const first = gate(), second = gate([...args, "--verbose"]);
  const ask = await pendingConfirmation();
  await answerAsk(app, ask.id, { by: "owner", choice: 2 });
  const answers = await Promise.all([first, second]);
  expect(answers.map(a => a.decision)).toEqual(["deny", "deny"]);
  expect(answers.map(a => a.message).join("\n")).toContain("这一轮刚为同一资源");
  // The holder asked first said no; the one that waited asked nobody else.
  expect((await listAsks(app, {})).filter(a => a.handler === "credential-confirm")).toHaveLength(1);
});

it.skipIf(!linuxSandbox)("成员和兜底的本人都被拒后，继续用第二位有权限的持有人", async () => {
  app.config.credentials.ownerFallback = true;
  await hold("reader", "self");
  const home = accountHome(app, "reader");
  mkdirSync(join(home, ".sample"));
  writeFileSync(join(home, ".sample", "fixture-denied-url"), "");
  mkdirSync(join(ownerHome, ".sample"));
  writeFileSync(join(ownerHome, ".sample", "fixture-denied"), "");
  await createUser(app, { id: "lender", name: "小林" }); await hold("lender", "all");
  await recordAccess(app, kind, resource, "lender", true, runId);
  verify.mockResolvedValue({ allowed: true, verifiedRead: true });
  const result = await gate();
  expect(result.execution?.code).toBe(0);
  expect(result.notice).toContain("小林");
  expect(verify.mock.calls.map(([ctx, req]) => [ctx.userId, req.user])).toEqual([["owner", "owner"], ["lender", "lender"]]);
  expect((await knownAccess(app, kind, resource, "owner"))?.allowed).toBe(0);
});

it.skipIf(!linuxSandbox)("发起人缺登录，借用等待同意时登录链接已单独发出，登录后下一条用自己的", async () => {
  let finish!: () => void;
  setLogin(async (_ctx, show) => {
    show({ url: "https://example.test/login" });
    await new Promise<void>(resolve => { finish = resolve; });
    return { user: "demo" };
  });
  app.config.credentials.lending = "confirm";
  const result = gate();
  const ask = await pendingConfirmation();
  await vi.waitFor(async () => expect(await all(app.db, "select link from notifications where user_id='reader' and link=?", "https://example.test/login")).toHaveLength(1));
  expect(verify).not.toHaveBeenCalled();
  await answerAsk(app, ask.id, { by: "owner", choice: 0 });
  expect((await result).execution?.code).toBe(0);
  finish();
  await vi.waitFor(async () => expect((await credentialHold(app, "reader", kind)).state).toBe("logged-in"));
  expect((await gate()).execution).toBeUndefined();
  expect(verify).toHaveBeenCalledTimes(1);
});

it.each(["同意后登录", "登录后同意", "只登录就拒绝", "同意后未登录到期"])("持有人登录过期，卡片同时带官方登录链接和借用确认：%s", async order => {
  await hold("reader", "self");
  await recordAccess(app, kind, resource, "reader", false, runId, url);
  await recordAccess(app, kind, resource, "owner", true, runId);
  drop();
  let finish!: () => void;
  const officialLink = "https://example.test/lender-login";
  await registerFixture(async (ctx, show) => {
    show({ url: officialLink, code: "A123" });
    await new Promise<void>((resolve, reject) => {
      finish = resolve;
      ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true });
    });
    return { user: "demo-lender" };
  });
  await run(app.db, "update credential_holds set state='expired' where user_id='owner' and kind=?", kind);
  verify.mockResolvedValue({ allowed: true, verifiedRead: true });
  if (order === "同意后未登录到期") vi.useFakeTimers();
  try {
    const result = gate();
    const ask = await pendingConfirmation();
    expect(ask.ui?.links).toEqual([{ text: "登录授权", url: officialLink }]);
    expect(ask.question).toContain("验证码 A123");
    const loginFirst = order === "登录后同意" || order === "只登录就拒绝";
    if (loginFirst) {
      finish();
      await vi.waitFor(async () => expect((await credentialHold(app, "owner", kind)).state).toBe("logged-in"));
    } else await answerAsk(app, ask.id, { by: "owner", choice: 0 });
    expect(verify).not.toHaveBeenCalled();
    expect(await all(app.db, "select 1 from audit_events where action='credentials.command'")).toHaveLength(0);
    if (loginFirst) await answerAsk(app, ask.id, { by: "owner", choice: order === "登录后同意" ? 0 : 2 });
    else if (order === "同意后未登录到期") await vi.advanceTimersByTimeAsync(600_000);
    else finish();
    const response = await result;
    if (order === "只登录就拒绝" || order === "同意后未登录到期") {
      expect(response).toMatchObject({ decision: "deny", message: expect.stringContaining(url) });
      expect(verify).not.toHaveBeenCalled();
    } else {
      expect(response.execution?.code, JSON.stringify(response)).toBe(0);
      expect(verify).toHaveBeenCalledTimes(1);
    }
  } finally { vi.useRealTimers(); }
});

it("没有近期有权记录的未登录持有人不会收到确认卡或登录链接", async () => {
  await hold("reader", "self");
  await recordAccess(app, kind, resource, "reader", false, runId, url);
  drop();
  const ownerLogin = vi.fn(waitingLogin);
  await registerFixture(ownerLogin);
  await run(app.db, "update credential_holds set state='expired' where user_id='owner' and kind=?", kind);
  expect(await gate()).toMatchObject({ decision: "deny", message: expect.stringContaining(url) });
  expect(ownerLogin).not.toHaveBeenCalled();
  expect(await listAsks(app, { userId: "owner" })).toHaveLength(0);
});

it("缺登录时保留插件动态判定只读的借用", async () => {
  readOnlyCall.mockReturnValue(true);
  verify.mockResolvedValue({ allowed: true, verifiedRead: true });
  const call = ["inspect", "--project", "sample"];
  expect((await gate(call)).execution?.code).toBe(0);
  expect(verify.mock.lastCall?.[1]).toMatchObject({ user: "reader", resource, command: { name, args: call } });
});

it("本人状态未知也要确认和预检，任务同意在同一根运行复用，其他根运行重新问", async () => {
  app.config.credentials.lending = "confirm";
  const first = gate();
  const ask = await pendingConfirmation();
  expect(ask.question).toContain([name, ...args].join(" "));
  await expect(answerAsk(app, ask.id, { by: "reader", choice: 1 })).rejects.toThrow("只有持有人");
  await answerAsk(app, ask.id, { by: "owner", choice: 1 });
  expect((await first).execution.code).toBe(0);
  for (const parentId of [runId, null]) {
    const child = (await createRun(app, { userId: await runUser(app, parentId), kind: "ask", spaceId: "personal-reader", title: "继续读取", input: {}, parentId })).id;
    const auth = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "reader", runId: child, spaceId: "personal-reader", spaces: [], tools: new Set() });
    try {
      const next = gate(args, {}, auth);
      if (parentId) {
        expect((await next).execution.code).toBe(0);
        await run(app.db, "update runs set status='done' where id=?", child);
      }
      else {
        await answerAsk(app, (await pendingConfirmation()).id, { by: "owner", choice: 2 });
        expect(await next).toMatchObject({ decision: "deny", message: "持有人没同意" });
      }
    } finally { await revokeToolToken(auth); }
  }
  expect(verify).toHaveBeenCalledTimes(2);
  expect(await all(app.db, "select root from credential_run_grants")).toEqual([{ root: runId }]);
  await run(app.db, "update runs set status='done' where id=?", runId);
  expect(await all(app.db, "select root from credential_run_grants")).toEqual([]);
});

it.each(["agent", "code"] as const)("聊天结束后，%s 交办的任务同意持续到最后一个运行结束", async (kind) => {
  app.config.credentials.lending = "confirm";
  const tokens: string[] = [];
  async function start(kind: "agent" | "code", parentId: string, input = {}) {
    const { id } = await createRun(app, { kind, spaceId: "personal-reader", userId: "reader", title: "后台读取", parentId, input });
    await run(app.db, "update runs set status='running' where id=?", id);
    const auth = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "reader", runId: id, spaceId: "personal-reader", spaces: [], tools: new Set() });
    tokens.push(auth);
    return { id, read: () => gate(args, {}, auth) };
  }
  const finish = (id: string) => run(app.db, "update runs set status='done' where id=?", id);
  try {
    const task = await start(kind, runId);
    await finish(runId);
    const first = task.read();
    await answerAsk(app, (await pendingConfirmation()).id, { by: "owner", choice: 1 });
    expect((await first).execution.code).toBe(0);
    expect(await all(app.db, "select root from credential_run_grants")).toEqual([{ root: task.id }]);
    expect((await task.read()).execution.code).toBe(0);

    const next = kind === "code" ? await start("code", runId, { continueFrom: task.id }) : await start("agent", task.id);
    await finish(task.id);
    expect((await next.read()).execution.code).toBe(0);
    expect(await listAsks(app, { userId: "owner" })).toHaveLength(1);

    const other = await start(kind, runId);
    const anotherRead = other.read();
    await answerAsk(app, (await pendingConfirmation()).id, { by: "owner", choice: 2 });
    expect(await anotherRead).toMatchObject({ decision: "deny" });
    await finish(next.id);
    expect(await all(app.db, "select root from credential_run_grants")).toEqual([]);
    // No grant survived the task. A refusal from another task also pauses new requests for a day.
    expect(await (await start(kind, runId)).read()).toMatchObject({ decision: "deny" });
    await run(app.db, "update asks set answered_at=? where choice=2", new Date(Date.now() - 25 * 3600_000).toISOString());
    const fresh = (await start(kind, runId)).read();
    await answerAsk(app, (await pendingConfirmation()).id, { by: "owner", choice: 0 });
    expect((await fresh).execution.code).toBe(0);
    expect(verify).toHaveBeenCalledTimes(4);
  } finally { await seqEach(tokens, revokeToolToken); }
});

it("auto 对有权限记录的私有持有人等十分钟，超时返回最近的申请链接", async () => {
  await setCredentialSharing(app, "owner", kind, { scope: "self" });
  await recordAccess(app, kind, resource, "owner", false, runId, url);
  await recordAccess(app, kind, resource, "owner", true, runId);
  vi.useFakeTimers();
  try {
    const next = gate();
    const ask = await pendingConfirmation();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(await next).toMatchObject({ decision: "deny", message: expect.stringContaining(url) });
    await expect(answerAsk(app, ask.id, { by: "owner", choice: 0 })).rejects.toThrow("失效");
  } finally { vi.useRealTimers(); }
});

it("这一次同意只放行一次，下一次拒绝时垫片以 126 退出并显示申请链接", async () => {
  app.config.credentials.lending = "confirm";
  await recordAccess(app, kind, resource, "owner", false, runId, url);
  await recordAccess(app, kind, resource, "owner", true, runId);
  for (const choice of [0, 2]) {
    const result = wrapper();
    await answerAsk(app, (await pendingConfirmation()).id, { by: "owner", choice });
    const { code, stdout, stderr } = await result;
    if (choice === 0) expect(code).toBe(0);
    else {
      expect(code).toBe(126);
      expect(stdout).toBe("");
      expect(stderr.toString()).toContain("持有人没同意，可前往 " + url);
    }
  }
});

it("前台转来补充后复查旧拒绝，出借仍核对完整命令", async () => {
  const { setRunOutput } = await import("../../../../src/kernel/agent/run/runs.ts");
  app.config.credentials.ownerFallback = true;
  await hold("reader", "self");
  await setCredentialSharing(app, "owner", kind, { scope: "all" });
  for (const user of ["reader", "owner"]) await recordAccess(app, kind, resource, user, false, runId);
  verify.mockImplementation(async (_, req) => ({ allowed: req.user === "owner" }));
  await new Promise(resolve => setTimeout(resolve, 5));
  await setRunOutput(app, runId, { accessRecheckAt: Date.now() });
  const result = await gate();
  expect(verify.mock.calls.map(([,req]) => [req.user, !!req.command])).toEqual([["reader", false], ["owner", false], ["owner", true]]);
  expect((await knownAccess(app, kind, resource, "owner"))?.allowed).toBe(1);
  expect(result.execution).toBeUndefined();
  expect(await listAsks(app, {})).toHaveLength(0);
});

it.skipIf(!linuxSandbox).each(["刚被拒绝", "收到补充", "旧拒绝", "普通拒绝", "未知错误", "成员成功", "仅有提示",
  "收回共享", "登录失效", "本人禁止", "本人需批准", "复查中撤回", "复查仍拒绝"])(
  "只读回调只复查已共享本人的旧拒绝，仍要验证本次查询（%s）", async mode => {
    const { setRunOutput } = await import("../../../../src/kernel/agent/run/runs.ts");
    const argv = ["inspect", "--project", "sample"];
    app.config.credentials.ownerFallback = true;
    readOnlyCall.mockReturnValue(true);
    await hold("reader", "self");
    const dir = join(accountHome(app, "reader"), ".sample");
    mkdirSync(dir, { recursive: true });
    if (mode === "普通拒绝" || mode === "未知错误") writeFileSync(join(dir, "fixture-unknown"), mode === "普通拒绝" ? "Error: Access denied" : "unrecognized failure");
    else if (mode !== "成员成功") writeFileSync(join(dir, "fixture-denied"), "");
    await recordAccess(app, kind, resource, "owner", false, runId);
    if (mode === "收到补充") await setRunOutput(app, runId, { accessRecheckAt: Date.now() + 1 });
    else if (mode !== "刚被拒绝") await run(app.db, "update credential_access set observed_at=?", new Date(Date.now() - 3600_000).toISOString());
    if (mode === "收回共享") await setCredentialSharing(app, "owner", kind, { scope: "self" });
    if (mode === "登录失效") {
      check.mockResolvedValue({ state: "missing" });
      await checkCredential(app, "owner", kind);
    }
    if (mode === "本人禁止" || mode === "本人需批准") app.config.security.operationRules.push({ id: "holder-rule", revision: 1, enabled: true,
      action: mode === "本人禁止" ? "deny" : "approve", scope: { members: ["owner"] }, match: { kind: "command", executable: name } });
    verify.mockImplementation(async (_ctx, req) => {
      if (mode === "复查中撤回") await setCredentialSharing(app, "owner", kind, { scope: "self" });
      if (mode === "复查仍拒绝") return { allowed: false };
      return { allowed: true, verifiedRead: req.command && mode !== "仅有提示" ? true : undefined };
    });
    const result = await gate(argv);
    const borrowed = mode === "收到补充" || mode === "旧拒绝" || mode === "普通拒绝" || mode === "未知错误";
    const checks = borrowed || mode === "仅有提示" ? [undefined, { name, args: argv }]
      : mode === "复查中撤回" || mode === "复查仍拒绝" ? [undefined] : [];
    expect(verify.mock.calls.map(([ctx, req]) => [ctx.userId, req.user, req.resource, req.command]))
      .toEqual(checks.map(command => ["owner", "owner", resource, command]));
    expect(result.execution.code).toBe(borrowed || mode === "成员成功" ? 0 : 7);
    expect(await listAsks(app, {})).toHaveLength(0);
  });

it("旧拒绝并发复查只查一次，查询期间的新拒绝优先", async () => {
  const { recheckDenied } = await import("../../../../src/kernel/agent/credentials/credential-access.ts");
  const { credentialMethod } = await import("../../../../src/kernel/agent/credentials/credential-registry.ts");
  await hold("reader", "self");
  await recordAccess(app, kind, resource, "reader", false, runId);
  await run(app.db, "update credential_access set observed_at=?", new Date(Date.now()-3600_000).toISOString());
  verify.mockImplementationOnce(async () => {
    await Promise.resolve();
    await recordAccess(app, kind, resource, "reader", false, runId);
    return { allowed: true };
  });
  const refresh = () => recheckDenied(app, "reader", runId, credentialMethod(kind)!, resource, "reader", 0, () => true);
  await Promise.all([refresh(), refresh()]);
  await refresh();
  expect(verify).toHaveBeenCalledTimes(1);
  expect((await knownAccess(app, kind, resource, "reader"))?.allowed).toBe(0);
});

it("凭据确认卡发出时已经答复，读取已落库的结果，只按本次选择授权", async () => {
  const { confirmCredential, confirmOwnerWrite } = await import("../../../../src/kernel/agent/credentials/credential-confirm.ts");
  // A fast channel answers during createAsk, before the caller gets the ask id.
  let choice = 0;
  const emit = app.emit.bind(app);
  const delivery = vi.spyOn(app, "emit").mockImplementation(async event => {
    if (event.type === "ask" && event.status === "pending") await answerAsk(app, event.id, { by: "owner", choice });
    await emit(event);
  });
  try {
    const signal = AbortSignal.timeout(3000);
    const read = (target: string) => confirmCredential(app, runId, "reader", "owner", kind, target, name, signal);
    const once = () => confirmOwnerWrite(app, runId, "reader", kind, name, signal);
    expect(await read(resource)).toBe(true);
    expect(await once()).toBe(true);
    choice = 1;
    expect(await once()).toBe(false);
    choice = 2;
    expect(await read("project:another")).toBe(false);
    expect(signal.aborted).toBe(false);
    expect(await all(app.db, "select root from credential_run_grants")).toEqual([]);
  } finally { delivery.mockRestore(); }
});

it("跨任务不重复催同一位持有人，不把未回复或拒绝当授权", async () => {
  const { confirmCredential } = await import("../../../../src/kernel/agent/credentials/credential-confirm.ts");
  const signal = new AbortController().signal;
  const next = await createRun(app, { userId: "reader", kind: "ask", spaceId: "personal-reader", title: "再查", input: {} });
  const ask = (id: string) => confirmCredential(app, id, "reader", "owner", kind, resource, name, signal);
  const first = ask(runId);
  const card = await pendingConfirmation();
  expect(await ask(next.id)).toBe("pending");
  await answerAsk(app, card.id, { by: "owner", choice: 2 });
  expect(await first).toBe(false);
  expect(await ask(next.id)).toBe(false);
  await run(app.db, "update asks set status='cancelled',choice=null,result='持有人没同意' where id=?", card.id);
  expect(await ask(next.id)).toBe(false);
  expect(await listAsks(app, {})).toHaveLength(1);
  await run(app.db, "update asks set answered_at=? where id=?", new Date(Date.now()-25*3600_000).toISOString(), card.id);
  const later = ask(next.id);
  await answerAsk(app, (await pendingConfirmation()).id, { by: "owner", choice: 0 });
  expect(await later).toBe(true);
});

it("同一会话换人补问，已取消的借用不会再打扰持有人", async () => {
  const { confirmCredential } = await import("../../../../src/kernel/agent/credentials/credential-confirm.ts");
  const { createThread } = await import("../../../../src/kernel/agent/session/threads.ts");
  await createUser(app, { id: "second", name: "小林" });
  const thread = await createThread(app, { channel: "web", spaceId: "personal-reader", userId: "reader" });
  const request = async (userId: string, signal: AbortSignal) => {
    const work = await createRun(app, { userId, kind: "ask", spaceId: thread.spaceId, title: "查询", input: { conversationId: thread.id } });
    return confirmCredential(app, work.id, userId, "owner", kind, resource, name, signal);
  };
  const first = new AbortController(), second = new AbortController();
  const waiting = request("reader", first.signal);
  await pendingConfirmation();
  expect(await request("second", second.signal)).toBe("pending");
  first.abort();
  expect(await waiting).toBe(false);
  expect(await request("second", second.signal)).toBe(false);
  expect(await listAsks(app, {})).toHaveLength(1);
});

it.skipIf(!linuxSandbox).each(["private", "confirm", "unverified", "off"] as const)("本人首次被拒不打扰持有人，保留原始输出 %s", async mode => {
  await hold("reader", mode === "private" ? "self" : "all");
  app.config.credentials.lending = mode === "confirm" || mode === "off" ? mode : "auto";
  verify.mockResolvedValue({ allowed: true });
  const owner = issueToolToken({ actor: "agent", userId: "owner", commandHomeUser: "owner", runId, spaceId: "personal", spaces: [], tools: new Set() });
  try {
    const result = await wrapper(owner);
    expect(result.code).toBe(7);
    expect(result.stderr.toString()).toContain(url);
    if (mode !== "off") expect(result.stderr.toString()).toContain("原样再运行一次");
    expect(verify).toHaveBeenCalledTimes(mode === "unverified" ? 1 : 0);
    expect(await listAsks(app, { status: "pending" })).toEqual([]);
    expect(await all(app.db, "select 1 from audit_events where action='credentials.command'")).toEqual([]);
  } finally { await revokeToolToken(owner); }
});

it.skipIf(!linuxSandbox)("本人首次重查等待预检时持有人收回共享，不执行也不改发确认卡", async () => {
  await hold("reader", "all");
  verify.mockImplementation(async () => {
    await setCredentialSharing(app, "reader", kind, { scope: "self" });
    return { allowed: true, verifiedRead: true };
  });
  const owner = issueToolToken({ actor: "agent", userId: "owner", commandHomeUser: "owner", runId, spaceId: "personal", spaces: [], tools: new Set() });
  try {
    const result = await wrapper(owner);
    expect(result.code).toBe(7);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(await listAsks(app, { status: "pending" })).toEqual([]);
    expect(await all(app.db, "select 1 from audit_events where action='credentials.command'")).toEqual([]);
  } finally { await revokeToolToken(owner); }
});
