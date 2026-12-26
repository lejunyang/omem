import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import * as db from "../../../src/core/db.ts";
import { createPreviewKey, previewCookie } from "../../../src/kernel/preview/preview-access.ts";
import { answerByHook, type PreviewHookRequest } from "../../../src/kernel/preview/preview-hooks.ts";
import { getPreview, startPreview } from "../../../src/kernel/preview/previews.ts";
import { createRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, OWNER } from "../../../src/core/users.ts";
import { deleteMockSet, publishMockSet, saveMockSet, type Snapshot } from "../../../src/loops/mocks/store.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { registerPreviewMock, sceneUrl } from "../../../src/loops/uidesign/preview-mock.ts";
import { testApp } from "../../helpers.ts";

const navigation = { accept: "text/html", "sec-fetch-dest": "document" };
const fallbackPaths = ["/", "/refunds", "/assets/app.js", "/app.css", "/logo.svg", "/font.woff2", "/app.js.map", "/hmr", "/sockjs-node/info", "/socket.io/", "/vite-ping"];

function snapshot(state = "待审核"): Snapshot {
  const list = { id: "refunds", label: "退款列表", match: { method: "GET", path: "/api/refunds" }, variants: [
    { id: "empty", label: "空列表", body: [] },
    { id: "pending", label: "待审核", status: 202, headers: { "X-Refund-Status": "pending", "X-OMEM-MOCK": "ignored", "Content-Length": "999" }, body: [{ state }] },
  ] };
  const detail = { id: "detail", label: "退款详情", match: { method: "GET", path: "/api/refunds/:id", host: "127.0.0.1", query: { view: "summary" }, operationName: "RefundDetail" },
    variants: [{ id: "summary", label: "摘要", body: "退款详情", delayMs: 50 }] };
  const submit = { id: "submit", label: "提交退款", match: { method: "POST", path: "/api/refunds", operationName: "SubmitRefund", body: [{ jsonPath: "$.refund.items[0]", equals: { confirmed: true, note: null } }] },
    variants: [{ id: "ok", label: "已提交", status: 201, body: { ok: true } }] };
  const unsupported = { id: "passthrough", label: "透传", match: { method: "GET", path: "/api/refunds/passthrough" },
    variants: [{ id: "pass", label: "透传原响应", passthrough: true }] };
  const unselected = { id: "unselected", label: "未选择", match: { method: "GET", path: "/api/refunds/unselected" },
    variants: [{ id: "default", label: "默认变体", body: { unused: true } }] };
  const fallbacks = fallbackPaths.map((path, i) => ({ id: `fallback-${i}`, label: "应绕过的请求", match: { method: "GET", path },
    variants: [{ id: "wrong", label: "不应返回", body: "不应返回" }] }));
  return { name: "示例商城", sites: [], repo: null, content: {
    interfaces: [list, detail, submit, unsupported, unselected, ...fallbacks],
    dimensions: [{ id: "list", label: "退款列表", values: [{ id: "empty", label: "空列表", variants: { refunds: "empty" } }] }],
    switches: [{ id: "pending", label: "待审核", variants: { refunds: "pending", detail: "summary", submit: "ok", passthrough: "pass", ...Object.fromEntries(fallbacks.map(api => [api.id, "wrong"])) } }],
    flows: [],
    scenes: [{ id: "pending", label: "待审核退款", dimensions: { list: "empty" }, switches: ["pending"] },
      { id: "empty", label: "空列表", dimensions: { list: "empty" } }],
  } };
}

