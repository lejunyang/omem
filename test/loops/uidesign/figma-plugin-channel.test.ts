import { afterEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { all, run } from "../../../src/core/db.ts";
import { createApiToken, createUser } from "../../../src/core/users.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { figmaPluginChannel } from "../../../src/loops/uidesign/figma-plugin/channel.ts";
import { PAIR_MISSES_PER_MINUTE } from "../../../src/loops/uidesign/figma-plugin/http.ts";
import { createPairingCode, listPairings, pairingForToken, redeemPairingCode, revokePairing } from "../../../src/loops/uidesign/figma-plugin/pairing.ts";
import { testApp, rested } from "../../helpers.ts";

afterEach(() => vi.useRealTimers());
const hello = (session = randomUUID(), fileName = "退款改造") => ({ session, fileKey: "FILEKEY1", fileName, page: { id: "0:1", name: "页面 1" }, version: "0.1.0" });

it("配对码只能用一次，十分钟过期，令牌只存哈希，作废后失效", async () => {
  const app = await testApp();
  const { code } = await createPairingCode(app, "owner", "我的电脑");
  expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  const r = await redeemPairingCode(app, code.toLowerCase().replace("-", " "));
  expect(r.token.startsWith("ofp_")).toBe(true);
  await expect(() => redeemPairingCode(app, code)).rejects.toThrow("用过");
  const rows = await all<{ token_hash: string; code_hash: string | null }>(app.db, "select token_hash, code_hash from uidesign_figma_plugins");
  expect(rows).toHaveLength(1);
  expect(rows[0].token_hash).not.toContain(r.token);
  expect(rows[0].code_hash).toBeNull();
  expect(await pairingForToken(app, r.token)).toEqual({ pairingId: r.pairingId, userId: "owner" });
  expect((await listPairings(app, "owner")).map((p) => p.label)).toEqual(["我的电脑"]);
  // Another person cannot revoke it.
  await createUser(app, { name: "小王", id: "wang" });
  await expect(() => revokePairing(app, "wang", r.pairingId)).rejects.toThrow("没有这个配对");
  await revokePairing(app, "owner", r.pairingId);
  expect(await pairingForToken(app, r.token)).toBeNull();
  expect(await listPairings(app, "owner")).toEqual([]);

  vi.useFakeTimers({ now: Date.now() });
  const late = await createPairingCode(app, "owner");
  vi.setSystemTime(Date.now() + 11 * 60_000);
  await expect(() => redeemPairingCode(app, late.code)).rejects.toThrow("过期");
});

it("任务只发给配对的那个人的插件，结果只有收到任务的插件能交", async () => {
  const app = await testApp();
  await createUser(app, { name: "小王", id: "wang" });
  const ch = figmaPluginChannel(app);
  const mine = { pairingId: "p-owner", userId: "owner" }, his = { pairingId: "p-wang", userId: "wang" };
  const s1 = randomUUID(), s2 = randomUUID();
  ch.hello(mine, hello(s1));
  ch.hello(his, hello(s2, "小王的稿子"));
  const pending = ch.send({ userId: "owner", runId: null, kind: "selection", args: {}, title: "读选中", timeoutMs: 10_000 });
  await rested();
  // His plugin does not get my task.
  vi.useFakeTimers();
  const hisPoll = ch.poll(his, s2);
  await vi.advanceTimersByTimeAsync(25_000);
  expect((await hisPoll).tasks).toEqual([]);
  vi.useRealTimers();
  const { tasks } = await ch.poll(mine, s1);
  expect(tasks).toHaveLength(1);
  const task = tasks[0] as { taskId: string; kind: string };
  expect(task.kind).toBe("selection");
  expect(() => ch.result(his, task.taskId, { ok: true })).toThrow("已失效");
  ch.result(mine, task.taskId, { ok: true, result: { nodes: [] } });
  expect(await pending).toEqual({ ok: true, result: { nodes: [] } });
});

it("插件没开着时立刻说明，开着但不回音时超时并通知插件丢弃", async () => {
  const app = await testApp();
  const ch = figmaPluginChannel(app);
  const at = Date.now();
  expect(await ch.send({ userId: "owner", runId: null, kind: "selection", args: {}, title: "读选中", timeoutMs: 60_000 })).toMatchObject({ ok: false, error: expect.stringContaining("Figma 插件没开着") });
  expect(Date.now() - at).toBeLessThan(1000);
  vi.useFakeTimers();
  const who = { pairingId: "p1", userId: "owner" }, s = randomUUID();
  ch.hello(who, hello(s));
  const pending = ch.send({ userId: "owner", runId: null, kind: "draw", args: {}, title: "画", timeoutMs: 5_000 });
  const { tasks } = await ch.poll(who, s);
  expect(tasks).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await pending).toMatchObject({ ok: false, error: expect.stringContaining("没有执行") });
  expect((await ch.poll(who, s)).tasks).toEqual([{ kind: "cancel", taskId: (tasks[0] as { taskId: string }).taskId }]);
  // Gone for a minute: closed.
  await vi.advanceTimersByTimeAsync(61_000);
  expect(ch.open("owner")).toEqual([]);
});

it("运行结束时取消它的任务", async () => {
  const app = await testApp();
  const ch = figmaPluginChannel(app);
  const who = { pairingId: "p1", userId: "owner" }, s = randomUUID();
  ch.hello(who, hello(s));
  const pending = ch.send({ userId: "owner", runId: "r1", kind: "annotate", args: {}, title: "标注", timeoutMs: 60_000 });
  await app.emit({ type: "run", runId: "r1", status: "cancelled" } as never);
  expect(await pending).toMatchObject({ ok: false });
});

