import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { one } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../src/core/users.ts";
import { boot } from "../../../src/main.ts";
import { readyHome } from "../../helpers.ts";
import { startDemo } from "../../../src/adapters/remote/demos.ts";
import { imageExt } from "../../../src/context/sources/intake/clips.ts";

/**
 * Clips from the browser extension (chrome/, the side panel's 「选择」 page → omem): screenshots become image originals the
 * agent can open, the text embeds and names them, and the clip is either asked or kept as a note.
 */
describe("clips", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-clips-"));
  const prompts = join(home, "prompts.jsonl");
  writeFileSync(join(home, "config.json"), JSON.stringify({ auth: { enabled: true },
    agents: { default: "fake", profiles: [{ id: "fake", transport: "acp", command: process.execPath,
      args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", FAKE_PROMPT_LOG: prompts } }] } }));
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  afterAll(() => server.close());
  const base = app.baseUrl!;
  await createSpace(app, { id: "proj-a", name: "项目 A" });
  await createSpace(app, { id: "proj-b", name: "项目 B" });
  await createUser(app, { id: "wang", name: "小王" });
  await addMember(app, "proj-a", "wang", "contributor");
  const token = await createApiToken(app, "wang", "chrome");

  // A 1×1 PNG.
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const post = (body: unknown, auth = token) =>
    fetch(`${base}/api/clips`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${auth}`, "x-forwarded-for": "203.0.113.9" },
      body: JSON.stringify(body),
    });

  it("keeps a clip as a note with its screenshot as an image original", async () => {
    const r = await post({
      mode: "source",
      space: "proj-a",
      title: "退款页按钮间距",
      text: "提交和取消离得太近\n\n{{image:r1}}\n\n页面：https://shop.example.com/refund",
      pageUrl: "https://shop.example.com/refund",
      images: [{ key: "r1", title: "#3 按钮 button.submit", data: `data:image/png;base64,${png}` }],
    });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { mode: string; sourceId: string; imageSources: { key: string; sourceId: string }[] };
    expect(body.mode).toBe("source");
    const note = (await one<{ title: string; kind: string; space_id: string }>(app.db, "select title, kind, space_id from sources where id = ?", body.sourceId))!;
    expect(note).toMatchObject({ title: "退款页按钮间距", kind: "note", space_id: "proj-a" });
    const image = (await one<{ kind: string; meta: string }>(app.db, "select kind, meta from sources where id = ?", body.imageSources[0].sourceId))!;
    expect(image.kind).toBe("image");
    const meta = JSON.parse(image.meta) as { original: string; pageUrl: string };
    expect(meta.original).toMatch(/^[a-f0-9]{16}\.png$/);
    expect(meta.pageUrl).toBe("https://shop.example.com/refund");
    const text = (await one<{ text: string }>(app.db, "select text from sources where id = ?", body.sourceId))?.text ?? "";
    expect(text).toContain(`omem-file:${meta.original}`);
    expect(text).toContain(`src:${body.imageSources[0].sourceId}`);
    expect(text).not.toContain("{{image:");
  });

  it("asks with the clip as the message", async () => {
    const r = await post({ mode: "ask", space: "proj-a", text: "这个按钮的颜色和设计稿不一致吗？\n\n{{image:a}}", images: [{ key: "a", data: png }] });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { mode: string; conversationId: string };
    expect(body.mode).toBe("ask");
    const message = await one<{ text: string }>(app.db, "select text from messages where conversation_id = ? and role = 'user'", body.conversationId);
    expect(message?.text).toContain("这个按钮的颜色和设计稿不一致吗？");
    expect(message?.text).toContain("omem-file:");
  });

  it("from the owner's tab carries its redacted context into the prompt", async () => {
    const response = await post({ mode: "ask", space: "proj-a", text: "读这一页",
      browser: { id: "desk", tabId: 42, title: "订单页", url: "https://shop.example.test/?token=secret-example" } }, await createApiToken(app, "owner"));
    expect(response.status).toBe(200);
    const { runId } = await response.json() as { runId: string };
    expect((await waitForRun(app, runId)).status).toBe("done");
    const turns = readFileSync(prompts, "utf8").trim().split("\n").map(s => JSON.parse(s) as string);
    expect(turns.some(s => s.includes("本轮浏览器工具默认使用") && s.includes("订单页"))).toBe(true);
    expect(turns.join("\n")).not.toContain("secret-example");
  });

  it("refuses a space the person cannot write and data that is not an image", async () => {
    expect((await post({ mode: "source", space: "proj-b", text: "x" })).status).toBe(403);
    const bad = await post({ mode: "source", space: "proj-a", text: "x", images: [{ key: "x", data: Buffer.from("<svg/>").toString("base64") }] });
    expect(bad.status).toBe(400);
    expect(imageExt(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(".jpg");
  });

  const diagnostic = {
    capturedAt: 300,
    page: { title: "订单", url: "https://example.test/orders?token=private-page&tab=all#private-fragment", userAgent: "Browser", viewport: { width: 900, height: 600 } },
    errors: [
      { type: "error", at: 250, message: "加载失败", file: "https://example.test/orders.js", line: 42, column: 7,
        stack: "at load (https://example.test/app.js?ticket=private-stack&id=31)",
        snippet: '  41  try {\n> 42    load();\n  43    const apiKey = "private-code";' },
      { type: "console.warn", at: 100, message: '配置 {"password":"private-message"}' },
    ],
    failedRequests: [{ at: 200, method: "GET", url: "https://user:private-auth@example.test/api?token=private-request&id=1",
      type: "fetch", status: 403, error: "访问 | 拒绝\nAuthorization: Bearer private-header", durationMs: 12 }],
    storageKeys: { local: ["theme"], session: ["token"] },
  };
  const stored = async (table: "sources" | "messages", id: string) =>
    (await one<{ text: string; meta: string }>(app.db, `select text, meta from ${table} where id = ?`, id))!;

  it.each(["source", "ask", "demo"])("saves a redacted diagnostic through %s with its clip metadata", async (target) => {
    const demo = target === "demo" ? await startDemo(app, "owner", { goal: "排查页面报错" }) : undefined;
    const r = await post({
      mode: target === "source" ? "source" : "ask", space: demo?.spaceId ?? "proj-a",
      ...(demo ? { turn: false, conversationId: demo.id } : {}),
      text: "帮我看看报错", title: "Cookie: private-title", pageUrl: diagnostic.page.url,
      diagnostic, images: [{ key: "screen", title: "Bearer private-image", data: png }],
    }, demo ? await createApiToken(app, "owner", "chrome") : token);
    expect(r.status).toBe(200);
    const result = await r.json();
    expect(result.mode).toBe(demo ? "note" : target);
    const record = target === "source" ? await stored("sources", result.sourceId) : await stored("messages", result.messageId);
    const image = await stored("sources", result.imageSources[0].sourceId);
    expect(JSON.parse(image.meta).clip.kind).toBe("diagnostic");
    const meta = JSON.parse(record.meta);
    expect(meta.clip.kind).toBe("diagnostic");
    expect(JSON.stringify([record, image])).not.toContain("private-");
    expect(record.text).toMatch(/^帮我看看报错[\s\S]+## 网页诊断/);
    expect(record.text).toContain("tab=all");
    expect(record.text).toContain("900×600 · Browser");
    expect(record.text.indexOf("配置")).toBeLessThan(record.text.indexOf("加载失败"));
    expect(record.text).toContain("orders.js:42:7");
    expect(record.text).toContain("ticket=%5BREDACTED%5D&id=31)");
    expect(record.text).toContain("```\n  41  try {\n> 42    load();");
    expect(record.text).toContain("| 403 | 访问 \\| 拒绝 Authorization: [REDACTED] | 12 |");
    expect(record.text).toContain("sessionStorage 键名：token");
    if (demo) {
      expect(meta.demo.kind).toBe("pick");
      expect(await one(app.db, "select id from runs where kind = 'ask' and lane = ?", demo.id)).toBeFalsy();
    } else if (target === "ask") {
      expect(result.runId).toBeTruthy();
    }
  });

  it("HTTP 200 的业务字段与两侧请求头都进材料，服务端独立遮盖凭据并为多条请求保留空间", async () => {
    const { failedRequests, ...page } = diagnostic;
    const request = {
      at: 100, method: "POST", url: "https://example.test/orders?password=private-query", type: "xmlhttprequest", status: 200,
      requestHeaders: { "X-Trace": "request-detail", "x-api-key": "private-api", Authorization: "Bearer private-auth" },
      requestBody: '{"password":"private-pass","page":1}',
      responseHeaders: { "Set-Cookie": "private-response", "X-Trace": "response-detail", "X-Session-Id": "private-id" },
      responseBody: JSON.stringify({ token: "private-token", message: "余额不足", nested: { cookie: "private-cookie" }, list: "x".repeat(22_000) }),
    };
    const r = await post({ mode: "source", space: "proj-a", text: "提交失败在哪里？", diagnostic: {
      ...page, requests: [request, request, { ...request, url: "https://example.test/last", responseBody: request.responseBody.replace("余额不足", "最后一条") }],
    } });
    expect(r.status).toBe(200);
    const { text } = await stored("sources", (await r.json()).sourceId);
    expect(text.length).toBeLessThanOrEqual(60_000);
    expect(text).not.toContain("private-");
    for (const value of ["### 网络请求", "| 200 |", "request-detail", "response-detail", '"page":1', "余额不足", "最后一条", "已截短"]) {
      expect(text).toContain(value);
    }
    for (const bad of [{ page: "local" }, { responseHeaders: { test: 10 } }, { responseBody: "x".repeat(32769) }]) {
      const badRequest = await post({ mode: "source", space: "proj-a", text: "诊断", diagnostic: { ...page, requests: [{ ...request, ...bad }] } });
      expect(badRequest.status).toBe(400);
    }
  });

  it("rejects malformed, individually oversized and collectively oversized diagnostics before storing images", async () => {
    const count = async () => (await one<{ n: number }>(app.db, "select count(*) n from sources"))!.n;
    const before = await count();
    for (const bad of [
      { errors: [{ type: "other", at: 0, message: "x" }] },
      { errors: [{ ...diagnostic.errors[0], snippet: ["source line"] }] },
      { errors: Array(71).fill(diagnostic.errors[0]) },
      { failedRequests: Array(31).fill(diagnostic.failedRequests[0]) },
      { storageKeys: { local: { name: "value" }, session: [] } },
      { storageKeys: { local: Array(201).fill("key"), session: [] } },
      { errors: [{ ...diagnostic.errors[0], message: "x".repeat(2049) }] },
      { errors: Array(10).fill({ ...diagnostic.errors[0], snippet: "x".repeat(21_000) }) },
    ]) {
      const r = await post({ mode: "source", space: "proj-a", text: "诊断", diagnostic: { ...diagnostic, ...bad }, images: [{ key: "s", data: png }] });
      expect(r.status).toBe(400);
    }
    const tooLong = await post({ mode: "source", space: "proj-a", text: "字".repeat(60_000), diagnostic, images: [{ key: "s", data: png }] });
    expect(tooLong.status).toBe(413);
    expect(await count()).toBe(before);
  });

  it.each([[41_000, 0], [58_000, 1]])("fits the rendered clip after a %i-character question", async (length, omitted) => {
    const question = "问".repeat(length);
    const r = await post({
      mode: "source", space: "proj-a", text: question, images: [{ key: "page", data: png }],
      diagnostic: { ...diagnostic, errors: [
        { type: "console.warn", at: 9, message: "NEW " + "x".repeat(1000) },
        { type: "error", at: 1, message: "加载失败", snippet: "> 1 " + "y".repeat(20_000) },
        { type: "console.error", at: 7, message: "OLD " + "x".repeat(1000) },
      ] },
    });
    expect(r.status).toBe(200);
    const { sourceId, imageSources } = await r.json();
    const { text } = await stored("sources", sourceId);
    expect(text.length).toBeLessThanOrEqual(60_000);
    expect(text.startsWith(question)).toBe(true);
    expect(text).toContain(imageSources[0].sourceId);
    expect(text).toContain("加载失败");
    expect(text).toContain("NEW");
    expect(text.includes("OLD")).toBe(omitted === 0);
    expect(text).not.toContain("> 1 ");
    expect(text.endsWith(`已省略 1 个代码片段、${omitted} 条 console 记录。`)).toBe(true);
  });
});