async function freePort() {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => probe.once("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as { port: number };
  await new Promise<void>(resolve => probe.close(() => resolve()));
  return port;
}

it("预览端口按观看者选择场景并转发其余请求", async () => {
  const app = await testApp();
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    const port = await freePort();
    app.config.preview = { ...app.config.preview, port, host: "127.0.0.1" };
    writeFileSync(join(app.home, "preview.mjs"), `
      import { createServer } from "node:http";
      const base = process.argv[2];
      createServer(async (req, res) => {
        if (!req.url.startsWith(base)) return void res.writeHead(404).end();
        const path = new URL(req.url, "http://localhost").pathname.slice(base.length - 1);
        if (path === "/" || path === "/refunds") {
          return void res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("<!doctype html><title>示例商城</title>");
        }
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        res.writeHead(200, { "x-dev-server": "1" }).end(Buffer.concat(chunks).toString() || "dev:" + path);
      }).listen(0, "127.0.0.1");
    `);
    const repo = await createSpace(app, { id: "shop", name: "示例商城", kind: "repo" });
    const other = await createSpace(app, { id: "other", name: "另一个项目" });
    const command = process.platform === "win32" ? `"${process.execPath}" preview.mjs %OMEM_PREVIEW_BASE%` : `"${process.execPath}" preview.mjs "$OMEM_PREVIEW_BASE"`;
    const settings = { previewCommands: `商城: ${command}` };
    await updateSpace(app, repo.id, { settings });
    const run = await createRun(app, { userId: "owner", kind: "code", spaceId: repo.id, title: "退款页改版", input: { task: "退款页改版" } });
    await setRunOutput(app, run.id, { appliedTo: [{ space: repo.id, path: app.home, branch: "feat/refunds" }] });
    await createUser(app, { id: "xiaolin", name: "小林" });
    await addMember(app, repo.id, "xiaolin", "reader");
    const save = (space: string, data = snapshot(), id?: string, baseRevision = 0) =>
      saveMockSet(app, data, { space, id, baseRevision, user: OWNER, note: "测试场景" });
    const local = await save(repo.id);
    const foreign = await save(other.id);
    server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
    const preview = await startPreview(app, { run: run.id, space: repo.id });
    const deadline = Date.now() + 40_000;
    while (getPreview(preview.id).status !== "running") {
      if (Date.now() >= deadline) throw new Error(`预览未启动：${getPreview(preview.id).log}`);
      await sleep(200);
    }
    const url = `http://127.0.0.1:${port}${preview.base}`;
    const cookieFor = async (viewer: PreviewHookRequest["viewer"]) => (await previewCookie(app, preview.id, viewer, false)).split(";")[0];
    const owner = await cookieFor({ userId: OWNER });
    const member = await cookieFor({ userId: "xiaolin" });
    const get = (path: string, cookie = owner, headers: Record<string, string> = {}, init: RequestInit = {}) =>
      fetch(url + path, { ...init, headers: { cookie, ...headers } });
    const open = (scene: string, cookie = owner) => get(`?__mock=${encodeURIComponent(scene)}`, cookie, navigation);
    const expectDev = async (res: Response, text: string) => {
      expect(res.headers.get("x-omem-mock")).toBeNull();
      expect(await res.text()).toBe(text);
    };
    const expectPending = async (state = "待审核", cookie = owner) => {
      const res = await get("api/refunds", cookie);
      expect(res.status).toBe(202);
      expect(res.headers.get("x-refund-status")).toBe("pending");
      expect(res.headers.get("x-omem-mock")).toBe(`${local.id}/refunds/pending`);
      expect(await res.json()).toEqual([{ state }]);
    };

    const single = vi.spyOn(db, "one"), many = vi.spyOn(db, "all");
    try {
      await expectDev(await open("pending"), "<!doctype html><title>示例商城</title>");
      await expectDev(await get("api/refunds"), "dev:/api/refunds");
      expect([...single.mock.calls, ...many.mock.calls].map(([, sql]) => sql).filter(sql => /\b(?:mock_sets|spaces)\b/.test(sql))).toEqual([]);
    } finally { single.mockRestore(); many.mockRestore(); }

    const bind = (set: string | null) => updateSpace(app, repo.id, { settings: { ...settings, uidesign: { previewMock: set ? { set } : null } } });
    await bind(local.id);
    await expectDev(await open("待审核退款"), "<!doctype html><title>示例商城</title>");
    const cached = vi.spyOn(db, "one"), lists = vi.spyOn(db, "all");
    try {
      await expectPending();
      await expectPending();
      expect([...cached.mock.calls, ...lists.mock.calls].filter(([, sql]) => /\bfrom mock_sets\b/.test(sql))).toHaveLength(2);
    } finally { cached.mockRestore(); lists.mockRestore(); }
    await expectDev(await get("api/refunds", member), "dev:/api/refunds");
    const key = await createPreviewKey(app, preview.id, OWNER);
    const keyCookie = await cookieFor({ keyId: key.id });
    await expectDev(await get("api/refunds", keyCookie), "dev:/api/refunds");
    await (await open("pending", keyCookie)).text();
    await expectPending("待审核", keyCookie);

    const referer = (scene: string) => ({ referer: sceneUrl(url, undefined, scene) });
    const empty = await get("api/refunds", owner, referer("empty"));
    expect(empty.headers.get("x-omem-mock")).toBe(`${local.id}/refunds/empty`);
    expect(await empty.json()).toEqual([]);
    await expectDev(await get("api/refunds", owner, referer("off")), "dev:/api/refunds");
    await expectDev(await get("api/refunds", owner, referer("unknown")), "dev:/api/refunds");
    await expectDev(await get("api/refunds", owner, { "sec-fetch-site": "same-site" }), "dev:/api/refunds");
    const unrelatedRef = await get("api/refunds", owner, { referer: new URL("/pv/other/?__mock=empty", url).href });
    expect(unrelatedRef.headers.get("x-omem-mock")).toBe(`${local.id}/refunds/pending`);
    await unrelatedRef.text();
    await expectPending();

    const started = performance.now();
    const detail = await get("api/refunds/12?view=full&view=summary&operationName=RefundDetail");
    expect(performance.now() - started).toBeGreaterThanOrEqual(40);
    expect(detail.headers.get("x-omem-mock")).toBe(`${local.id}/detail/summary`);
    expect(await detail.text()).toBe("退款详情");
    for (const path of ["api/refunds/12/more?view=summary&operationName=RefundDetail", "api/refunds/12?view=summary&operationName=Other", "api/refunds/unselected", "api/refunds/passthrough", "api/unmatched"]) {
      await expectDev(await get(path), "dev:/" + path.split("?")[0]);
    }
    const submit = (body: string) => get("api/refunds", owner, { "content-type": "application/json" }, { method: "POST", body });
    const ok = await submit('{"operationName":"SubmitRefund","refund":{"items":[{"note":null,"confirmed":true}]}}');
    expect(ok.status).toBe(201);
    expect(ok.headers.get("x-omem-mock")).toBe(`${local.id}/submit/ok`);
    expect(await ok.json()).toEqual({ ok: true });
    const notMatching = '{"operationName":"SubmitRefund","refund":{"items":[{"confirmed":true}]}}';
    await expectDev(await submit(notMatching), notMatching);
    await expectDev(await get("refunds", owner, navigation), "<!doctype html><title>示例商城</title>");
    for (const path of fallbackPaths.slice(2, -1)) await expectDev(await get(path.slice(1)), `dev:${path}`);
    await expectDev(await get("vite-ping", owner, { accept: "text/x-vite-ping" }), "dev:/vite-ping");

    const changed = await save(repo.id, snapshot("审核通过"), local.id, local.revision);
    await publishMockSet(app, changed.id, changed.space);
    await expectPending("审核通过");
    await (await open("off")).text();
    await expectDev(await get("api/refunds"), "dev:/api/refunds");
    await expectPending("审核通过", keyCookie);
    await (await open("pending")).text();
    await (await open("")).text();
    await expectDev(await get("api/refunds"), "dev:/api/refunds");

    await expectDev(await get("?__mock=pending", owner, { accept: "text/html" }), "<!doctype html><title>示例商城</title>");
    await expectPending("审核通过");
    await deleteMockSet(app, local.id, OWNER);
    await expectDev(await get("api/refunds"), "dev:/api/refunds");
    await bind(foreign.id);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await (await open("pending")).text();
      await expectDev(await get("api/refunds"), "dev:/api/refunds");
      await expectDev(await get("api/refunds"), "dev:/api/refunds");
      expect(warn.mock.calls.filter(([line]) => String(line).includes(foreign.id))).toHaveLength(1);
    } finally { warn.mockRestore(); }
  } finally {
    try { await server?.close(); } finally { app.db.close(); }
  }
}, 90_000);

