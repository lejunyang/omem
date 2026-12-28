import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { accountEntry, ensureAccountHome, memberAccountPlan, selectedMemberAccount, stopAccountLogins } from "../../../../src/kernel/agent/accounts/accounts.ts";
import * as accounts from "../../../../src/kernel/agent/accounts/accounts.ts";
import { clearDown, markDown, markOutOfQuota } from "../../../../src/kernel/agent/backends/capacity.ts";
import { aiLoginWait, backendLoginReady } from "../../../../src/kernel/agent/credentials/credential-wait.ts";
import { registerCredential, stopCredentialLogins } from "../../../../src/kernel/agent/credentials/credentials.ts";
import { receive, registerThreadSender } from "../../../../src/kernel/agent/session/inbox.ts";
import * as dispatch from "../../../../src/kernel/agent/run/dispatch.ts";
import { startLongTask, changeLongTask } from "../../../../src/loops/supervise/long-tasks.ts";
import { parseAiSpec } from "../../../../src/kernel/agent/prompt/ai-spec.ts";
import { memberRunOrder, selectMemberRunAccount } from "../../../../src/kernel/agent/accounts/member-run-ai.ts";
import { memberAi, setMemberThreadAi } from "../../../../src/kernel/agent/accounts/member-ai.ts";
import { noteRateLimit } from "../../../../src/kernel/agent/accounts/quota.ts";
import { runRole } from "../../../../src/kernel/agent/run/runner.ts";
import { ResumeAfterAiLogin, createRun, getRun, runEvents, queuedInLane, setRunOutput, updateQueuedRun, startWorker, stopWorker, waitForRun } from "../../../../src/kernel/agent/run/runs.ts";
import { SandboxStartError } from "../../../../src/kernel/agent/host/spawn.ts";
import * as sandbox from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { clearSandboxFaults } from "../../../../src/kernel/agent/sandbox/sandbox-recovery.ts";
import { releaseAll } from "../../../../src/kernel/agent/session/sessions.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { getThread, updateThread } from "../../../../src/kernel/agent/session/threads.ts";
import { setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import { sendLark, setLarkClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { closeVault } from "../../../../src/kernel/identity/vault.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { allProfiles, configSchema } from "../../../../src/core/config.ts";
import { setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";
import { all, run, dbTurn } from "../../../../src/core/db.ts";
import { createUser, linkIdentity, personalSpaceId } from "../../../../src/core/users.ts";
import { registerAgentAccountRoutes } from "../../../../src/kernel/agent/agent-accounts-http.ts";
import "../../../../src/kernel/agent/jobs.ts";
import { testApp } from "../../../helpers.ts";

vi.mock("../../../../src/kernel/agent/accounts/quota.ts", async (load) => ({
  ...await load<typeof import("../../../../src/kernel/agent/accounts/quota.ts")>(),
  refreshQuota: vi.fn(async () => null),
  afterTurn: vi.fn(),
}));

describe.skipIf(process.platform !== "linux")("成员的 AI 选择和飞书登录", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-member-ai-"));
  const fake = resolve("test/fake-acp-agent.ts");
  const prompts = join(home, "prompts.jsonl");
  const bwrap = join(home, "bwrap");
  writeFileSync(bwrap, '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o700 });
  const qrCli = join(home, "fake-login");
  writeFileSync(qrCli, [
    "#!/bin/sh",
    "case \"$1\" in",
    'status) test -f "$HOME/login-ok" ;;',
    'login) printf "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jO5sAAAAASUVORK5CYII=" | base64 -d > "$TMPDIR/login.png"',
    '      printf "二维码： %s\\n" "$TMPDIR/login.png"',
    '      while [ ! -f "$HOME/login-ok" ]; do sleep .1; done ;;',
    "esac",
  ].join("\n"), { mode: 0o700 });
  // Use regular pipes for the fixture's Node stdio on hosts that restrict socket operations.
  const profile = (id: string) => ({ id, transport: "acp", command: "/bin/sh", args: ["-c", 'cat | "$@" | cat', "acp-fixture", process.execPath, fake], env: { FAKE_MODE: "thread", FAKE_LEGACY: "1", FAKE_PROMPT_LOG: prompts }, model: "m1" });
  writeFileSync(join(home, "config.json"), JSON.stringify({
    agents: { default: "codex", queueTimeoutMinutes: 1, profiles: [
      profile("codex"), profile("alternate"), {
        ...profile("qr-demo"), account: { cli: qrCli, owns: [".demo"], login: { args: ["login"], url: "https://\\S+", qrArgs: ["login"] }, status: { args: ["status"] } },
      },
      { ...profile("input-demo"), account: { cli: qrCli, owns: [".demo"],
        login: { args: ["login"], url: "https://\\S+", input: "请贴回授权码" }, status: { args: ["status"] } } },
    ] },
  }));
  setSandboxSupportForTests({ ok: true, bwrap });
  const app = await testApp(home);
  app.baseUrl = "http://127.0.0.1:1";
  const server = Fastify();
  registerAgentAccountRoutes(server, app, req => req.headers.authorization === "Bearer ann" ? "ann" : "bob");
  await startWorker(app);
  for (const userId of ["ann", "bob"]) {
    await createUser(app, { id: userId, name: userId });
    await linkIdentity(app, userId, "lark", "ou_" + userId);
  }
  const call = (id: string, method: "GET" | "PUT", body?: object) => server.inject({
    url: "/api/me/agent-accounts" + (method === "PUT" ? "/settings" : ""), method, headers: { authorization: "Bearer " + id }, payload: body,
  });
  const card = vi.fn(async (_data: unknown) => ({ data: { message_id: "om_card" } }));
  const ephemeral = vi.fn(async (_data: unknown) => ({ data: { message_id: "om_ephemeral" } }));
  const image = vi.fn(async (_data: unknown) => ({ image_key: "img_qr" }));
  const answer = async (id: string) => {
    const result = await waitForRun(app, id);
    expect(result.error, JSON.stringify((await runEvents(app, id)).filter(e => e.type !== "prompt"))).toBeNull();
    expect(result.status).toBe("done");
    return result;
  };
  const account = async (id: string, holder: string, why: string) => {
    expect((await runEvents(app, id)).map(e => e.data)).toContainEqual(expect.objectContaining({
      account: expect.objectContaining({ holder, reason: expect.stringContaining(why) }),
    }));
  };
  const ask = (chatId: string, text: string, userId = "ann", topicId?: string) => receive(app, {
    channel: "lark", chatId, text, userId, topicId, isGroup: !!topicId, externalMessageId: "om_" + chatId, mergeMs: 0,
  });
  const used = (percent: number) => noteRateLimit(app, allProfiles(app.config).find(p => p.id === "codex")!, {
    type: "rate-limit", window: "five_hour", usedPercent: percent, resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  beforeEach(async () => {
    app.config.agents.members = { backgroundShared: true, spaceWork: { own: true, ownerBelow: 70 }, order: [], login: "wait" };
    for (const fn of [card, ephemeral, image]) fn.mockClear();
    setLarkClient({ im: { message: { reply: card, create: card }, image: { create: image } }, request: ephemeral });
    setLarkCliForTests(() => { throw new Error("测试不调用真实飞书 CLI"); });
    app.config.agents.routing.choose.conversation = "off";
    app.config.agents.accounts = {};
    app.config.agents.disabled = {};
    app.config.agents.accountIsolation = "prefer";
    app.config.agents.policy = configSchema.parse({}).agents.policy;
    app.config.credentials.lending = "auto";
    await clearDown(app, allProfiles(app.config).find(p => p.id === "alternate")!);
    writeFileSync(prompts, "");
    await run(app.db, "delete from kv where key in ('agent_quota', 'agent_quota_exhausted') or key like 'agent_account:%' or key like 'ai-login-reminded:%'");
  });
  afterAll(async () => {
    setLarkClient(null);
    setLarkCliForTests(null);
    setDecisionFetchForTests(null);
    stopAccountLogins();
    stopCredentialLogins();
    await releaseAll();
    setSandboxSupportForTests(undefined);
    stopWorker();
    await server.close();
    closeVault(home);
    app.db.close();
    rmSync(home, { recursive: true, force: true });
  });

  const order = () => {
    app.config.agents.members = { backgroundShared: true, spaceWork: { own: true, ownerBelow: 70 }, login: "meanwhile", order: [
      { profile: "codex", use: "own" }, { profile: "alternate", use: "shared" },
    ] };
  };
  const choose = async (runId: string | null = null, userId = "ann") => selectMemberRunAccount(app,
    allProfiles(app.config).find(p => p.id === "codex")!,
    { userId, runId, order: await memberRunOrder(app) });

  it("成员未登录时发一次卡并先用共享后端，授权后的下一轮用自己的", async () => {
    order();
    let finish!: () => void;
    const login = vi.fn((_ctx, show) => new Promise<{ user: string }>(resolve => {
      show({ url: "https://auth.example.test/device", code: "DEMO-1234" });
      finish = () => resolve({ user: "member@example.test" });
    }));
    const unregister = await registerCredential("meanwhile-fixture", {
      id: "login", name: "示例登录", provides: { backends: ["codex"] }, login,
    }, () => ({}), app);
    try {
      const first = await ask("meanwhile", "第一次请求");
      const done = await answer(first.runId!);
      expect(done.ai).toMatchObject({ profile: "alternate" });
      expect(await aiLoginWait(app, done.id)).toBeUndefined();
      await vi.waitFor(() => expect(JSON.stringify(card.mock.calls)).toContain("DEMO-1234"));
      expect(login).toHaveBeenCalledTimes(1);
      expect((await runEvents(app, done.id)).map(e => JSON.stringify(e.data)).join()).toContain("成员没登录");
      const again = await ask("meanwhile", "同一天的第二次请求");
      expect((await answer(again.runId!)).ai?.profile).toBe("alternate");
      expect(login).toHaveBeenCalledTimes(1);
      finish();
      await vi.waitFor(async () => expect((await memberAccountPlan(app, "ann", allProfiles(app.config).find(p => p.id === "codex")!, false, false, "own")).kind).toBe("ready"));
      const next = await ask("meanwhile", "授权后的请求");
      expect((await answer(next.runId!)).ai).toMatchObject({ profile: "codex", account: { holder: "ann" } });
    } finally { unregister(); }
  }, 30_000);

  it("登录链接还没返回时运行已经可以改用共享后端", async () => {
    order();
    const unregister = await registerCredential("slow-fixture", {
      id: "login", name: "慢登录", provides: { backends: ["codex"] },
      login: ctx => new Promise((_resolve, reject) => ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true })),
    }, () => ({}), app);
    try {
      const p = await Promise.race([choose(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error("选型等待了登录链接")), 1000))]);
      expect(p.id).toBe("alternate");
    } finally { stopCredentialLogins(); unregister(); }
  });

  it("网页成员缺少飞书渠道时每天只收到一次账号页提醒", async () => {
    order();
    await createUser(app, { id: "web-only", name: "网页成员" });
    const turn = async () => (await createRun(app, { kind: "ask", userId: "web-only", title: "成员的一轮", input: { answer: true } })).id;
    expect((await choose(await turn(), "web-only")).id).toBe("alternate");
    expect((await choose(await turn(), "web-only")).id).toBe("alternate");
    const notices = await all(app.db, "select * from notifications where user_id=? and title=?", "web-only", "请登录 Codex");
    expect(notices).toHaveLength(1);
  });

  it.each(["meanwhile", "wait"] as const)("没人等着的运行和本人关掉提醒的后端不提醒登录，也不等登录：%s", async login => {
    app.config.agents.members = { backgroundShared: true, spaceWork: { own: true, ownerBelow: 70 }, login, order: [
      { profile: "codex", use: "own" }, { profile: "alternate", use: "shared" },
    ] };
    const userId = `quiet-${login}`;
    await createUser(app, { id: userId, name: "后台成员" });
    const notices = () => all(app.db, "select * from notifications where user_id=?", userId);
    // A scheduled review and a write-up after his turn: nobody is there to log in.
    for (const kind of ["note-review", "wiki-write"] as const) {
      const r = (await createRun(app, { kind, userId, title: "后台运行" })).id;
      expect((await choose(r, userId)).id).toBe("alternate");
      expect(await aiLoginWait(app, r)).toBeUndefined();
    }
    expect(await notices()).toHaveLength(0);
    // His own turn, but the owner turned this backend's reminders off.
    app.config.agents.accountReminders = { codex: false };
    try {
      const r = (await createRun(app, { kind: "ask", userId, title: "成员的一轮", input: { answer: true } })).id;
      expect((await choose(r, userId)).id).toBe("alternate");
      expect(await aiLoginWait(app, r)).toBeUndefined();
      expect(await notices()).toHaveLength(0);
      expect((await runEvents(app, r)).map(e => JSON.stringify(e.data)).join()).not.toContain("已发起授权提醒");
    } finally { app.config.agents.accountReminders = {}; }
  });

  it.each(["meanwhile", "wait"] as const)("贴码登录不发卡，改走账号页提醒：%s", async login => {
    app.config.agents.members = { backgroundShared: true, spaceWork: { own: true, ownerBelow: 70 }, login, order: [
      { profile: "input-demo", use: "own" }, { profile: "alternate", use: "shared" },
    ] };
    const start = vi.spyOn(accounts, "startLogin").mockResolvedValue({ url: "https://auth.example.test/code", input: true });
    const r = await dbTurn(async () => { const r = await createRun(app, { kind: "ask", userId: "ann", title: "贴码授权", notBefore: new Date(Date.now() + 60_000).toISOString(), input: { answer: true } });
      await run(app.db, "update runs set status='running' where id=?", r.id); return r; });
    const p = allProfiles(app.config).find(p => p.id === "input-demo")!;
    const pick = async () => selectMemberRunAccount(app, p, { userId: "ann", runId: r.id, order: await memberRunOrder(app) });
    try {
      for (let i = 0; i < 2; i++) {
        if (login === "meanwhile") {
          expect((await pick()).id).toBe("alternate");
          expect(await aiLoginWait(app, r.id)).toBeUndefined();
        } else {
          await expect(pick()).rejects.toBeInstanceOf(ResumeAfterAiLogin);
          expect(await aiLoginWait(app, r.id)).toMatchObject({ backend: "input-demo", pick: { profile: "input-demo" } });
        }
      }
      const notices = await all<{ body: string; link: string }>(app.db,
        "select body,link from notifications where user_id=? and json_extract(context,'$.runId')=?", "ann", r.id);
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({ body: expect.stringContaining("我的 AI 账号"), link: "#/account" });
      expect(start).not.toHaveBeenCalled();
      expect(card).not.toHaveBeenCalled();
      expect(ephemeral).not.toHaveBeenCalled();
      expect(image).not.toHaveBeenCalled();
      if (login === "wait") {
        await ensureAccountHome(app, "ann", accountEntry(app, p.id)!);
        await run(app.db, "insert into kv(key,value) values('agent_account:ann:input-demo','{\"state\":\"logged-in\"}')");
        await backendLoginReady(app, "ann", p.id);
        expect((await pick()).id).toBe("input-demo");
      }
    } finally {
      start.mockRestore();
      await run(app.db, "update runs set status='cancelled' where id=?", r.id);
    }
  });

  it.each([20, 90, null])("只在本人额度已知且充足时借用指定模型：%s", async percent => {
    app.config.agents.members.order = [
      { profile: "codex", use: "owner", model: "m2", effort: "low" },
      { profile: "alternate", use: "shared" },
    ];
    if (percent !== null) await used(percent);
    const p = await choose();
    expect(p.id).toBe(percent === 20 ? "codex" : "alternate");
    if (percent === 20) {
      expect(p).toMatchObject({ model: "m2", effort: "low" });
      expect(selectedMemberAccount(p)).toMatchObject({ holder: "owner", use: "owner" });
    }
  });

  it("本人上次额度读取失败时，即使保留了充足的旧窗口也不借用", async () => {
    await used(10);
    await run(app.db, "update kv set value=json_set(value,'$.codex.error','fixture read failure') where key='agent_quota'");
    app.config.agents.members.order = [{ profile: "codex", use: "owner" }, { profile: "alternate", use: "shared" }];
    expect((await choose()).id).toBe("alternate");
  });

  it("运行借用本人时使用该项模型，额度耗尽后只切换到顺序内的共享后端", async () => {
    await used(10);
    app.config.agents.members.order = [
      { profile: "codex", use: "owner", model: "m2", effort: "low" }, { profile: "alternate", use: "shared" },
    ];
    const backend = vi.spyOn(dispatch, "runBackend").mockImplementation(async (_app, profile, request) => {
      if (profile.id === "codex") {
        expect(profile).toMatchObject({ model: "m2", effort: "low" });
        expect(request.strictSelection).toEqual({ model: true, effort: "near" });
        throw new Error("You've hit your usage limit");
      }
      return { agent: "fixture", text: "完成", stopReason: "end_turn" };
    });
    try {
      const result = await runRole(app, { role: "assistant", userId: "ann", task: "核对说明", spaceId: "personal-ann", runId: null });
      expect(result.ai.profile).toBe("alternate");
      expect(backend.mock.calls.map(c => c[1].id)).toEqual(["codex", "alternate"]);
    } finally { backend.mockRestore(); }
  });

  it("顺序中的共享后端失败时，不借用顺序外的本人登录", async () => {
    app.config.agents.members.order = [{ profile: "alternate", use: "shared" }];
    const backend = vi.spyOn(dispatch, "runBackend").mockRejectedValue(new Error("connection closed"));
    try {
      await expect(runRole(app, { role: "assistant", userId: "ann", task: "核对说明", spaceId: "personal-ann", runId: null })).rejects.toThrow();
      expect(backend.mock.calls.map(c => c[1].id)).toEqual(["alternate"]);
    } finally { backend.mockRestore(); }
  });

  it("成员运行里用角色自己 AI 的一步（核对、复核）也按成员 AI 顺序，不落到顺序外的角色默认", async () => {
    app.config.agents.members.order = [{ profile: "alternate", use: "shared" }];
    const backend = vi.spyOn(dispatch, "runBackend").mockResolvedValue({ agent: "fixture", text: "完成", stopReason: "end_turn" } as never);
    try {
      const result = await runRole(app, { role: "assistant", userId: "ann", task: "核对这一页", spaceId: "personal-ann", runId: null, ownAI: true, requiredTools: [] });
      expect(result.ai.profile).toBe("alternate");
      expect(backend.mock.calls.map(c => c[1].id)).toEqual(["alternate"]);
    } finally { backend.mockRestore(); }
  });

  it("这一类运行的 AI 规则不用角色默认的后端时，不经选型的一步也不叫成员去登录它", async () => {
    app.config.agents.members.login = "meanwhile";
    app.config.agents.accounts = { codex: "own" };
    app.config.agents.policy = configSchema.parse({ agents: { policy: { classes: { chat: { deny: ["backend:codex"] } } } } }).agents.policy;
    const fallback = app.config.agents.fallback;
    app.config.agents.fallback = [{ profile: "alternate" }];
    const backend = vi.spyOn(dispatch, "runBackend").mockResolvedValue({ agent: "fixture", text: "完成", stopReason: "end_turn" } as never);
    try {
      const r = await createRun(app, { kind: "ask", userId: "bob", title: "成员的一轮", input: { answer: true } });
      // A step on its role's own AI skips the chooser (where the policy otherwise applies first).
      const result = await runRole(app, { role: "assistant", userId: "bob", task: "回答", spaceId: "personal-bob", runId: r.id, requiredTools: [], ownAI: true });
      expect(result.ai.profile).not.toBe("codex");
      expect(await all(app.db, "select * from notifications where user_id='bob' and title like '%Codex%'")).toEqual([]);
      expect(await all(app.db, "select key from kv where key like 'ai-login-reminded:bob:%'")).toEqual([]);
    } finally { backend.mockRestore(); app.config.agents.fallback = fallback; }
  });

  it("成员已有自己的账号时 order 的 own 优先于额度充足的本人账号", async () => {
    order();
    await ensureAccountHome(app, "ann");
    await run(app.db, "insert into kv(key,value) values('agent_account:ann:codex','{\"state\":\"logged-in\"}')");
    await used(10);
    expect(selectedMemberAccount(await choose())?.holder).toBe("ann");
  });

  it("固定后端失败后按成员顺序重试，保留账号来源、模型和强度", async () => {
    await used(10);
    await ensureAccountHome(app, "ann");
    await run(app.db, "insert into kv(key,value) values('agent_account:ann:codex',?)", JSON.stringify({ state: "logged-in" }));
    app.config.agents.members.order = [{ profile: "codex", use: "own", model: "m2", effort: "low" }, { profile: "codex", use: "owner" }];
    const backend = vi.spyOn(dispatch, "runBackend").mockRejectedValueOnce(new Error("busy"))
      .mockResolvedValue({ agent: "fixture", text: "完成", stopReason: "end_turn" });
    try {
      const base = { role: "assistant" as const, userId: "ann", task: "核对说明", spaceId: "personal-ann", runId: null };
      await runRole(app, { ...base, execution: { profile: "alternate", source: "user", reason: "本轮指定" } });
      expect(backend.mock.calls.map(c => c[1].id)).toEqual(["alternate", "codex"]);
      expect(backend.mock.calls[1][1]).toMatchObject({ model: "m2", effort: "low" });
      expect(backend.mock.calls[1][2].strictSelection).toEqual({ model: true, effort: "near" });
      expect(selectedMemberAccount(backend.mock.calls[1][1])).toMatchObject({ holder: "ann", use: "own" });
      await runRole(app, { ...base, profileId: "codex" });
      expect(selectedMemberAccount(backend.mock.calls[2][1])?.holder).toBe("ann");
    } finally { backend.mockRestore(); }
  });

  it.each([["偶然一次，重新准备挂载后在同一后端接着做", 1, "codex"], ["连续两次，跳过同一后端的其他模型，仍可换后端", 2, "alternate"]] as const)("成员会话启动沙箱失败：%s", async (_name, times, used) => {
    order();
    await ensureAccountHome(app, "ann");
    await run(app.db, "insert into kv(key,value) values('agent_account:ann:codex',?)", JSON.stringify({ state: "logged-in" }));
    app.config.agents.members.order.splice(1, 0, { profile: "codex", use: "own", model: "m2" });
    const launch = vi.spyOn(sandbox, "sandboxCommand");
    for (let i = 0; i < times; i++) launch.mockImplementationOnce(() => { throw new SandboxStartError("挂载失败"); });
    try {
      const done = await answer((await ask("member-sandbox-" + times, "核对说明")).runId!);
      expect(done.ai?.profile).toBe(used);
      expect((await runEvents(app, done.id)).some(e => JSON.stringify(e.data).includes("沙箱没有启动成功（挂载失败），重新准备挂载再试一次"))).toBe(true);
    } finally { launch.mockRestore(); clearSandboxFaults(app); }
  });

  it("成员指定的后端临时不可用，按成员顺序回答，保留原选择", async () => {
    await used(10);
    order();
    await ensureAccountHome(app, "ann");
    await run(app.db, "insert into kv(key,value) values('agent_account:ann:codex',?)", JSON.stringify({ state: "logged-in" }));
    const { thread } = await ask("member-fallback", "/agent alternate");
    markDown(app, allProfiles(app.config).find(p => p.id === "alternate")!, "连接已断开");
    const done = await answer((await ask("member-fallback", "核对说明")).runId!);
    expect(done.ai).toMatchObject({ profile: "codex", account: { holder: "ann" } });
    expect((await getThread(app, thread.id)).settings.memberAi?.ann?.profile).toBe("alternate");
    expect((await runEvents(app, done.id)).some(e => JSON.stringify(e.data).includes("设置里的成员 AI 顺序"))).toBe(true);
  });

  it("成员切换仅影响自己的会话，重排时优先用本轮选择，明确要求才保存个人默认", async () => {
    const userId = "bob";
    const { thread } = await ask("member-switch", "/agent codex", userId);
    await updateThread(app, thread.id, { settings: { profile: "codex", model: "m1" } });
    await setMemberThreadAi(app, thread.id, "ann", { profile: "codex" });
    const make = async () => {
      const queued = await receive(app, { channel: "lark", chatId: "member-switch", userId, text: "换 AI", mergeMs: 60_000,
        runInput: { turnAi: { profile: "codex" } } });
      return getRun(app, queued.runId!);
    };
    const turn = await make();
    const ctx = { app, userId, runId: turn.id, spaceId: thread.spaceId, spaces: [thread.spaceId], tools: null, actor: "agent" as const };
    const execution = { profile: "alternate", model: "m2", source: "user", reason: "切换" };
    const switchAi = (run_id: string, member_default = false, source = "user") =>
      callTool(ctx, "switch_run_ai", { run_id, execution: { ...execution, model: member_default ? undefined : execution.model, source }, member_default });
    const reply = await switchAi(turn.id);
    expect(reply.isError, reply.text).toBe(false);
    expect((await getThread(app, thread.id)).settings).toMatchObject({ profile: "codex", model: "m1",
      memberAi: { ann: { profile: "codex" }, bob: { profile: "alternate", model: "m2" } } });
    expect(await memberAi(app, userId)).toEqual({});
    expect((await getRun(app, turn.id)).input.ai).toMatchObject(execution);
    await setMemberThreadAi(app, thread.id, userId, { profile: "codex", model: undefined });
    await updateQueuedRun(app, turn.id, { notBefore: new Date().toISOString() });
    expect((await answer(turn.id)).ai).toMatchObject({ profile: "alternate", model: "m2" });
    const saved = await make();
    expect((await switchAi(saved.id, true, "auto")).isError).toBe(true);
    expect(await memberAi(app, userId)).toEqual({});
    try {
      expect((await switchAi(saved.id, true)).isError).toBe(false);
      expect(await memberAi(app, userId)).toEqual({ profile: "alternate" });
      expect((await getThread(app, thread.id)).settings.memberAi).toEqual({ ann: { profile: "codex" } });
      expect((await answer((await ask("new-member-default", "核对说明", userId)).runId!)).ai?.profile).toBe("alternate");
      await updateQueuedRun(app, saved.id, { notBefore: new Date().toISOString() });
      expect((await answer(saved.id)).ai?.profile).toBe("alternate");
    } finally { await call(userId, "PUT", { profile: "", model: "" }); }
  });

  it("只能用自己的登录会拦住顺序中的本人账号，团队密钥仍按共享后端处理", async () => {
    await used(10);
    app.config.agents.accounts.codex = "own";
    app.config.agents.members.login = "meanwhile";
    app.config.agents.members.order = [{ profile: "codex", use: "owner" }, { profile: "alternate", use: "shared" }];
    const codex = allProfiles(app.config).find(p => p.id === "codex")!;
    const keyed = { ...codex, id: "codex@team", source: "key:team", keyRef: "team" };
    expect((await memberAccountPlan(app, "bob", codex, false, false, "owner")).kind).toBe("blocked");
    expect((await memberAccountPlan(app, "bob", keyed, false, false, "shared")).kind).toBe("ready");
    expect((await memberAccountPlan(app, "bob", keyed, true)).kind).toBe("blocked");
    const picked = await selectMemberRunAccount(app, codex, { userId: "bob", runId: null, pinned: true, fallbackOrder: await memberRunOrder(app) });
    expect(picked.id).toBe("alternate");
  });

  it("成员自己的额度参与避让，不受本人的耗尽记录影响", async () => {
    order();
    await ensureAccountHome(app, "ann");
    await run(app.db, "insert into kv(key,value) values('agent_account:ann:codex','{\"state\":\"logged-in\"}')");
    await used(100);
    const own = await choose();
    expect(own.id).toBe("codex");
    await noteRateLimit(app, own, { type: "rate-limit", window: "five_hour", usedPercent: 95, resetsAt: new Date(Date.now() + 3_600_000).toISOString() });
    expect((await choose()).id).toBe("alternate");
  });

  it.each(["own", "own-or-other", "isolation", "lending"] as const)("owner 项遵守原出借限制：%s", async restriction => {
    await used(10);
    app.config.agents.members.order = [{ profile: "codex", use: "owner" }, { profile: "alternate", use: "shared" }];
    if (restriction === "isolation") {
      app.config.agents.accountIsolation = "require";
      expect((await choose()).id).toBe("alternate");
      return;
    }
    if (restriction === "lending") app.config.credentials.lending = "off";
    else app.config.agents.accounts.codex = restriction;
    expect((await choose()).id).toBe("alternate");
  });

  it("order 跳过被规则排除、停用、无空位或故障的后端；都用不了时改用本人的其他 AI", async () => {
    app.config.agents.members.order = [{ profile: "alternate", use: "shared" }, { profile: "qr-demo", use: "owner" }];
    await used(10);
    const p = allProfiles(app.config).find(p => p.id === "alternate")!;
    app.config.agents.disabled.alternate = {};
    // The order is used up: the run's own AI on the owner's login (quota known and ample).
    const fallback = await choose();
    expect(fallback.id).toBe("codex");
    expect(selectedMemberAccount(fallback)).toMatchObject({ holder: "owner" });
    app.config.agents.disabled = {};
    markDown(app, p, "测试故障");
    expect((await choose()).id).toBe("codex");
    await clearDown(app, p);
    const cap = app.config.agents.capacity.perModel;
    app.config.agents.capacity.perModel = 0;
    // No room anywhere: nothing to fall back to.
    await expect(choose()).rejects.toThrow();
    app.config.agents.capacity.perModel = cap;
    const scope: Parameters<typeof memberRunOrder>[1] = { classId: "chat", className: "对话", purpose: "chat", groups: [], use: [], deny: [{ selector: "ai:alternate", rule: "测试排除" }], strict: false, order: "fixed", said: [], members: [] };
    expect((await memberRunOrder(app, scope)).map(x => x.profile.id)).not.toContain("alternate");
  });

  it("order 的 wait 模式保留登录等待和原后端选择", async () => {
    order();
    app.config.agents.members.login = "wait";
    await createUser(app, { id: "wait-only", name: "网页成员" });
    const r = await dbTurn(async () => { const r = await createRun(app, { kind: "ask", userId: "wait-only", title: "等待成员授权", notBefore: new Date(Date.now() + 60_000).toISOString(), input: {} });
      await run(app.db, "update runs set status='running' where id=?", r.id); return r; });
    await expect(selectMemberRunAccount(app, allProfiles(app.config).find(p => p.id === "codex")!, {
      userId: "wait-only", runId: r.id, order: await memberRunOrder(app), waitForLogin: true,
    })).rejects.toBeInstanceOf(ResumeAfterAiLogin);
    expect(await aiLoginWait(app, r.id)).toMatchObject({ backend: "codex", pick: { profile: "codex" } });
    await run(app.db, "update runs set status='cancelled' where id=?", r.id);
  });

  it("默认运行和对话使用 order，本人、明确 execution、档案指定与成员个人选择保持原规则", async () => {
    app.config.agents.members = { backgroundShared: true, spaceWork: { own: true, ownerBelow: 70 }, login: "meanwhile", order: [{ profile: "alternate", use: "shared", model: "m2" }] };
    const backend = vi.spyOn(dispatch, "runBackend").mockResolvedValue({ agent: "fixture", text: "完成", stopReason: "end_turn" });
    try {
      const base = { role: "assistant" as const, task: "核对说明", spaceId: "personal-bob", runId: null };
      expect((await runRole(app, { ...base, userId: "bob" })).ai).toMatchObject({ profile: "alternate", model: "m2" });
      expect((await runRole(app, { ...base, userId: "owner" })).ai.profile).toBe("codex");
      expect((await runRole(app, { ...base, userId: "bob", execution: { profile: "codex", source: "user", reason: "明确选择" } })).ai.profile).toBe("codex");
      expect((await runRole(app, { ...base, userId: "bob", profileId: "codex" })).ai.profile).toBe("codex");
    } finally { backend.mockRestore(); }
    expect((await call("bob", "PUT", { profile: "codex" })).statusCode).toBe(200);
    expect((await answer((await ask("personal-order", "按个人设置", "bob")).runId!)).ai?.profile).toBe("codex");
    await call("bob", "PUT", { profile: "" });
  }, 30_000);

  it("有自己的登录也先借额度充足的本人账号，额度紧张时下一轮换到自己的沙箱", async () => {
    await ensureAccountHome(app, "ann", accountEntry(app, "codex")!);
    await run(app.db, "insert into kv(key,value) values('agent_account:ann:codex','{\"state\":\"logged-in\",\"user\":\"ann@example.test\"}')");
    await used(12);
    const first = await ask("room", "第一条");
    await answer(first.runId!);
    await account(first.runId!, "owner", "本人额度充足");
    expect((await getRun(app, first.runId!))!.ai).toMatchObject({ profile: "codex", account: { holder: "owner", borrowed: true, reason: expect.stringContaining("本人额度充足") } });
    const machineSession = (await getThread(app, first.thread.id)).agentProfile;
    expect(machineSession).not.toContain("@ann");
    await used(96);
    await ask("room", "/agent codex");
    const second = await ask("room", "第二条");
    await answer(second.runId!);
    await account(second.runId!, "ann", "Codex 额度紧张");
    const own = (await getRun(app, second.runId!))!.ai!;
    expect(own.account).toMatchObject({ holder: "ann", login: "ann@example.test" });
    expect(own.account?.borrowed).toBeUndefined();
    expect((await getThread(app, second.thread.id)).agentProfile).not.toBe(machineSession);
    expect(card.mock.calls.map(c => JSON.stringify(c[0])).join()).toContain("主人的 Codex 额度紧张，这次用你自己的账号。");
    expect((await runEvents(app, second.runId!)).map(e => e.data)).toContainEqual(expect.objectContaining({
      choice: expect.objectContaining({ reason: "成员指定了 AI" }),
    }));
  }, 30_000);

  it("成员的整理和事项收尾：先用他自己的登录，没有就借本人的，不等登录也不提醒他登录", async () => {
    const codex = allProfiles(app.config).find(p => p.id === "codex")!;
    const quiet = (userId: string, runId: string | null) => selectMemberRunAccount(app, codex, { userId, runId, quiet: true, alternatives: [allProfiles(app.config).find(p => p.id === "alternate")!] });
    await used(12);
    // ann has her own login: used even though the owner's quota is plenty (a conversation would borrow the owner's).
    await ensureAccountHome(app, "ann", accountEntry(app, "codex")!);
    await run(app.db, "insert into kv(key,value) values('agent_account:ann:codex','{\"state\":\"logged-in\",\"user\":\"ann@example.test\"}') on conflict(key) do update set value = excluded.value");
    expect(selectedMemberAccount(await quiet("ann", null))?.holder).toBe("ann");
    // bob has none: the owner's, with the members' setting to wait for a login (beforeEach) and no card, no wait, no reminder.
    const ingest = await createRun(app, { kind: "ingest", spaceId: personalSpaceId("bob"), userId: "bob", title: "整理新材料（1）" });
    const picked = await quiet("bob", ingest.id);
    expect(selectedMemberAccount(picked)?.holder).toBe("owner");
    expect(await aiLoginWait(app, ingest.id)).toBeUndefined();
    const { recordIsolation } = await import("../../../../src/kernel/agent/run/runner.ts");
    await recordIsolation(app, ingest.id, "bob", picked);
    await new Promise(r => setTimeout(r, 50));
    expect(card).not.toHaveBeenCalled();
    expect(await all(app.db, "select key from kv where key like 'ai-login-reminded:bob:%'")).toEqual([]);
    // A conversation of his on the owner's login still points him at his own account once a day.
    const turn = await createRun(app, { kind: "ask", spaceId: personalSpaceId("bob"), userId: "bob", title: "对话", input: { answer: true } });
    await recordIsolation(app, turn.id, "bob", picked);
    await vi.waitFor(async () => expect(await all(app.db, "select key from kv where key like 'ai-login-reminded:bob:%'")).toHaveLength(1));
    // The owner's quota spent: a shared backend if there is one, else nothing to run on, said in the run; still no login card.
    await used(99);
    expect((await quiet("bob", ingest.id)).id).toBe("alternate");
    await expect(selectMemberRunAccount(app, codex, { userId: "bob", runId: ingest.id, quiet: true })).rejects.toThrow(/用不了/);
    expect(card).not.toHaveBeenCalled();
  });

  it("仅自己和缺登录换后端的规则，在本人额度充足时也禁止借本人", async () => {
    const p = allProfiles(app.config).find(p => p.id === "codex")!;
    await used(20);
    try {
      for (const policy of ["own", "own-or-other"] as const) {
        app.config.agents.accounts.codex = policy;
        expect((await memberAccountPlan(app, "bob", p)).kind).toBe("blocked");
      }
      await ensureAccountHome(app, "ann");
      await run(app.db, "insert into kv(key,value) values('agent_account:ann:codex','{\"state\":\"logged-in\"}')");
      const plan = await memberAccountPlan(app, "ann", p);
      expect(plan.kind === "ready" && selectedMemberAccount(plan.profile)?.holder).toBe("ann");
    } finally { delete app.config.agents.accounts.codex; }
  });

  it("成员的长任务等待指定后端登录，保留工作话题和唤醒次数", async () => {
    const userId = "web-member";
    await createUser(app, { id: userId, name: "网页成员" });
    app.config.agents.accounts.codex = "own";
    const backend = vi.spyOn(dispatch, "runBackend").mockImplementation(async (host, profile, request) => {
      expect(profile.id).toBe("codex");
      expect(request.strictSelection?.model).toBe(true);
      expect(selectedMemberAccount(profile)?.holder).toBe(userId);
      await setRunOutput(host, request.runId!, { supervisorReport: { stage: "起草" } });
      return { agent: "codex", text: "已起草", stopReason: "end_turn" };
    });
    try {
      const group = app.config.agents.groups.find(g => g.id === "strong")!;
      const items = group.items;
      group.items = [{ profile: "codex" }];
      try {
        await markOutOfQuota(app, allProfiles(app.config).find(p => p.id === "codex")!, "usage limit");
        expect((await parseAiSpec(app, "/强 核对说明", { userId, waitForLogin: true })).ai?.profile).toBe("codex");
      } finally { group.items = items; }
      await run(app.db, "delete from kv where key='agent_quota_exhausted'");
      const spec = await parseAiSpec(app, "codex 核对说明", { userId, waitForLogin: true });
      expect(spec.ai?.profile).toBe("codex");
      const task = await startLongTask(app, { userId, spaceId: personalSpaceId(userId), goal: spec.rest, ai: spec.ai });
      const id = (await queuedInLane(app, "supervisor:" + task.id, "supervise"))!.id;
      await vi.waitFor(async () => {
        expect(await aiLoginWait(app, id)).toMatchObject({ userId, backend: "codex", threadId: task.threadId });
        expect((await getRun(app, id)).status).toBe("queued");
      }, { timeout: 8000 });
      await changeLongTask(app, task.id, { action: "supplement", text: "保留原示例" });
      expect((await getRun(app, id)).input.events).toContainEqual({ drift: false, note: "保留原示例", owner: true });
      expect(await all(app.db, "select text from messages where conversation_id=? and text like '%我的 AI 账号%'", task.threadId)).toHaveLength(1);
      await backendLoginReady(app, "bob", "codex");
      await backendLoginReady(app, userId, "alternate");
      expect((await aiLoginWait(app, id))?.ready).toBeUndefined();
      expect((await getRun(app, id)).output.counted).toBeUndefined();
      expect(backend).not.toHaveBeenCalled();
      // The owner's account still has no quota; the resumed round checks the member's capacity.
      await markOutOfQuota(app, allProfiles(app.config).find(p => p.id === "codex")!, "usage limit");
      await ensureAccountHome(app, userId);
      await run(app.db, "insert into kv(key,value) values(?,?)", "agent_account:" + userId + ":codex", '{"state":"logged-in"}');
      await backendLoginReady(app, userId, "codex");
      await answer(id);
      expect(backend).toHaveBeenCalledTimes(1);
      expect((await getRun(app, id)).output.counted).toBe(true);
    } finally {
      delete app.config.agents.accounts.codex;
      backend.mockRestore();
    }
  }, 30_000);

  it("等待登录时换跟进 AI，原登录完成也不会切回去", async () => {
    const userId = "switch-member";
    await createUser(app, { id: userId, name: "网页成员" });
    app.config.agents.accounts.codex = "own";
    const backend = vi.spyOn(dispatch, "runBackend").mockImplementation(async (host, profile, request) => {
      await setRunOutput(host, request.runId!, { supervisorReport: { stage: "起草" } });
      return { agent: profile.id, text: "已起草", stopReason: "end_turn" };
    });
    try {
      const task = await startLongTask(app, { userId, spaceId: personalSpaceId(userId), goal: "核对说明", ai: { profile: "codex" } });
      const id = (await queuedInLane(app, "supervisor:" + task.id, "supervise"))!.id;
      await vi.waitFor(async () => {
        expect((await aiLoginWait(app, id))?.backend).toBe("codex");
        expect((await getRun(app, id)).status).toBe("queued");
      }, { timeout: 8000 });
      await changeLongTask(app, task.id, { action: "ai", ai: { profile: "alternate" } });
      expect(await aiLoginWait(app, id)).toBeUndefined();
      await backendLoginReady(app, userId, "codex");
      await answer(id);
      expect(backend.mock.calls.map(call => call[1].id)).toEqual(["alternate"]);
    } finally {
      delete app.config.agents.accounts.codex;
      backend.mockRestore();
    }
  });

  it("话题内提示等待，设备码仅显示给发起成员，授权后原运行使用成员账号并回原话题", async () => {
    await used(100);
    let finish: (() => void) | undefined;
    const unregister = await registerCredential("fixture", {
      id: "login", name: "示例设备登录", provides: { backends: ["codex"] },
      login: (_ctx, show) => new Promise(resolve => {
        show({ url: "https://auth.example.test/device", code: "WXYZ-1234" });
        finish = () => resolve({ user: "member@example.test" });
      }),
    }, () => ({}), app);
    const unregisterSender = registerThreadSender("lark", async (_thread, text, meta) => {
      await sendLark({ replyTo: String(meta.larkReplyTo), inThread: !!meta.larkInThread }, { text });
    });
    try {
      const turn = await ask("team", "整理原来的任务", "ann", "omt_example");
      const id = turn.runId!;
      await vi.waitFor(async () => {
        expect((await getRun(app, id)).status).toBe("queued");
        expect(ephemeral).toHaveBeenCalledTimes(1);
      }, { timeout: 15_000 });
      expect(ephemeral).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ chat_id: "team", open_id: "ou_ann" }) }));
      expect(JSON.stringify(ephemeral.mock.calls)).toContain("https://auth.example.test/device");
      expect(JSON.stringify(ephemeral.mock.calls)).toContain("WXYZ-1234");
      expect(card).toHaveBeenCalledWith(expect.objectContaining({ path: { message_id: "om_team" }, data: expect.objectContaining({ reply_in_thread: true }) }));
      expect(JSON.stringify(card.mock.calls)).not.toContain("WXYZ-1234");
      expect((await runEvents(app, id)).some(e => e.type === "prompt")).toBe(false);
      expect(JSON.stringify(await getRun(app, id))).not.toContain("WXYZ-1234");
      await backendLoginReady(app, "bob", "codex");
      expect((await aiLoginWait(app, id))?.ready).toBeUndefined();
      await used(5);
      finish!();
      const completed = await answer(id);
      expect(readFileSync(prompts, "utf8")).toContain("整理原来的任务");
      expect(completed.output.channelDelivered).toBe(true);
      await account(id, "ann", "使用成员自己的登录");
      expect(card).toHaveBeenCalledTimes(2);
    } finally {
      unregisterSender();
      unregister();
    }
  }, 30_000);

  it("等待超时后在原私聊提醒，原运行结束且未消耗模型额度", async () => {
    const backend = allProfiles(app.config).find(p => p.id === "qr-demo")!;
    await markOutOfQuota(app, backend, "You've hit your usage limit");
    await ask("timeout", "/agent qr-demo", "bob");
    const turn = await ask("timeout", "需要登录", "bob");
    const id = turn.runId!;
    try {
      await vi.waitFor(async () => {
        expect((await getRun(app, id)).status).toBe("queued");
        expect(image).toHaveBeenCalled();
      }, { timeout: 15_000 });
      await run(app.db, "update runs set input=json_set(input,'$.aiLoginWait.deadline',?), not_before=null where id=?", new Date(Date.now() - 1000).toISOString(), id);
      const result = await waitForRun(app, id);
      expect(result.status).toBe("failed");
      expect(result.error).toContain("登录等待已超时");
      expect(JSON.stringify(card.mock.calls)).toContain("登录等待已超时");
      expect(readFileSync(prompts, "utf8")).toBe("");
    } finally { stopAccountLogins(); }
  }, 30_000);

  it("私聊扫码登录上传 PNG，等待期间停用原会话的模型调用", async () => {
    const backend = allProfiles(app.config).find(p => p.id === "qr-demo")!;
    await markOutOfQuota(app, backend, "You've hit your usage limit");
    await ask("scan", "/agent qr-demo");
    const turn = await ask("scan", "这次用扫码账号");
    const id = turn.runId!;
    await vi.waitFor(async () => {
      expect((await getRun(app, id)).status).toBe("queued");
      expect(image).toHaveBeenCalled();
    }, { timeout: 15_000 });
    expect(card).toHaveBeenCalledWith(expect.objectContaining({ path: { message_id: "om_scan" }, data: expect.objectContaining({ reply_in_thread: false }) }));
    expect(JSON.stringify(card.mock.calls)).toContain("img_qr");
    expect((await runEvents(app, id)).some(e => e.type === "prompt")).toBe(false);
    writeFileSync(join(await ensureAccountHome(app, "ann"), "login-ok"), "");
    await answer(id);
    await account(id, "ann", "使用成员自己的登录");
  }, 30_000);

  it("成员在共享会话指定的后端与个人默认各自隔离", async () => {
    const first = await ask("group", "/agent alternate", "ann", "omt_shared");
    expect(first.reply).toContain("alternate");
    expect((await getThread(app, first.thread.id)).settings.profile).toBeUndefined();
    expect((await answer((await ask("group", "用我指定的", "ann", "omt_shared")).runId!)).profileId).toBe("alternate");
    expect((await answer((await ask("group", "我没指定", "bob", "omt_shared")).runId!)).profileId).toBe("codex");
    expect((await ask("group", "/agent save alternate", "ann", "omt_shared")).reply).toContain("个人默认");
    expect((await ask("group", "/model save m2", "ann", "omt_shared")).reply).toContain("个人默认");
    expect(await memberAi(app, "ann")).toMatchObject({ profile: "alternate", model: "m2" });
    expect(await memberAi(app, "bob")).toEqual({});
    expect((await answer((await ask("fresh", "用我的默认")).runId!)).profileId).toBe("alternate");
    await ask("group", "/agent save default", "ann", "omt_shared");
  }, 30_000);

  it("网页保存的成员偏好和本人的任务说明一起交给决策模型", async () => {
    expect((await call("ann", "PUT", { guidance: "长会议纪要优先整理型模型" })).statusCode).toBe(200);
    expect((await call("bob", "GET")).json().ai).toEqual({});
    app.config.agents.routing = {
      automatic: true, guidance: "简单问题用响应快的", pinnedFallback: "unavailable",
      choose: { conversation: "decision", tasks: "decision", rules: "off" },
      candidates: [{ profile: "alternate", when: "适合长文整理" }],
    };
    app.config.ai.providers = [{ id: "d", name: "决策", kind: "openai" as never, backends: [] }];
    app.config.ai.decision = { provider: "d", model: "", fallback: "general", gatekeeper: true };
    setKey(app.home, "d", "fake-key");
    const request = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({
      answers: [{ type: "choice", name: "q", choice: "c1", probabilities: [] }],
    })));
    setDecisionFetchForTests(request as unknown as typeof fetch);
    try {
      expect((await answer((await ask("pick", "整理会议纪要")).runId!)).profileId).toBe("alternate");
      const material = JSON.stringify(request.mock.calls[0]?.[1]?.body);
      for (const text of ["长会议纪要优先整理型模型", "简单问题用响应快的", "适合长文整理"]) expect(material).toContain(text);
    } finally { setDecisionFetchForTests(null); }
  }, 30_000);

  it("成员自己的交办运行优先用个人默认，助手的自动建议只在没有个人指定时生效", async () => {
    expect((await call("ann", "PUT", { profile: "alternate", model: "m2" })).statusCode).toBe(200);
    const done = await runRole(app, {
      role: "assistant", userId: "ann", task: "整理测试说明", spaceId: "personal-ann", runId: null,
      execution: { profile: "codex", source: "auto", reason: "助手建议" },
    });
    expect(done.ai).toMatchObject({ profile: "alternate", model: "m2" });
    expect(JSON.parse(done.text).model).toBe("m2");
  }, 30_000);

  it("后台任务换用成员账号后用任务上下文开新会话", async () => {
    const task = { role: "assistant" as const, userId: "ann", task: "继续整理测试材料", spaceId: "personal-ann", runId: null, profileId: "codex", persistSession: true };
    await ensureAccountHome(app, "ann");
    await run(app.db, "insert into kv(key,value) values('agent_account:ann:codex','{\"state\":\"logged-in\"}')");
    await used(20);
    const first = await runRole(app, task);
    expect(first.sessionId).toBeTruthy();
    await used(95);
    const next = await runRole(app, { ...task, resumeSessionId: first.sessionId });
    expect(next.sessionId).not.toBe(first.sessionId);
    expect(JSON.parse(next.text).resumed).toBe(false);
    const same = await runRole(app, { ...task, resumeSessionId: next.sessionId });
    expect(same.sessionId).toBe(next.sessionId);
    expect(JSON.parse(same.text).resumed).toBe(true);
  }, 30_000);
});