it("通道接口只认插件令牌：不认本机来源、登录会话和 API 令牌，跨域头只在这几个接口上", async () => {
  const app = await testApp();
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const session = randomUUID();
    const call = (url: string, init: { method?: "GET" | "POST" | "OPTIONS"; token?: string; payload?: unknown; cookie?: string } = {}) => server.inject({
      method: init.method ?? "POST", url, payload: init.payload as never,
      headers: { origin: "null", ...(init.token ? { authorization: `Bearer ${init.token}` } : {}), ...(init.cookie ? { cookie: init.cookie } : {}) },
    });
    // No token, from this machine: refused (the plugin channel never trusts the local address or a cookie).
    const bare = await call("/api/uidesign/figma-plugin/hello", { payload: hello(session), cookie: "omem_sid=whatever" });
    expect(bare.statusCode).toBe(401);
    expect(bare.headers["access-control-allow-origin"]).toBe("*");
    expect((await call("/api/uidesign/figma-plugin/hello", { payload: hello(session), token: await createApiToken(app, "owner") })).statusCode).toBe(401);
    const pre = await call("/api/uidesign/figma-plugin/poll", { method: "OPTIONS" });
    expect(pre.statusCode).toBe(204);
    expect(pre.headers["access-control-allow-headers"]).toContain("authorization");

    // The account page makes a code (as a logged-in person); the plugin trades it.
    const owner = await createApiToken(app, "owner");
    const made = await server.inject({ method: "POST", url: "/api/uidesign/figma-plugin/codes", payload: {}, headers: { authorization: `Bearer ${owner}` } });
    expect(made.statusCode).toBe(200);
    expect(made.headers["access-control-allow-origin"]).toBeUndefined();
    const paired = await call("/api/uidesign/figma-plugin/pair", { payload: { code: made.json().code } });
    expect(paired.statusCode).toBe(200);
    const token = paired.json().token as string;
    expect((await call("/api/uidesign/figma-plugin/hello", { payload: hello(session), token })).statusCode).toBe(200);
    const polled = server.inject({ method: "GET", url: `/api/uidesign/figma-plugin/poll?session=${session}`, headers: { authorization: `Bearer ${token}` } });
    const task = figmaPluginChannel(app).send({ userId: "owner", runId: null, kind: "selection", args: {}, title: "读选中", timeoutMs: 10_000 });
    const got = (await polled).json().tasks[0];
    expect(got.kind).toBe("selection");
    expect((await call("/api/uidesign/figma-plugin/result", { payload: { taskId: got.taskId, ok: true, result: { a: 1 } }, token })).statusCode).toBe(200);
    expect(await task).toEqual({ ok: true, result: { a: 1 } });

    // A member pairs their own; the list is per person.
    await createUser(app, { name: "小王", id: "wang" });
    const wang = await createApiToken(app, "wang");
    const list = (t: string) => server.inject({ method: "GET", url: "/api/uidesign/figma-plugin/pairings", headers: { authorization: `Bearer ${t}` } });
    expect((await server.inject({ method: "POST", url: "/api/uidesign/figma-plugin/codes", payload: {}, headers: { authorization: `Bearer ${wang}` } })).statusCode).toBe(200);
    expect((await list(wang)).json().pairings).toEqual([]);
    const mine = (await list(owner)).json().pairings;
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ fileName: "退款改造", open: [{ fileName: "退款改造", page: "页面 1" }] });
    expect((await server.inject({ method: "DELETE", url: `/api/uidesign/figma-plugin/pairings/${mine[0].id}`, headers: { authorization: `Bearer ${wang}` } })).statusCode).toBe(404);
    expect((await server.inject({ method: "DELETE", url: `/api/uidesign/figma-plugin/pairings/${mine[0].id}`, headers: { authorization: `Bearer ${owner}` } })).statusCode).toBe(200);
    expect((await call("/api/uidesign/figma-plugin/hello", { payload: hello(session), token })).statusCode).toBe(401);
    // Other API routes answer no CORS.
    expect((await server.inject({ method: "GET", url: "/api/uidesign/stats", headers: { origin: "null", authorization: `Bearer ${owner}` } })).headers["access-control-allow-origin"]).toBeUndefined();

    // Wrong codes are counted across everyone: after the limit even a right code waits a minute.
    for (let i = 0; i < PAIR_MISSES_PER_MINUTE; i++) expect((await call("/api/uidesign/figma-plugin/pair", { payload: { code: "ZZZZ-ZZZZ" } })).statusCode).toBe(401);
    const good = await server.inject({ method: "POST", url: "/api/uidesign/figma-plugin/codes", payload: {}, headers: { authorization: `Bearer ${owner}` } });
    const held = await call("/api/uidesign/figma-plugin/pair", { payload: { code: good.json().code } });
    expect(held.statusCode).toBe(429);
    expect(held.headers["access-control-allow-origin"]).toBe("*");
  } finally { await server.close(); }
});

it("停用的人的插件令牌失效", async () => {
  const app = await testApp();
  await createUser(app, { name: "小林", id: "lin" });
  const { code } = await createPairingCode(app, "lin");
  const { token } = await redeemPairingCode(app, code);
  expect((await pairingForToken(app, token))?.userId).toBe("lin");
  await run(app.db, "update users set disabled_at = ? where id = 'lin'", new Date().toISOString());
  expect(await pairingForToken(app, token)).toBeNull();
});