it("场景记忆会过期，并能用自定义参数；缓存会重新核对未发事件的修订", async () => {
  const app = await testApp();
  const repo = await createSpace(app, { id: "shop", name: "示例商城", kind: "repo" });
  const save = (state: string, id?: string, baseRevision = 0) =>
    saveMockSet(app, snapshot(state), { id, space: repo.id, baseRevision, user: OWNER, note: "测试场景" });
  const set = await save("待审核");
  const setConfig = (config: unknown) => updateSpace(app, repo.id, { settings: { uidesign: { previewMock: config } } });
  await expect(() => setConfig({ set: "" })).rejects.toThrow("预览 Mock 设置有误");
  await expect(() => setConfig({ set: set.id, param: "k" })).rejects.toThrow("预览 Mock 设置有误");
  await setConfig({ set: set.id, param: "scenario" });
  const stop = await registerPreviewMock(app);
  const time = vi.spyOn(Date, "now");
  const now = Date.now();
  time.mockReturnValue(now);
  try {
    const body = vi.fn(async () => Buffer.alloc(0));
    const request = (path: string, headers = {}, preview = "pv-shop", viewer: PreviewHookRequest["viewer"] = { userId: "viewer" }) =>
      answerByHook({ preview, viewer, space: repo.id, port: 5173, method: "GET", path, url: `/pv/${preview}${path}`, base: `/pv/${preview}/`, headers, body });
    expect(await request("/api/refunds?scenario=pending")).toBeNull();
    expect(await request("/?scenario=pending", navigation)).toBeNull();
    expect((await request("/api/refunds"))?.body).toBe(JSON.stringify([{ state: "待审核" }]));
    expect(await request("/api/refunds", {}, "pv-other")).toBeNull();
    expect(await request("/api/refunds", {}, "pv-shop", { keyId: "viewer" })).toBeNull();
    await save("审核通过", set.id, set.revision);
    time.mockReturnValue(now + 6_000);
    expect((await request("/api/refunds"))?.body).toBe(JSON.stringify([{ state: "审核通过" }]));
    time.mockReturnValue(now + 4 * 3600_000);
    expect(await request("/api/refunds")).toBeNull();
    expect(body).not.toHaveBeenCalled();
  } finally {
    time.mockRestore();
    stop();
    app.db.close();
  }
});

it("拼场景地址时覆盖旧选择，保留其他参数和片段", () => {
  const base = "https://shop.example.test/pv/pv-shop/refunds?t=test&view=summary&scene=old&scene=older#list";
  const url = new URL(sceneUrl(base, "scene", "待审核 & 已退款"));
  expect(url.pathname).toBe("/pv/pv-shop/refunds");
  expect(url.searchParams.getAll("scene")).toEqual(["待审核 & 已退款"]);
  expect(url.searchParams.get("t")).toBe("test");
  expect(url.searchParams.get("view")).toBe("summary");
  expect(url.hash).toBe("#list");
  expect(sceneUrl("/pv/pv-shop/", undefined, "off")).toBe("/pv/pv-shop/?__mock=off");
});
