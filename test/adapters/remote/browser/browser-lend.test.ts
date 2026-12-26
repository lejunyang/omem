import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { answerAsk, cancelAsk, getAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { httpGate, httpScope } from "../../../../src/kernel/agent/commands/http-gate.ts";
import { saveOperationRules } from "../../../../src/kernel/agent/commands/operation-policy.ts";
import { createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { issueToolToken, revokeToolToken, toolContextForToken, type ToolContext } from "../../../../src/agents/tools.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createUser, OWNER, updateUser } from "../../../../src/core/users.ts";
import { borrowProfile, forgetLendsForTests, lendsFor, lentMounts, refusedOpen, revokeLend, setLendWaitForTests, voidLendsAfterRestart } from "../../../../src/adapters/remote/lending.ts";
import { testApp } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => {
  forgetLendsForTests();
  setLendWaitForTests(90_000);
  for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});

/** 小王 (member-a) runs; 小林 (member-b) has the profiles. */
async function fixture() {
  const app = await testApp();
  apps.push(app);
  await createUser(app, { id: "member-a", name: "小王" });
  await createUser(app, { id: "member-b", name: "小林" });
  const lenderRoot = join(app.home, "remote", "profiles", "@member-b");
  for (const name of ["work", "other"]) mkdirSync(join(lenderRoot, name), { recursive: true });
  const borrowerRoot = join(app.home, "remote", "profiles", "@member-a");
  mkdirSync(borrowerRoot, { recursive: true });
  const runFor = async (id: string, userId: string) => {
    await run(app.db, "insert into runs(id,kind,status,title,input,created_at) values(?,?,?,?,?,?)", id, "ask", "running", "查项目 A 的发布单", "{}", new Date().toISOString());
    const token = issueToolToken({ runId: id, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId,
      commandSandbox: { workspace: { rw: [] } } as never, browserProfilesRoot: userId === OWNER ? join(app.home, "remote", "profiles") : join(app.home, "remote", "profiles", "@" + userId) });
    return (await toolContextForToken(app, token))!;
  };
  const ctx = await runFor("run-a", "member-a");
  const args = { owner: "小林", profile: "work", reason: "看项目 A 的发布单", sites: ["release.example.com"], access: "write" as const };
  const lendAsk = async () => {
    for (let i = 0; i < 100; i++) {
      const ask = (await listAsks(app, { status: "pending" })).find(a => a.handler === "browser-lend");
      if (ask) return ask;
      await new Promise(r => setTimeout(r, 10));
    }
    throw new Error("no card");
  };
  const gateAsk = async () => {
    for (let i = 0; i < 200; i++) {
      const ask = (await listAsks(app, { status: "pending" })).find(a => a.handler === "command-gate");
      if (ask) return ask;
      await new Promise(r => setTimeout(r, 10));
    }
    throw new Error("no gate card");
  };
  /** Borrow with the owner answering `choice`; the lend's browser is told apart by identity B-BROWSER. */
  const borrow = async (choice: number, c: ToolContext = ctx) => {
    const pending = borrowProfile(c, args);
    const ask = await lendAsk();
    await answerAsk(app, ask.id, { choice, by: "member-b" });
    const text = await pending;
    for (const l of await lendsFor(c)) l.identity = "B-BROWSER";
    return { text, ask };
  };
  return { app, ctx, runFor, args, lendAsk, gateAsk, borrow, lenderRoot };
}

const write = (session: string, url = "https://release.example.com/api/publish") => ({ method: "POST", url, session, body: "{}", contentType: "application/json" });

it.each([false, true])("发卡时主人立刻回答，等到借用生效再交回唯一的别名（异步处理 %s）", async deferEffects => {
  const { app, ctx, args, lenderRoot } = await fixture();
  const cards: string[] = [];
  app.events.on("event", async e => {
    if (e.type !== "ask" || e.status !== "pending") return;
    cards.push(e.id);
    await answerAsk(app, e.id, { choice: cards.length === 1 ? 1 : 0, by: "member-b", deferEffects });
  });
  const [first, again] = await Promise.all([borrowProfile(ctx, args), borrowProfile(ctx, args)]);
  expect(first).toMatch(/aad omem-browser open 借-work-/);
  expect(again).toBe(first);
  expect(cards).toHaveLength(1);
  const mounts = await lentMounts(app, ctx.token!);
  expect(mounts).toHaveLength(1);
  expect(mounts[0]).toMatchObject({ source: join(lenderRoot, "work"), lend: { mode: "read", askId: cards[0] } });
  expect(first).toContain(mounts[0]!.lend.alias);
  expect(await all(app.db, "select 1 from audit_events where action = 'browser.lend.start'")).toHaveLength(1);
  const other = { ...args, profile: "other" };
  expect(await borrowProfile(ctx, other)).toContain("没有借出");
  expect(await borrowProfile(ctx, other)).toContain("没有借出");
  expect(cards).toHaveLength(2);
  expect(await lentMounts(app, ctx.token!)).toHaveLength(1);
}, 6000);

it.each(["收回令牌", "运行结束", "撤卡"])("还在等主人时%s，立即作废并拒绝迟来的批准", async how => {
  const { app, ctx, args, lendAsk } = await fixture();
  const result = borrowProfile(ctx, args);
  const card = await lendAsk();
  if (how === "收回令牌") await revokeToolToken(ctx.token!);
  else if (how === "运行结束") {
    await run(app.db, "update runs set status = 'done' where id = 'run-a'");
    await app.emit({ type: "run", runId: "run-a", status: "done" });
  } else await cancelAsk(app, card.id, "已撤回");
  expect(await result).toContain("作废");
  expect((await getAsk(app, card.id)).status).toBe("cancelled");
  await expect(answerAsk(app, card.id, { choice: 1, by: "member-b" })).rejects.toThrow("失效");
  expect(await lendsFor(ctx)).toEqual([]);
}, 6000);

it("发卡时批准后立即撤销令牌，迟到的处理不能挂载资料", async () => {
  const { app, ctx, args } = await fixture();
  app.events.on("event", async e => {
    if (e.type !== "ask" || e.status !== "pending") return;
    await answerAsk(app, e.id, { choice: 3, by: "member-b", deferEffects: true });
    await revokeToolToken(ctx.token!);
  });
  const result = await borrowProfile(ctx, args);
  expect(result).not.toContain("aad omem-browser open");
  await expect.poll(async () => (await listAsks(app, { status: "answered" })).find(a => a.handler === "browser-lend")?.result).toContain("没有借出");
  expect(await lendsFor(ctx)).toEqual([]);
  expect(await all(app.db, "select 1 from audit_events where action = 'browser.lend.start'")).toHaveLength(0);
}, 6000);

it("批准已经落库但借用尚未生效时撤销令牌，不等后续处理就结束等待", async () => {
  const { app, ctx, args, lendAsk } = await fixture();
  let reply: string | undefined;
  const waiting = borrowProfile(ctx, args).then(text => { reply = text; });
  const card = await lendAsk();
  // Wait until the tool has sent the card, then pause the answer between its commit and the lend handler.
  await expect.poll(async () => (await all<{ data: string }>(app.db, "select data from run_events where run_id = ?", ctx.runId))
    .some(row => JSON.parse(row.data).askId === card.id)).toBe(true);
  let paused = false, resume!: () => void;
  const hold = new Promise<void>(resolve => { resume = resolve; });
  app.events.on("outlet-close", async ask => {
    if (ask.id !== card.id || ask.status !== "answered") return;
    paused = true;
    await hold;
  });
  const answer = answerAsk(app, card.id, { choice: 1, by: "member-b" });
  try {
    await expect.poll(() => paused).toBe(true);
    expect(reply).toBeUndefined();
    await revokeToolToken(ctx.token!);
    await expect.poll(() => reply).toContain("没有借成");
    expect((await getAsk(app, card.id)).status).toBe("answered");
    expect(await lendsFor(ctx)).toEqual([]);
  } finally {
    resume();
    await Promise.all([answer, waiting]);
  }
  expect((await getAsk(app, card.id)).result).toContain("没有借出");
  expect(await all(app.db, "select 1 from audit_events where action = 'browser.lend.start'")).toHaveLength(0);
}, 6000);

it("主人收回资料会关掉这一次借用的写请求，仍在等批准的请求不能继续", async () => {
  const { app, ctx, borrow, gateAsk } = await fixture();
  await borrow(2);
  const result = httpGate(app, ctx, write("B-BROWSER"));
  const card = await gateAsk();
  await revokeLend(app, (await lendsFor(ctx))[0]!.id, "member-b");
  expect((await result).decision).toBe("deny");
  expect((await getAsk(app, card.id)).status).toBe("cancelled");
  await expect(answerAsk(app, card.id, { choice: 0, approved: true, by: "member-b" })).rejects.toThrow("失效");
}, 6000);

it("不同运行同时获得同一目录的许可，只激活一个令牌", async () => {
  const { app, ctx, runFor, args } = await fixture();
  const other = await runFor("run-c", "member-a");
  const results = [borrowProfile(ctx, args), borrowProfile(other, args)];
  const cards = async () => (await listAsks(app, { status: "pending" })).filter(a => a.handler === "browser-lend");
  await expect.poll(cards).toHaveLength(2);
  await Promise.all((await cards()).map(card => answerAsk(app, card.id, { by: "member-b", choice: 1 })));
  const messages = await Promise.all(results);
  expect(messages.filter(m => m.includes("aad omem-browser open"))).toHaveLength(1);
  expect(messages.filter(m => m.includes("没有借成"))).toHaveLength(1);
  const mounts = await Promise.all([lentMounts(app, ctx.token!), lentMounts(app, other.token!)]);
  expect(mounts.flat()).toHaveLength(1);
  expect(messages[mounts.findIndex(m => m.length)]).toContain(mounts.flat()[0]!.lend.alias);
});

it("逐条写审批刚记下同意，资料已收回时不再放行", async () => {
  const { app, ctx, borrow, gateAsk } = await fixture();
  await borrow(2);
  const first = httpGate(app, ctx, write("B-BROWSER"));
  const card = await gateAsk();
  const [lend] = await lendsFor(ctx);
  app.events.on("outlet-close", async a => {
    if (a.id === card.id && !lend!.ended) await revokeLend(app, lend!.id, "member-b");
  });
  await answerAsk(app, card.id, { approved: true, choice: 0, by: "member-b" });
  expect((await first).decision).toBe("deny");
  expect(await lentMounts(app, ctx.token!)).toEqual([]);
});

it("审批卡发给资料主人：四个选项，只有主人能回答，不借时说清楚，同一次运行不再发第二张", async () => {
  const { app, ctx, args, lendAsk } = await fixture();
  const thread = await createThread(app, { userId: "owner", title: "写个周报", key: "web#1", channel: "web", spaceId: "personal" });
  await run(app.db, "update runs set input = ? where id = 'run-a'", JSON.stringify({ conversationId: thread.id }));
  const pending = borrowProfile(ctx, args);
  const ask = await lendAsk();
  expect(ask.userId).toBe("member-b");
  expect(ask.options.map(o => o.label)).toEqual(["不借", "只读借出", "可写，写请求逐条问我", "可写，这次运行一律放行"]);
  expect(ask.question).toContain("小王想在一次运行里借用你的浏览器资料「work」");
  expect(ask.question).toContain("所在会话（标题）：写个周报");
  expect(ask.question).toContain("要去的网站：release.example.com");
  await expect(answerAsk(app, ask.id, { choice: 3, by: OWNER })).rejects.toThrow("只有资料的主人能回答");
  await expect(answerAsk(app, ask.id, { choice: 3, by: "member-a" })).rejects.toThrow("只有资料的主人能回答");
  await answerAsk(app, ask.id, { choice: 0, by: "member-b" });
  expect(await pending).toContain("小林没有借出「work」");
  expect(await lendsFor(ctx)).toEqual([]);
  expect(await borrowProfile(ctx, args)).toContain("没有借出");
  expect((await listAsks(app, { status: "pending" })).filter(a => a.handler === "browser-lend")).toEqual([]);
});

it("等不到回答先返回还在等，再调用接着等同一张卡；过期的卡答不了", async () => {
  const { app, ctx, args, lendAsk } = await fixture();
  setLendWaitForTests(30);
  expect(await borrowProfile(ctx, args)).toContain("还在等小林批准");
  const ask = await lendAsk();
  expect(await borrowProfile(ctx, args)).toContain("还在等小林批准");
  expect((await listAsks(app, { status: "pending" })).filter(a => a.handler === "browser-lend")).toHaveLength(1);
  await run(app.db, "update asks set context = json_set(context, '$.expiresAt', ?) where id = ?", new Date(Date.now() - 1000).toISOString(), ask.id);
  await expect(answerAsk(app, ask.id, { choice: 1, by: "member-b" })).rejects.toThrow("借用请求已过期");
});

it("借自己的、借不存在的、停用的人：不发卡", async () => {
  const { app, ctx, args } = await fixture();
  expect(await borrowProfile(ctx, { ...args, owner: "小王" })).toContain("是你自己的资料，不用借");
  expect(await borrowProfile(ctx, { ...args, profile: "nothing" })).toContain("没有叫「nothing」的浏览器资料");
  await updateUser(app, "member-b", { disabled: true });
  await expect(borrowProfile(ctx, args)).rejects.toThrow("已停用");
  expect(await listAsks(app, { status: "pending" })).toEqual([]);
});

it("同一份资料同一时间只给一个浏览器：借出中、主人那边开着，都借不了；借出中主人自己也打不开", async () => {
  const { app, runFor, borrow, args, lenderRoot } = await fixture();
  const { text } = await borrow(1);
  expect(text).toMatch(/aad omem-browser open 借-work-/);
  await createUser(app, { id: "member-c", name: "小周" });
  mkdirSync(join(app.home, "remote", "profiles", "@member-c"), { recursive: true });
  const other = await runFor("run-c", "member-c");
  expect(await borrowProfile(other, args)).toContain("正借给小王的一次运行");
  const lenderRun = await runFor("run-b", "member-b");
  expect(await refusedOpen(lenderRun, ["omem-browser", "open", "work"])).toContain("正借给小王的一次运行");
  expect(await refusedOpen(lenderRun, ["omem-browser", "open", "other"])).toBeNull();
  // A browser elsewhere holds the other profile.
  symlinkSync("another-host-4242", join(lenderRoot, "other", "SingletonLock"));
  expect(await borrowProfile(other, { ...args, profile: "other" })).toContain("现在借不了小林的「other」");
  void app;
});

it("只读借出：借来的浏览器里写请求一律拒绝，读请求放行；借用者自己的浏览器不受影响", async () => {
  const { app, ctx, borrow } = await fixture();
  await saveOperationRules(app, [{ id: "mine", revision: 1, enabled: true, action: "deny", scope: { members: ["member-a"] }, match: { kind: "http", host: "blocked.example.com" } }]);
  await borrow(1);
  const scope = await httpScope(app, ctx);
  expect(scope.watch).toContainEqual({ host: null, methods: null });
  const denied = await httpGate(app, ctx, write("B-BROWSER"));
  expect(denied).toMatchObject({ decision: "deny" });
  expect(denied.message).toContain("借来的资料是只读的");
  expect((await httpGate(app, ctx, { method: "GET", url: "https://release.example.com/list", session: "B-BROWSER" })).decision).toBe("allow");
  // The run's own browser: its writes go on, its own rule still holds.
  expect((await httpGate(app, ctx, write("A-BROWSER"))).decision).toBe("allow");
  expect((await httpGate(app, ctx, { method: "GET", url: "https://blocked.example.com/", session: "A-BROWSER" })).decision).toBe("deny");
  // The borrower's rule does not judge the lent browser.
  expect((await httpGate(app, ctx, { method: "GET", url: "https://blocked.example.com/", session: "B-BROWSER" })).decision).toBe("allow");
  expect(await all(app.db, "select 1 from audit_events where action = 'http.deny' and actor = 'member-b'")).toHaveLength(1);
});

it("写请求逐条问主人：卡发给主人，只有主人能批；选这次运行里一律放行后不再问", async () => {
  const { app, ctx, borrow, gateAsk } = await fixture();
  await borrow(2);
  const before = await httpScope(app, ctx);
  expect(before.watch).toContainEqual({ host: null, methods: null });
  const first = httpGate(app, ctx, write("B-BROWSER"));
  const card = await gateAsk();
  expect(card.userId).toBe("member-b");
  expect(card.options.map(o => o.label)).toEqual(["只这一次", "这次运行里一律放行"]);
  await expect(answerAsk(app, card.id, { approved: true, choice: 1, by: OWNER })).rejects.toThrow();
  await answerAsk(app, card.id, { approved: true, choice: 1, by: "member-b" });
  expect((await first).decision).toBe("allow");
  // A SQL JSON update may serialize the same approval with whitespace between keys and values.
  const [saved] = await all<{ context: string }>(app.db, "select context from asks where id=?", card.id);
  await run(app.db, "update asks set context=? where id=?", JSON.stringify(JSON.parse(saved.context), null, 2), card.id);
  const [left, right] = await Promise.all([httpScope(app, ctx), httpScope(app, ctx)]);
  expect(left.revision).not.toBe(before.revision);
  expect(right).toEqual(left);
  expect(left.watch).not.toContainEqual({ host: null, methods: null });
  expect(await all(app.db, "select 1 from audit_events where action='browser.lend.run-wide'")).toHaveLength(1);
  expect((await httpGate(app, ctx, write("B-BROWSER", "https://release.example.com/api/again"))).decision).toBe("allow");
  expect((await listAsks(app, { status: "pending" })).filter(a => a.handler === "command-gate")).toEqual([]);
  expect((await httpScope(app, ctx)).watch).not.toContainEqual({ host: null, methods: null });
  // The owner's own deny rule still holds.
  await saveOperationRules(app, [{ id: "theirs", revision: 1, enabled: true, action: "deny", scope: { members: ["member-b"] }, match: { kind: "http", host: "release.example.com", methods: ["DELETE"] } }]);
  expect((await httpGate(app, ctx, { method: "DELETE", url: "https://release.example.com/api/x", session: "B-BROWSER" })).decision).toBe("deny");
  expect((await httpGate(app, ctx, { method: "DELETE", url: "https://release.example.com/api/x", session: "A-BROWSER" })).decision).toBe("allow");
  expect((await all(app.db, "select 1 from audit_events where action = 'http.allow' and actor = 'member-b'")).length).toBeGreaterThanOrEqual(1);
});

it("可写一律放行：写请求直接发出、记审计；主人的拒绝规则照样生效", async () => {
  const { app, ctx, borrow } = await fixture();
  await saveOperationRules(app, [{ id: "theirs", revision: 1, enabled: true, action: "deny", scope: { members: ["member-b"] }, match: { kind: "http", host: "pay.example.com" } }]);
  await borrow(3);
  const scope = await httpScope(app, ctx);
  expect(scope.watch).not.toContainEqual({ host: null, methods: null });
  expect(scope.watch).toContainEqual({ host: "pay.example.com", methods: null });
  expect((await httpGate(app, ctx, write("B-BROWSER"))).decision).toBe("allow");
  expect((await httpGate(app, ctx, write("B-BROWSER", "https://pay.example.com/transfer"))).decision).toBe("deny");
  expect((await httpGate(app, ctx, write("A-BROWSER", "https://pay.example.com/transfer"))).decision).toBe("allow");
  expect(await all(app.db, "select 1 from audit_events where action = 'http.allow' and actor = 'member-b'")).toHaveLength(1);
});

it("运行结束收回：主人收到借了多久、写请求放行和拒绝各几次；令牌撤销同样收回", async () => {
  const { app, ctx, borrow, runFor } = await fixture();
  await borrow(1);
  await httpGate(app, ctx, write("B-BROWSER"));
  await run(app.db, "update runs set status = 'done' where id = 'run-a'");
  await app.emit({ type: "run", runId: "run-a", status: "done" });
  await expect.poll(() => all<{ title: string; body: string }>(app.db, "select title, body from notifications where user_id = 'member-b' and title like '借出结束%'")).toHaveLength(1);
  const [note] = await all<{ title: string; body: string }>(app.db, "select title, body from notifications where user_id = 'member-b' and title like '借出结束%'");
  expect(note!.title).toContain("借出结束");
  expect(note!.body).toContain("写请求放行 0 次、拒绝 1 次");
  expect(await lendsFor(ctx)).toEqual([]);
  expect(await all(app.db, "select 1 from audit_events where action = 'browser.lend.end'")).toHaveLength(1);
  const next = await runFor("run-d", "member-a");
  await borrow(3, next);
  expect(await lendsFor(next)).toHaveLength(1);
  await revokeToolToken(next.token!);
  expect(await lendsFor(next)).toEqual([]);
  await expect.poll(() => all(app.db, "select 1 from notifications where user_id = 'member-b' and title like '借出结束%'")).toHaveLength(2);
});

it("服务重启后未结束的借用一律作废：等着的卡关掉，借出中的告诉主人", async () => {
  const { app, ctx, borrow, args, lendAsk } = await fixture();
  const { ask } = await borrow(3);
  setLendWaitForTests(20);
  await borrowProfile({ ...ctx }, { ...args, profile: "other" });
  const waiting = await lendAsk();
  forgetLendsForTests();
  await voidLendsAfterRestart(app);
  expect((await getAsk(app, waiting.id)).status).toBe("cancelled");
  expect(JSON.parse((await all<{ context: string }>(app.db, "select context from asks where id = ?", ask.id))[0]!.context).endedAt).toBeTruthy();
  await expect.poll(async () => (await all<{ body: string }>(app.db, "select body from notifications where user_id = 'member-b'")).map(n => n.body).join()).toContain("omem 重启了");
});

it("确认不了请求来自哪个浏览器时不当成借用者自己的：借来的浏览器在运行，写请求等它说清楚", async () => {
  const { app, ctx, runFor, args, lenderRoot } = await fixture();
  // Left by an earlier browser: cleared when the lend starts, so it means nothing about the lent one.
  writeFileSync(join(lenderRoot, "work", "DevToolsActivePort"), "9\n/devtools/browser/OLD\n");
  const pending = borrowProfile(ctx, args);
  const ask = (await new Promise<Awaited<ReturnType<typeof listAsks>>[number]>(async ok => {
    for (;;) { const a = (await listAsks(app, { status: "pending" })).find(x => x.handler === "browser-lend"); if (a) return ok(a); await new Promise(r => setTimeout(r, 10)); }
  }));
  await answerAsk(app, ask.id, { choice: 1, by: "member-b" });
  await pending;
  expect((await httpGate(app, ctx, write("A-BROWSER"))).decision).toBe("allow");
  // The lent browser started (its port file is there) but would not say who it is: the request may be from it.
  writeFileSync(join(lenderRoot, "work", "DevToolsActivePort"), "9\n/devtools/browser/NEW\n");
  const held = await httpGate(app, ctx, write("A-BROWSER", "https://release.example.com/api/other"));
  expect(held).toMatchObject({ decision: "deny" });
  expect(held.message).toContain("确认不了这个请求来自哪个浏览器");
  expect((await httpGate(app, ctx, { method: "GET", url: "https://release.example.com/list", session: "A-BROWSER" })).decision).toBe("allow");
  // The owner's own run has 小林's profiles under its root already: no card, the executor would refuse the mount.
  const owner = await runFor("run-o", OWNER);
  expect(await borrowProfile(owner, args)).toContain("本来就能写的目录里");
});
