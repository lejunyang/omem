import { afterAll, afterEach, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import * as util from "../../../../src/core/util.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, removeMember } from "../../../../src/core/users.ts";
import { materialIntake } from "../../../../src/kernel/identity/capture/arriving.ts";
import { GrantRejected, loginProvider, setAuthFetchForTests } from "../../../../src/kernel/identity/connections/providers.ts";
import { closeVault, connectionSecrets, deleteConnection, expireAccessToken, findConnection, replaceTokens, storeConnection } from "../../../../src/kernel/identity/vault.ts";
import { addWatch, listWatches, removeWatch, syncWatches } from "../../../../src/kernel/modules/plugins/catalog/platforms.ts";
import { loadPlugins, setPluginEnabled } from "../../../../src/kernel/modules/plugins/registry.ts";
import { openHome, testApp } from "../../../helpers.ts";

let app: App;
const mail = "connect-google-mail", calendar = "connect-google-calendar";
const account = (provider: string, accountId = "default", token = "first") =>
  storeConnection(app, { userId: "ann", provider, accountId, accountName: "同名", scopes: [], accessToken: token, refreshToken: "renew", expiresIn: 3600 });
const watch = (provider: string, target = provider === mail ? "in:inbox" : "primary") =>
  addWatch(app, "ann", { provider, target, kind: provider === mail ? "query" : "calendar", spaceId: "personal-ann" });
const sync = (id: string) => syncWatches(app, { id });
const cursor = async (id: string) => (await one<{ cursor: string | null }>(app.db, "select cursor from platform_watches where id = ?", id))!.cursor;
const calls: { url: URL; auth: string | null }[] = [];
const details: string[] = [];
const updated = new Date(Date.now() - 86400_000).toISOString();
const detail = (id: string, gmail: boolean) => Response.json(gmail
  ? { id, messages: [{ internalDate: String(Date.parse(updated)), payload: { mimeType: "text/plain", body: { data: Buffer.from(id).toString("base64url") } } }] }
  : { id, summary: id, start: { dateTime: updated }, end: { dateTime: updated }, updated });
let route: (url: URL, id?: string) => Response | Promise<Response>;
const pages = () => calls.filter(c => c.url.searchParams.has("maxResults")).map(c => c.url.searchParams);

// 共用一个暂停点。同步提前结束要立刻失败，断言失败也会让被阻塞的请求退出。
function pause() {
  let start!: () => void, release!: () => void;
  const waiting = new Promise<void>(resolve => { start = resolve; });
  const stopped = new Promise<void>(resolve => { release = resolve; });
  onTestFinished(() => release());
  return {
    hold() { start(); return stopped; },
    until(task: Promise<unknown>) {
      return Promise.race([waiting, task.then(() => { throw new Error("还没发请求就结束了同步"); })]);
    },
    release,
  };
}

function mockRefresh() {
  const provider = loginProvider(mail)!;
  const original = provider.refresh!;
  const mock = vi.fn<typeof original>();
  provider.refresh = mock;
  onTestFinished(() => { provider.refresh = original; });
  return mock;
}

beforeAll(async () => {
  app = await testApp();
  await loadPlugins(app, undefined, m => ["google", "connect"].includes(m.id));
  await createUser(app, { id: "ann", name: "小安" });
  setAuthFetchForTests(async (input, init) => {
    const url = new URL(String(input));
    calls.push({ url, auth: new Headers(init?.headers).get("authorization") });
    const id = url.searchParams.has("maxResults") ? undefined : decodeURIComponent(url.pathname.split("/").at(-1)!);
    if (id) details.push(id);
    return route(url, id);
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  calls.length = details.length = 0;
  for (const w of await listWatches(app, "ann")) await removeWatch(app, "ann", w.id);
});
afterAll(() => {
  setAuthFetchForTests(null);
  closeVault(app.home);
  app.db.close();
});

it.each([
  [mail, 300, 3], [mail, 301, 3], [calendar, 1000, 4], [calendar, 1001, 4],
] as const)("%s 同一秒变化 %i 项，逐轮补齐且没有重复读取", async (provider, count, budget) => {
  await account(provider);
  const { id } = await watch(provider);
  const gmail = provider === mail;
  const rows = Array.from({ length: count }, (_, i) => ({ id: "doc" + i, historyId: "1", updated }));
  const positions: number[] = [];
  const token = (n: number) => "next+?&=" + n;
  route = (url, item) => {
    if (item) return detail(item, gmail);
    const q = url.searchParams, page = q.get("pageToken");
    const start = page ? Number(page.slice("next+?&=".length)) : 0;
    if (page && page !== token(start)) return new Response("令牌没有原样传回", { status: 400 });
    positions.push(start);
    const end = start + Number(q.get("maxResults"));
    return Response.json({ [gmail ? "threads" : "items"]: rows.slice(start, end), nextPageToken: end < count ? token(end) : undefined });
  };
  // 大批量只替换材料落库，仍走实际订阅、鉴权、读取和进度持久化。下面的失败重试用真实材料库。
  const saved: string[] = [];
  vi.spyOn(materialIntake(), "bringIn").mockImplementation(async (_, doc) => {
    saved.push(doc.uri);
    return { id: doc.uri, status: "created" };
  });
  for (let n = 0; n < Math.ceil(count / 50); n++) {
    const start = details.length, before = pages().length;
    expect(await sync(id)).toMatchObject({ failed: 0 });
    expect(details.length - start).toBeLessThanOrEqual(50);
    expect(pages().length - before).toBeLessThanOrEqual(budget);
    if (n === 0 && count === 1001) {
      // 令牌、尚未读取的 ID 和时间范围必须来自持久记录。
      await setPluginEnabled(app, "google", false);
      closeVault(app.home);
      app.db.close();
      app = await openHome(app.home);
      await loadPlugins(app, undefined, m => m.id === "google");
      await setPluginEnabled(app, "google", true);
    }
  }
  expect(details.slice().sort()).toEqual(rows.map(r => r.id).sort());
  expect(new Set(saved).size).toBe(count);
  expect(positions).toEqual(Array.from({ length: Math.ceil(count / (gmail ? 100 : 250)) }, (_, i) => i * (gmail ? 100 : 250)));
  const queries = pages().map(params => { const q = new URLSearchParams(params); q.delete("pageToken"); return q.toString(); });
  expect(new Set(queries).size).toBe(1);
  expect(await cursor(id)).not.toContain("next+?&=");
});

const positions = () => pages().map(q => q.get("pageToken"));
const point = (id: string, value: string) => run(app.db, "update platform_watches set cursor = ? where id = ?", value, id);
const savedIds = async (prefix: string) => (await all<{ uri: string }>(app.db,
  "select uri from sources where space_id = ? and uri like ? order by uri", "personal-ann", prefix + "%")).map(r => r.uri.slice(prefix.length));

it.each([[mail, 3], [calendar, 4]] as const)("%s 空页、限流和详情失败都不跳过续页，令牌过期只重读原范围", async (provider, budget) => {
  await account(provider);
  const { id } = await watch(provider);
  const gmail = provider === mail, key = gmail ? "threads" : "items";
  const prefix = gmail ? "google-mail:thread/retry" : "google-calendar:event/primary/retry";
  const clock = Date.now();
  const now = vi.spyOn(Date, "now").mockReturnValue(clock);
  const first = Array.from({ length: budget }, (_, n) => n ? "opaque+" + n : null);
  const expired = "opaque+" + budget;
  let mode = "initial";
  route = (url, item) => {
    if (item) return item === "retry3" && mode === "detail" ? new Response("sensitive-detail", { status: 503 }) : detail(item, gmail);
    const token = url.searchParams.get("pageToken");
    if (token === expired) {
      if (mode === "busy") return new Response("please wait " + token, { status: 429 });
      return new Response("invalid pageToken " + token, { status: gmail ? 400 : 410 });
    }
    if (mode === "initial") return Response.json({
      [key]: token ? [] : [{ id: "retry1", updated }], nextPageToken: "opaque+" + (first.indexOf(token) + 1),
    });
    return Response.json({ [key]: ["retry1", "retry2", "retry2", "retry3"].map(id => ({ id, updated })) });
  };
  expect(await sync(id)).toMatchObject({ saved: 1, failed: 0 });
  const kept = (await cursor(id))!;
  expect(positions()).toEqual(first);
  const original = pages()[0].toString();
  expect(JSON.stringify(await listWatches(app, "ann"))).not.toContain(expired);
  now.mockReturnValue(clock + 5000);
  mode = "busy";
  expect(await sync(id)).toMatchObject({ failed: 1 });
  expect(positions().at(-1)).toBe(expired);
  expect(await cursor(id)).toBe(kept);
  const error = (await listWatches(app, "ann"))[0].lastError;
  expect(error).toContain("429");
  expect(error).not.toContain(expired);
  mode = "detail";
  expect(await sync(id)).toMatchObject({ failed: 1 });
  expect(await cursor(id)).toBe(kept);
  expect((await listWatches(app, "ann"))[0].lastError).not.toContain("sensitive-detail");
  expect(positions().slice(-2)).toEqual([expired, null]);
  expect(pages().at(-1)!.toString()).toBe(original);
  mode = "again";
  expect(await sync(id)).toMatchObject({ saved: 1, failed: 0 });
  expect(await savedIds(prefix)).toEqual(["1", "2", "3"]);
  expect(details).toEqual(["retry1", "retry2", "retry3", "retry2", "retry3"]);
  expect((await listWatches(app, "ann"))[0].lastError).toBeNull();
});

it("空页仍有下一页，先用完本轮请求预算，同名的两条规则各自续页", async () => {
  await account(mail);
  const a = await watch(mail, "label:one"), b = await watch(mail, "label:two");
  route = (url, item) => {
    if (item) return detail(item, true);
    const q = url.searchParams, tag = q.get("q")!.includes("label:one") ? "a" : "b";
    const start = Number(q.get("pageToken")?.slice(1) ?? "0");
    return start < 8 ? Response.json({ nextPageToken: tag + (start + 1) }) : Response.json({ threads: [{ id: tag }] });
  };
  await sync(a.id);
  expect(positions()).toEqual([null, "a1", "a2"]);
  // 把上个查询的进度误放进另一个订阅也不能复用页令牌。
  await point(b.id, (await cursor(a.id))!);
  await sync(b.id);
  expect(positions().slice(-3)).toEqual([null, "b1", "b2"]);
  const renamed = await addWatch(app, "ann", { ...a, title: "新标题" });
  expect(renamed.id).toBe(a.id);
  await sync(a.id);
  expect(positions().slice(-3)).toEqual(["a3", "a4", "a5"]);
  expect(await sync(a.id)).toMatchObject({ saved: 1, failed: 0 });
  expect(positions().slice(-3)).toEqual(["a6", "a7", "a8"]);
  expect(details).toEqual(["a"]);
});

it.each([["default", "default"], ["account-one", "account-two"]])("更新令牌保留进度，重连同名账号 %s → %s 不再使用旧页号", async (before, after) => {
  const c = await account(mail, before);
  const { id } = await watch(mail);
  route = url => Response.json({ nextPageToken: String(Number(url.searchParams.get("pageToken") ?? "0") + 1) });
  await sync(id);
  await replaceTokens(app, c.id, { accessToken: "refreshed", expiresIn: 3600 });
  expect(await connectionSecrets(app, c.id)).toEqual({ accessToken: "refreshed", refreshToken: "renew" });
  expect(await sync(id)).toMatchObject({ failed: 0 });
  expect(positions()).toEqual([null, "1", "2", "3", "4", "5"]);
  expect(calls.at(-1)?.auth).toBe("Bearer refreshed");
  const other = await account(mail, after, "different");
  expect(other.id).toBe(c.id);
  expect(await sync(id)).toMatchObject({ failed: 0 });
  expect(positions().slice(-3)).toEqual([null, "1", "2"]);
  const value = (await cursor(id))!;
  for (const field of ["同名", before, after, "different", "refreshed", "renew", c.id]) expect(value).not.toContain(field);
  await deleteConnection(app, c.id);
  const n = calls.length;
  expect(await sync(id)).toMatchObject({ failed: 1 });
  expect(calls).toHaveLength(n);
  expect(await cursor(id)).toBe(value);
  await account(mail, after, "again");
  await sync(id);
  expect(positions().slice(-3)).toEqual([null, "1", "2"]);
});

it.each(["list", "detail", "error"])("等待 %s 期间换号，旧请求不能续页、保存材料或写回错误", async phase => {
  await account(mail);
  const { id } = await watch(mail);
  const gate = pause();
  route = async (_, item) => {
    if (!item && phase === "detail") return Response.json({ threads: [{ id: "obsolete" }] });
    if (calls.length > (phase === "detail" ? 2 : 1)) return new Response("", { status: 503 });
    await gate.hold();
    if (phase === "error") return new Response("", { status: 503 });
    return item ? detail(item, true) : Response.json({ threads: [{ id: "obsolete" }], nextPageToken: "private" });
  };
  const old = sync(id);
  await gate.until(old);
  const start = await cursor(id);
  try {
    expect(await syncWatches(app, { force: true })).toMatchObject({ watches: 0 });
    await account(mail, "default", "new");
  } finally { gate.release(); }
  expect(await old).toMatchObject({ failed: 0, saved: 0 });
  expect(calls.every(c => c.auth === "Bearer first")).toBe(true);
  expect(await cursor(id)).toBe(start);
  expect((await listWatches(app, "ann"))[0]).toMatchObject({ lastRunAt: null, lastError: null });
  expect(await savedIds("google-mail:thread/obsolete")).toEqual([]);
});

it("旧游标沿用毫秒精度，兼容宿主旧版未读完的同秒分组", async () => {
  await account(calendar);
  const { id } = await watch(calendar);
  const before = "2026-01-01T00:00:00Z", later = "2026-01-01T00:00:00.999Z";
  await point(id, before);
  route = (_, item) => item ? detail(item, false) : Response.json({ items: [{ id: "ms", updated: later }] });
  expect(await sync(id)).toMatchObject({ saved: 1, failed: 0 });
  expect(Date.parse(pages()[0].get("updatedMin")!)).toBeLessThanOrEqual(Date.parse(before));
  await point(id, 'omem:watch:partial:' + JSON.stringify({ from: null, at: before, seen: ["event/primary/ms"] }));
  route = (_, item) => item ? detail(item, false) : Response.json({ items: [{ id: "rest", updated: before }] });
  expect(await sync(id)).toMatchObject({ saved: 1, failed: 0 });
  expect(pages().at(-1)?.has("timeMin")).toBe(true);
  await account(mail);
  const gmail = await watch(mail);
  await point(gmail.id, "1700000000");
  route = () => Response.json({ threads: [] });
  await sync(gmail.id);
  expect(pages().at(-1)?.get("q")).toContain("after:1699999999");
});

it.each([
  ["default", "default", true], ["default", "default", false],
  ["first-id", "other-id", true], ["first-id", "other-id", false],
] as const)("旧授权 %s 刷新期间换成 %s，成功=%s 都不能改动新账号", async (old, next, ok) => {
  const c = await account(mail, old);
  await expireAccessToken(app, c.id);
  const { id } = await watch(mail);
  const gate = pause();
  mockRefresh().mockImplementation(async () => {
    await gate.hold();
    if (!ok) throw new GrantRejected("旧授权已撤回");
    return { accessToken: "obsolete", refreshToken: "obsolete-renew", expiresIn: 3600 };
  });
  route = () => Response.json({ threads: [] });
  const oldSync = sync(id);
  await gate.until(oldSync);
  try { await account(mail, next, "current"); }
  finally { gate.release(); }
  expect(await oldSync).toMatchObject({ saved: 0, failed: 0 });
  expect(calls).toEqual([]);
  expect(await findConnection(app, "ann", mail)).toMatchObject({ accountId: next, status: "active" });
  expect(await connectionSecrets(app, c.id)).toEqual({ accessToken: "current", refreshToken: "renew" });
  expect(await sync(id)).toMatchObject({ failed: 0 });
  expect(calls.map(c => c.auth)).toEqual(["Bearer current"]);
});

it.each([mail, calendar])("%s 已经删掉的详情不阻塞后续项，权限错误仍失败重试", async provider => {
  await account(provider);
  const { id } = await watch(provider);
  const gmail = provider === mail;
  const rows = Array.from({ length: 52 }, (_, i) => ({ id: "removed" + i, updated }));
  let code = 403;
  route = (_, item) => {
    if (!item) return Response.json({ [gmail ? "threads" : "items"]: rows });
    if (item === "removed50") return Response.json({ error: { code, message: code === 404 ? "Not Found" : "Forbidden" } }, { status: code });
    return detail(item, gmail);
  };
  vi.spyOn(materialIntake(), "bringIn").mockImplementation(async (_, doc) => ({ id: doc.uri, status: "created" }));
  expect(await sync(id)).toMatchObject({ saved: 50, failed: 0 });
  const kept = await cursor(id);
  expect(await sync(id)).toMatchObject({ failed: 1 });
  expect(await cursor(id)).toBe(kept);
  code = 404;
  expect(await sync(id)).toMatchObject({ saved: 1, failed: 0 });
  expect(details.at(-1)).toBe("removed51");
});

it("待采集的正文仍按空间权限读取，换号后不用上一次保存的编号", async () => {
  await account(mail);
  await createSpace(app, { id: "shared", name: "项目 A", kind: "project" });
  await addMember(app, "shared", "ann", "editor");
  const { id } = await addWatch(app, "ann", { provider: mail, kind: "query", target: "in:archive", spaceId: "shared" });
  route = (_, item) => item ? detail(item, true) : Response.json({ threads: Array.from({ length: 51 }, (_, i) => ({ id: "archive" + i })) });
  vi.spyOn(materialIntake(), "bringIn").mockImplementation(async (_, doc) => ({ id: doc.uri, status: "created" }));
  expect(await sync(id)).toMatchObject({ saved: 50 });
  const kept = await cursor(id);
  calls.length = 0;
  await removeMember(app, "shared", "ann");
  expect(await sync(id)).toMatchObject({ failed: 1 });
  expect(calls).toHaveLength(0);
  expect(await cursor(id)).toBe(kept);
  await addMember(app, "shared", "ann", "editor");
  await account(mail, "default", "another");
  route = (_, item) => item ? detail(item, true) : Response.json({ threads: [{ id: "current" }] });
  expect(await sync(id)).toMatchObject({ failed: 0, saved: 1 });
  expect(details.at(-1)).toBe("current");
  expect(details).not.toContain("archive50");
});

it("跨轮循环的页令牌会报错，不能一直读空页", async () => {
  await account(mail);
  const { id } = await watch(mail);
  const sequence = ["p1", "p2", "p3", "p4", "p1"];
  route = () => Response.json({ nextPageToken: sequence.shift() });
  expect(await sync(id)).toMatchObject({ failed: 0 });
  const kept = await cursor(id);
  expect(await sync(id)).toMatchObject({ failed: 1 });
  expect(await cursor(id)).toBe(kept);
  expect(positions()).toEqual([null, "p1", "p2", "p3", "p4"]);
});

it.each([mail, calendar])("%s 第一次同步就失败也保留当时的范围，重试能收下即将超出范围的项目", async provider => {
  await account(provider);
  const { id } = await watch(provider);
  const gmail = provider === mail, n = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(n);
  const edge = n - 30 * 86400_000 + 60_000;
  let success = false;
  route = (url, item) => {
    if (item) return detail(item, gmail);
    const q = url.searchParams;
    if (q.has("pageToken")) return success ? Response.json({}) : new Response("", { status: 429 });
    const min = gmail ? Number(q.get("q")?.match(/after:(\d+)/)?.[1]) * 1000 : Date.parse(q.get("timeMin")!);
    const row = { id: "edge", updated: new Date(edge).toISOString() };
    return Response.json({ [gmail ? "threads" : "items"]: min < edge ? [row] : [], nextPageToken: "next" });
  };
  expect(await sync(id)).toMatchObject({ failed: 1 });
  expect(details).toHaveLength(0);
  expect(await cursor(id)).not.toContain("next");
  clock.mockReturnValue(n + 300_000);
  success = true;
  expect(await sync(id)).toMatchObject({ saved: 1, failed: 0 });
  expect(details).toEqual(["edge"]);
  expect(pages()[2].toString()).toBe(pages()[0].toString());
});

it("同一授权确实过期时当轮显示错误，不能按换号处理", async () => {
  const c = await account(mail);
  await expireAccessToken(app, c.id);
  const { id } = await watch(mail);
  mockRefresh().mockRejectedValue(new GrantRejected("需要重新授权"));
  expect(await sync(id)).toMatchObject({ failed: 1 });
  expect((await listWatches(app, "ann"))[0].lastError).toContain("重新授权");
  expect(calls).toHaveLength(0);
});

it("重读原范围后同一页令牌仍失效，停止尝试并记下原因", async () => {
  await account(mail);
  const { id } = await watch(mail);
  route = url => {
    const pos = Number(url.searchParams.get("pageToken") ?? "0");
    return pos === 3 ? new Response("Invalid page token", { status: 400 }) : Response.json({ nextPageToken: String(pos + 1) });
  };
  expect(await sync(id)).toMatchObject({ failed: 0 });
  expect(await sync(id)).toMatchObject({ failed: 0 });
  const retry = await cursor(id);
  expect(await sync(id)).toMatchObject({ failed: 1 });
  expect(await cursor(id)).toBe(retry);
  expect((await listWatches(app, "ann"))[0].lastError).toContain("反复失效");
  expect(positions()).toEqual([null, "1", "2", "3", null, "1", "2", "3"]);
});

it.each([mail, calendar])("%s 相邻窗口边界的重复项跳过，新到达或版本改变的仍要读", async provider => {
  await account(provider);
  const { id } = await watch(provider);
  const gmail = provider === mail;
  const start = Math.floor(Date.now() / 1000) * 1000, clock = vi.spyOn(Date, "now").mockReturnValue(start);
  let second = false;
  route = (_, item) => {
    if (item) return detail(item, gmail);
    const list = ["same", "changed", ...(second ? ["new"] : [])].map(id => {
      const changed = second && id === "changed";
      return { id, historyId: changed ? "9" : "8", updated: new Date(changed ? start + 1 : start).toISOString() };
    });
    return Response.json({ [gmail ? "threads" : "items"]: list });
  };
  expect(await sync(id)).toMatchObject({ failed: 0 });
  clock.mockReturnValue(start + 5000);
  second = true;
  expect(await sync(id)).toMatchObject({ failed: 0 });
  expect(details).toEqual(["same", "changed", "changed", "new"]);
});

it("等待列表期间取消订阅，不再发下一页请求", async () => {
  await account(calendar);
  const { id } = await watch(calendar);
  const gate = pause();
  route = async url => {
    if (url.searchParams.has("pageToken")) return Response.json({});
    await gate.hold();
    return Response.json({ nextPageToken: "next" });
  };
  const old = sync(id);
  await gate.until(old);
  try { await removeWatch(app, "ann", id); }
  finally { gate.release(); }
  expect(await old).toMatchObject({ failed: 0, saved: 0 });
  expect(calls).toHaveLength(1);
});

it("全量任务在上一条订阅等待时，手动同步已经读完的下一条不会重复采集", async () => {
  await account(mail);
  const a = await watch(mail, "label:a"), b = await watch(mail, "label:b");
  const gate = pause();
  route = async (url, item) => {
    if (!item) {
      const key = url.searchParams.get("q")!.includes("label:a") ? "a" : "b";
      return Response.json({ threads: Array.from({ length: 51 }, (_, n) => ({ id: key + n })) });
    }
    if (item === "a50") await gate.hold();
    return detail(item, true);
  };
  vi.spyOn(materialIntake(), "bringIn").mockImplementation(async (_, doc) => ({ id: doc.uri, status: "created" }));
  await sync(a.id);
  await sync(b.id);
  await run(app.db, "update platform_watches set last_run_at = ? where id = ?", "2026-01-01T00:00:00Z", a.id);
  details.length = 0;
  const scheduled = syncWatches(app, { force: true });
  await gate.until(scheduled);
  try { await sync(b.id); }
  finally { gate.release(); }
  expect(await scheduled).toMatchObject({ failed: 0 });
  expect(details).toEqual(["a50", "b50"]);
});

it("升级前没有分页标记的授权能用，普通刷新继续读取，重连后重新开始", async () => {
  // 模拟旧版加密记录。JSON 序列化会省掉尚未引入的标记。
  const generate = util.newId;
  const old = vi.spyOn(util, "newId").mockImplementation(prefix => prefix === "wg" ? undefined! : generate(prefix));
  const connection = await account(mail);
  old.mockRestore();
  const { id } = await watch(mail);
  route = url => Response.json({ nextPageToken: String(Number(url.searchParams.get("pageToken") ?? "0") + 1) });
  await sync(id);
  await replaceTokens(app, connection.id, { accessToken: "fresh" });
  await sync(id);
  await account(mail);
  await sync(id);
  expect(positions()).toEqual([null, "1", "2", "3", "4", "5", null, "1", "2"]);
});

it.each([mail, calendar])("%s 列表和正文损坏都保留原范围，也不回显响应中的隐私信息", async provider => {
  await account(provider);
  const { id } = await watch(provider);
  const key = provider === mail ? "threads" : "items", wrong = provider === mail ? "items" : "threads";
  let start: string | null = null;
  for (const bad of [
    () => { throw new Error("private-marker"); },
    () => new Response("private-marker"),
    () => Response.json({ error: { message: "private-marker" } }),
    () => Response.json({ [wrong]: [] }),
    () => Response.json({ [key]: [], [wrong]: [{ id: "unexpected", updated }] }),
  ]) {
    route = bad;
    expect(await sync(id)).toMatchObject({ failed: 1 });
    start ??= await cursor(id);
    expect(await cursor(id)).toBe(start);
    expect.soft((await listWatches(app, "ann"))[0].lastError).not.toContain("private-marker");
  }
  route = (_, item) => item ? new Response("private-marker") : Response.json({ [key]: [{ id: "missing", updated }] });
  expect(await sync(id)).toMatchObject({ failed: 1 });
  expect(await cursor(id)).toBe(start);
  expect((await listWatches(app, "ann"))[0].lastError).not.toContain("private-marker");
  // 合法空页可省略数组，也能带平台自己的元数据。
  route = () => Response.json(provider === mail ? { resultSizeEstimate: 0 } : { kind: "calendar#events", nextSyncToken: "end" });
  expect(await sync(id)).toMatchObject({ failed: 0, saved: 0 });
  expect(await cursor(id)).not.toBe(start);
});

it.each([mail, calendar])("%s 详情返回 null、编号不符或结构不全时不能推进进度", async provider => {
  await account(provider);
  const { id } = await watch(provider);
  const gmail = provider === mail;
  const valid = await detail("invalid", gmail).json() as Record<string, unknown>;
  const list = () => Response.json({ [gmail ? "threads" : "items"]: [{ id: "invalid", updated }] });
  let start: string | null = null;
  for (const body of [null, { ...valid, id: undefined }, { ...valid, id: "wrong" }, { id: "invalid" }]) {
    route = (_, item) => item ? Response.json(body) : list();
    expect(await sync(id)).toMatchObject({ failed: 1, saved: 0 });
    start ??= await cursor(id);
    expect(await cursor(id)).toBe(start);
    expect((await listWatches(app, "ann"))[0].lastError).toContain("详情格式");
  }
  route = (_, item) => item ? Response.json(valid) : list();
  expect(await sync(id)).toMatchObject({ failed: 0, saved: 1 });
});

it.each([mail, calendar])("%s 详情响应流出错时只显示错误类别和 HTTP 状态", async provider => {
  await account(provider);
  const { id } = await watch(provider);
  const key = provider === mail ? "threads" : "items";
  for (const status of [503, 200, 0]) {
    route = (_, item) => {
      if (!item) return Response.json({ [key]: [{ id: "broken", updated }] });
      if (!status) throw new Error("private-demo-content");
      return new Response(new ReadableStream({ start(c) { c.error(new Error("private-demo-content")); } }), { status });
    };
    expect(await sync(id)).toMatchObject({ failed: 1, saved: 0 });
    const error = (await listWatches(app, "ann"))[0].lastError;
    expect(error).not.toContain("private-demo-content");
    expect(error).toContain(status === 503 ? "503" : "详情");
  }
});
