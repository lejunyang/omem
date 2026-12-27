import { appendFileSync, existsSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { stopWorker } from "../../../src/kernel/agent/run/runs.ts";
import { readSkillFile } from "../../../src/kernel/agent/prompt/specs.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { saveContext } from "../../../src/loops/intake/listen.ts";
import { all } from "../../../src/core/db.ts";
import { createApiToken, createUser } from "../../../src/core/users.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { boot } from "../../../src/main.ts";
import { readyHome } from "../../helpers.ts";
import { getDemo, startDemo, stopDemo } from "../../../src/adapters/remote/demos.ts";
import { redactBody, redactUrl } from "../../../src/adapters/remote/recording/redact.ts";
import { getRecording, readRecording } from "../../../src/adapters/remote/recording/recordings.ts";

/**
 * Recordings from the owner's own Chrome (chrome/ 录制 → POST /api/remote/recordings/import): written
 * as aad writes a browser recording, so read_recording, the request grouping and save_skill read them
 * unchanged; then handed to the assistant like a stopped 远程 recording.
 */
describe("recordings imported from the Chrome extension", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-rec-import-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({ auth: { enabled: true } }));
  // The organize tests verify the queued message, without starting an installed agent.
  stopWorker();
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  afterAll(() => server.close());
  const owner = await createApiToken(app, "owner", "chrome");
  await createUser(app, { id: "wang", name: "小王" });
  const member = await createApiToken(app, "wang", "chrome");
  const post = (body: unknown, token = owner) =>
    fetch(`${app.baseUrl}/api/remote/recordings/import`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-forwarded-for": "203.0.113.9" }, body: JSON.stringify(body) });
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

  // What the extension sends after the owner granted a merchant refunds in a back office.
  const t = 1_763_600_000_000;
  const page = "https://admin.example.test/merchants?tab=refund#top";
  const recording = {
    goal: "给商户开通退款权限",
    startUrl: page,
    startTitle: "商户后台",
    startedAt: t,
    steps: [
      { at: t + 1000, tab: 7, kind: "action", action: { kind: "click", label: "退款设置", role: "tab", tag: "button", selector: "nav > button:nth-of-type(2)", heading: "商户 B-1001", url: page } },
      { at: t + 2000, tab: 7, kind: "action", action: { kind: "input", label: "商户号", role: "textbox", tag: "input", type: "text", selector: "input#merchant", value: "B-1001", url: page } },
      // The extension found nothing secret about this field; its label says otherwise.
      { at: t + 3000, tab: 7, kind: "action", action: { kind: "input", label: "操作密码", role: "textbox", tag: "input", type: "text", value: "hunter2", url: page } },
      { at: t + 4000, tab: 7, kind: "mark", action: { kind: "mark", label: "可退金额", text: "300", role: "status", selector: "div.balance", note: "这里看的是还能退多少钱", url: page } },
      { at: t + 5000, tab: 7, kind: "action", action: { kind: "click", label: "开通", role: "button", tag: "button", selector: "button#grant", url: page }, screenshot: "s1" },
      { at: t + 9000, tab: 7, kind: "action", action: { kind: "navigate", url: "https://admin.example.test/merchants/1001", title: "商户详情" } },
    ],
    network: [
      { at: t + 100, tab: 7, method: "GET", url: "https://admin.example.test/static/app.3f2a.js", type: "Script", status: 200, durationMs: 12 },
      { at: t + 1200, tab: 7, method: "GET", url: "https://admin.example.test/api/merchants/1001", type: "XHR", status: 200, durationMs: 100, responseBody: '{"name":"B-1001","balance":300}', mimeType: "application/json", source: "devtools" },
      ...[1, 2, 3, 4, 5, 6].map((n) => ({ at: t + 2100 + n, tab: 7, method: "GET", url: `https://admin.example.test/api/orders?page=${n}`, type: "XHR", status: 200 })),
      { at: t + 5100, tab: 7, method: "OPTIONS", url: "https://admin.example.test/api/refund/grant", type: "Other", status: 204 },
      {
        at: t + 5200, tab: 7, method: "POST", url: "https://admin.example.test/api/refund/grant?access_token=abc-secret-token&merchant=B-1001", type: "XHR", status: 200, durationMs: 85,
        requestHeaders: { Authorization: "Bearer abc-secret-token", "Content-Type": "application/json" },
        requestBody: '{"merchant":"B-1001","csrf_token":"abc-secret-token","amount":300}',
        source: "webRequest",
      },
      ...[1, 2, 3].map((n) => ({ at: t + 5300 + n, tab: 7, method: "POST", url: "https://mon.example.test/monitor_browser/collect", type: "XHR", status: 204, requestBody: '[{"events":[{"event":"click"}]}]' })),
    ],
    images: [{ key: "s1", data: `data:image/png;base64,${png}` }, { key: "unused", data: png }],
  };

  it("imports a hook response body and keeps its source, truncation and redaction", async () => {
    const r = await post({ ...recording, organize: false, network: [{ at: t + 1000, tab: 7, method: "GET", url: "https://admin.example.test/api/body", type: "Fetch", status: 200, mimeType: "application/json", source: "hook", responseBody: '{"amount":300,"token":"sample-secret"}', responseBodyTruncated: true }] });
    expect(r.status).toBe(200);
    const { recording: rec } = await r.json() as { recording: { dir: string; summary: { responseBodies: number } } };
    expect(rec.summary.responseBodies).toBe(1);
    const request = JSON.parse(readFileSync(join(rec.dir, "evidence", "network.jsonl"), "utf8").trim());
    expect(request).toMatchObject({ source: "hook", body_truncated: true, response: { status: 200 } });
    expect(JSON.parse(request.body)).toEqual({ amount: 300, token: "[REDACTED]" });
  });

  it("keeps it in the layout read_recording reads, with secrets taken out", async () => {
    const item = await upsertItem(app, undefined, { spaceId: "personal", title: "商户 B 退款权限", kind: "todo" }, "user");
    const r = await post({ ...recording, itemId: item.id });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { recording: { id: string; dir: string; summary: Record<string, unknown>; target: string; kind: string }; conversationId: string };
    const rec = body.recording;
    expect(rec.kind).toBe("browser");
    expect(rec.target).toBe("https://admin.example.test/merchants?tab=refund");
    expect(rec.summary).toMatchObject({ source: "chrome-extension", actions: 5, marks: 1, requests: 13, screenshots: 1, responseBodies: 1, firstPage: "https://admin.example.test/merchants?tab=refund" });

    // aad's layout: a baseline step 0, then the steps in order, each with its requests.
    const steps = readFileSync(join(rec.dir, "steps.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(steps.map((s) => [s.id, s.kind, s.action.kind ?? null])).toEqual([[0, "baseline", null], [1, "action", "click"], [2, "action", "input"], [3, "action", "input"], [4, "mark", "mark"], [5, "action", "click"], [6, "action", "navigate"]]);
    expect(steps[1].action).toMatchObject({ label: "退款设置", name: "退款设置", control: { role: "tab", name: "退款设置" }, locator: { css: "nav > button:nth-of-type(2)" } });
    expect(steps[3].action).toMatchObject({ protected: true, value: null });
    expect(steps[5].screenshots[0].path).toMatch(/^images\/[0-9a-f]{24}\.png$/);
    expect(existsSync(join(rec.dir, steps[5].screenshots[0].path))).toBe(true);
    expect(steps[5].network.map((n: { method: string }) => n.method)).toEqual(["OPTIONS", "POST", "POST", "POST", "POST"]);
    const evidence = readFileSync(join(rec.dir, "evidence", "network.jsonl"), "utf8");
    expect(evidence).not.toContain("abc-secret-token");
    expect(evidence).not.toContain("hunter2");
    const grant = evidence.trim().split("\n").map((l) => JSON.parse(l)).find((q) => q.request.method === "POST" && q.request.url.includes("refund"));
    expect(grant).toMatchObject({ step_id: 5, type: "XHR", request: { headers: { Authorization: "[REDACTED]", "Content-Type": "application/json" } }, response: { status: 200 }, duration_ms: 85, body_status: "not_captured_without_devtools" });
    expect(grant.request.url).toBe("https://admin.example.test/api/refund/grant?access_token=%5BREDACTED%5D&merchant=B-1001");
    expect(JSON.parse(grant.request.postData)).toEqual({ merchant: "B-1001", csrf_token: "[REDACTED]", amount: 300 });

    // What an agent reads: the steps (no walkthrough here), the owner's mark, the screenshot it can open.
    const summary = await readRecording(app, rec.id, "owner", {});
    expect(summary).toMatch(/录制 rec\w+（Chrome 扩展，done）/);
    expect(summary).toMatch(/本人加的标记 1 处，请求 13 个（带响应体的 1 个）/);
    expect(summary).toContain("#1 点击「退款设置」（tab，在「商户 B-1001」下） @ https://admin.example.test/merchants?tab=refund");
    expect(summary).toContain("#3 填写「操作密码」（受保护，内容未记录）");
    expect(summary).toContain("#4 备注（指着「可退金额」）：这里看的是还能退多少钱（status）");
    expect(summary).toContain("1 处页面内容找到了响应字段");
    expect(summary).toContain("#6 打开页面「商户详情」 @ https://admin.example.test/merchants/1001");
    expect(summary).toContain(`截图：${join(rec.dir, steps[5].screenshots[0].path)}`);
    // Requests grouped like aad's: the paged list is not polling (no responses to compare), the rest is noise.
    const apis = await readRecording(app, rec.id, "owner", { part: "requests" });
    expect(apis).toMatch(/共 3 个接口[^]*略去[^]*\n1\. POST admin\.example\.test\/api\/refund\/grant → 200（第 5 步）[^]*GET admin\.example\.test\/api\/orders → 200 ×6（第 2 步）/);
    expect(apis).toContain("触发步骤：第 5 步「开通」 [req-10]");
    expect(apis).toContain("页面上用到的字段：第 4 步「可退金额」的元素文字 ← [req-2] `balance`");
    expect(apis).toContain("[req-10] 请求体 `amount` ← [req-2] 响应 `balance`");
    expect(apis).not.toMatch(/collect|app\.3f2a/);
    expect(await readRecording(app, rec.id, "owner", { part: "requests", filter: "merchants", bodies: true })).toContain('响应体：{"name":"B-1001","balance":300}');

    // Handed to the assistant: a new conversation, naming the item.
    expect(body.conversationId).toBeTruthy();
    expect((await getRecording(app, rec.id)).conversationId).toBe(body.conversationId);
    const said = await all<{ text: string }>(app.db, "select text from messages where conversation_id = ? and role = 'user'", body.conversationId);
    expect(said[0].text).toMatch(new RegExp(`录制 ${rec.id}，在我自己的 Chrome 里[^]*给商户开通退款权限[^]*5 个动作、1 处我加的标记[^]*13 个请求[^]*事项「商户 B 退款权限」（${item.id}）[^]*skill-from-recording`));

    // And save_skill takes the endpoints from it as from a 远程 recording.
    const ctx: ToolContext = { app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: "owner" };
    expect((await callTool(ctx, "list_recordings", {})).text).toContain(`${rec.id}（Chrome 扩展`);
    expect((await callTool(ctx, "read_recording", { id: rec.id, part: "requests", filter: "req-2" })).text)
      .toContain("页面上用到的字段：第 4 步「可退金额」的元素文字 ← [req-2] `balance`");
    const saved = await callTool(ctx, "save_skill", { name: "grant-refund-chrome", description: "给商户开通退款权限", body: "## 步骤\n…", from_recording: rec.id, recording_requests: ["POST /api/refund/grant"], attach: false });
    expect(saved.isError).toBe(false);
    const kept = readSkillFile(app, "grant-refund-chrome", "recording/requests.md");
    expect(kept).toMatch(/1\. POST admin\.example\.test\/api\/refund\/grant[^]*"csrf_token":"\[REDACTED\]"/);
    expect(kept).toContain("[req-10] 请求体 `amount` ← [req-2] 响应 `balance`");
    expect(kept).not.toContain("abc-secret-token");
  });

  it("读取录制步骤跳过损坏的行，末页之后不再回到第一步", async () => {
    const response = await post({ steps: recording.steps.slice(0, 2), organize: false });
    const { recording: rec } = await response.json() as { recording: { id: string; dir: string } };
    const read = (from: number) => readRecording(app, rec.id, "owner", { part: "steps", from, limit: 1 });
    expect(await read(1)).toContain("from=2 接着看");
    expect(await read(2)).not.toContain("接着看");
    expect(await read(3)).toBe("没有更多录制步骤。");

    const file = join(rec.dir, "steps.jsonl");
    appendFileSync(file, 'null\n[]\n{"id":4,"kind":"mark","action":{"note":"已核对"}}\n{"id":');
    expect(await read(2)).toContain("from=4 接着看");
    expect(await read(3)).toBe("#4 备注：已核对");
    const more = Array.from({ length: 58 }, (_, i) => JSON.stringify({ id: i + 5, kind: "mark" }));
    appendFileSync(file, "\n" + more.join("\n"));
    const summary = await readRecording(app, rec.id, "owner", {});
    expect(summary).toContain("#4 备注：已核对");
    expect(summary).toContain("共 61 步，part=steps from=62 接着看");
  });

  it("keeps the chosen retry's bodies and correlations together in reads and skill files", async () => {
    const response = await post({
      organize: false,
      startedAt: t,
      steps: [
        { at: t + 100, tab: 7, kind: "action", action: { kind: "input", label: "订单号", value: "8101" } },
        { at: t + 200, tab: 7, kind: "action", action: { kind: "click", label: "提交" } },
        { at: t + 500, tab: 7, kind: "mark", action: { kind: "mark", text: "订单无效" } },
        { at: t + 600, tab: 7, kind: "action", action: { kind: "input", label: "订单号", value: "8812" } },
        { at: t + 700, tab: 7, kind: "action", action: { kind: "click", label: "重新提交" } },
        { at: t + 1000, tab: 7, kind: "mark", action: { kind: "mark", label: "提交结果", text: "提交成功" } },
      ],
      network: [
        { at: t + 250, tab: 7, method: "POST", url: "https://example.test/orders/submit?source=first", status: 400, durationMs: 100,
          requestBody: '{"order":"8101"}', responseBody: '{"error":"订单无效"}' },
        { at: t + 750, tab: 7, method: "POST", url: "https://example.test/orders/submit?source=retry", status: 200, durationMs: 100,
          requestBody: '{"order":"8812"}', responseBody: '{"result":"提交成功"}' },
        // req-20 shares the selected number's prefix, but belongs to another endpoint.
        ...Array.from({ length: 18 }, (_, n) => ({ at: t + 1100 + n, tab: 7, method: "GET", url: "https://example.test/orders/history" })),
      ],
    });
    expect(response.status).toBe(200);
    const { recording: rec } = await response.json() as { recording: { id: string } };
    const ctx: ToolContext = { app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: "owner" };
    const read = await callTool(ctx, "read_recording", { id: rec.id, part: "requests", filter: "req-2", bodies: true });
    expect(read.isError).toBe(false);
    const saved = await callTool(ctx, "save_skill", {
      name: "submit-order-retry", description: "提交订单", body: "## 步骤\n提交订单。", from_recording: rec.id, recording_requests: ["req-2"], attach: false,
    });
    expect(saved.isError).toBe(false);
    const kept = readSkillFile(app, "submit-order-retry", "recording/requests.md");
    for (const output of [read.text, kept]) {
      expect(output).toContain("POST example.test/orders/submit → 200（第 5 步） [req-2]");
      expect(output).toContain("触发步骤：第 5 步「重新提交」 [req-2]");
      expect(output).toContain("[req-2] 请求体 `order` ← 第 4 步「订单号」的输入");
      expect(output).toContain("第 6 步「提交结果」的元素文字 ← [req-2] `result`");
      expect(output).toContain("参数：?source=retry");
      expect(output).toContain('请求体：{"order":"8812"}');
      expect(output).toContain('响应体：{"result":"提交成功"}');
      expect(output).not.toMatch(/\[req-1\]|\[req-20\]|orders\/history|8101|订单无效|source=first/);
    }

    const grouped = await readRecording(app, rec.id, "owner", { part: "requests", filter: "POST /orders/submit", bodies: true });
    expect(grouped).toContain("400/200 ×2（第 2、5 步） [req-1]");
    expect(grouped).toContain('请求体：{"order":"8101"}');

    const both = await callTool(ctx, "save_skill", {
      name: "submit-order-both", description: "提交订单", body: "## 步骤\n提交订单。", from_recording: rec.id, recording_requests: ["req-1", "req-2"], attach: false,
    });
    expect(both.isError).toBe(false);
    const examples = readSkillFile(app, "submit-order-both", "recording/requests.md");
    expect(examples).toContain('调用 [req-1] → 400\n   参数：?source=first\n   请求体：{"order":"8101"}\n   响应体：{"error":"订单无效"}');
    expect(examples).toContain('调用 [req-2] → 200\n   参数：?source=retry\n   请求体：{"order":"8812"}\n   响应体：{"result":"提交成功"}');
    expect(examples).not.toContain("orders/history");
  });

  it("reuses the worker cache and refreshes it when either recording file changes", async () => {
    const response = await post({
      organize: false,
      startedAt: t,
      steps: [
        { at: t + 100, tab: 7, kind: "action", action: { kind: "input", label: "订单号", value: "8812" } },
        { at: t + 500, tab: 7, kind: "mark", action: { kind: "mark", text: "已确认" } },
        { at: t + 600, tab: 7, kind: "action", action: { kind: "click", label: "查看详情" } },
      ],
      network: [
        { at: t + 200, tab: 7, method: "GET", url: "https://example.test/detail?order=8812", durationMs: 100, responseBody: '{"status":"已确认"}', source: "hook" },
        { at: t + 3200, tab: 7, method: "GET", url: "https://example.test/late", requestBodyTruncated: true, responseBodyTruncated: true },
      ],
    });
    expect(response.status).toBe(200);
    const { recording: rec } = await response.json() as { recording: { id: string; dir: string } };
    const cache = join(rec.dir, "correlations.json");
    const network = join(rec.dir, "evidence", "network.jsonl");
    expect(JSON.parse(readFileSync(network, "utf8").trim().split("\n")[1])).toMatchObject({ request: { postDataTruncated: true }, body_truncated: true });

    const [summary, requests] = await Promise.all([
      readRecording(app, rec.id, "owner", {}),
      readRecording(app, rec.id, "owner", { part: "requests" }),
    ]);
    expect(summary).toContain("1 个接口的参数都有单一候选，1 处页面内容找到了响应字段");
    expect(requests).toMatch(/GET example\.test\/late[^\n]*（发生在第 3 步后） \[req-2\]$/);
    expect(requests).toContain("查询 `order` ← 第 1 步「订单号」的输入");
    expect(existsSync(cache)).toBe(true);
    utimesSync(cache, 1, 1);
    const cachedAt = statSync(cache).mtimeMs;

    const httpResult = await fetch(`${app.baseUrl}/api/remote/recordings/${rec.id}`, { headers: { authorization: `Bearer ${owner}` } });
    expect(httpResult.status).toBe(200);
    expect(await httpResult.json()).toMatchObject({ text: summary });
    expect(statSync(cache).mtimeMs).toBe(cachedAt);

    appendFileSync(network, JSON.stringify({
      id: "req-extra", page_id: "tab-7", started_ms: t + 200, finished_ms: t + 250,
      request: { method: "GET", url: "https://example.test/extra" }, response: { status: 200 },
      body: '{"status":"待确认","alternate":"已确认"}',
    }) + "\n");
    expect(await readRecording(app, rec.id, "owner", { part: "requests", filter: "req-extra" })).toContain("`alternate`（不唯一）");

    appendFileSync(join(rec.dir, "steps.jsonl"), JSON.stringify({
      id: 4, page_id: "tab-7", at_ms: t + 3400, kind: "mark", action: { text: "待确认" },
    }) + "\n");
    expect(await readRecording(app, rec.id, "owner", {})).toContain("2 处页面内容找到了响应字段");
  });

  it("puts the organizing message in a 关注's conversation, or only keeps it", async () => {
    const item = await upsertItem(app, undefined, { spaceId: "personal", title: "退款改造", kind: "todo" }, "user");
    const context = await saveContext(app, { kind: "item", itemId: item.id, name: "退款改造" });
    expect(context.conversationId).toBeTruthy();
    const into = await post({ goal: "看退款单", startUrl: "https://admin.example.test/refunds", steps: [recording.steps[0]], contextId: context.id });
    expect(into.status).toBe(200);
    expect(((await into.json()) as { conversationId: string }).conversationId).toBe(context.conversationId);

    const kept = await post({ goal: "只存着", steps: [recording.steps[0]], organize: false });
    const k = (await kept.json()) as { recording: { id: string }; conversationId: string | null };
    expect(k.conversationId).toBeNull();
    expect((await getRecording(app, k.recording.id)).conversationId).toBeNull();
    expect((await post({ steps: [], contextId: "ctx-none" })).status).toBe(404);
  });

  it("单份仍限 1000 步，分段只保存，同一段并发重试也只留一份", async () => {
    const steps = Array.from({ length: 1000 }, (_, i) => ({ ...recording.steps[0], at: t + i }));
    const plain = { steps, organize: false };
    const over = { ...plain, steps: [...steps, recording.steps[1]] };
    const segment = { index: 2, first: 1001, key: "a".repeat(64) };
    expect((await post(plain)).status).toBe(200);
    expect((await post(over)).status).toBe(400);
    expect((await post({ ...over, segment })).status).toBe(400);
    expect((await post({ ...recording, segment })).status).toBe(400);
    const part = { ...recording, segment, organize: false };
    expect((await post({ ...part, itemId: "item" })).status).toBe(400);
    expect((await post({ ...part, segment: { ...segment, index: 0 } })).status).toBe(400);
    const [first, retry] = await Promise.all([post(part), post(part)]);
    expect([first.status, retry.status]).toEqual([200, 200]);
    const { recording: saved, conversationId } = await first.json() as { recording: { id: string; dir: string; summary: unknown }; conversationId: string | null };
    expect(conversationId).toBeNull();
    expect(saved.summary).toMatchObject({ segment: { index: 2, first: 1001, last: 1006 }, actions: 5, marks: 1, screenshots: 1 });
    expect(await readRecording(app, saved.id, "owner", {})).toContain("原录制第 1001–1006 步");
    const draft = JSON.parse(await readRecording(app, saved.id, "owner", { part: "replay" }));
    expect(draft).toMatchObject({ segment: { index: 2, first: 1001, last: 1006 }, browser_steps: { recording: saved.id } });
    expect(draft.browser_steps.steps.find((s: { sourceStep: number }) => s.sourceStep === 3).value).toBe("{{input_3}}");
    expect(draft.note).toContain("在本段内重新编号");
    expect(await retry.json()).toMatchObject({ recording: { id: saved.id } });
    expect((await post(part, member)).status).toBe(403);
    expect(readFileSync(join(saved.dir, "steps.jsonl"), "utf8")).not.toContain("hunter2");
    expect(readFileSync(join(saved.dir, "evidence/network.jsonl"), "utf8")).not.toContain("abc-secret-token");
    // 沿用旧 key 也不能拿旧结果冒充当前内容，或改写已经入库的步骤。
    const changed = await post({ ...part, steps: part.steps.slice(0, 1) });
    expect(changed.status).toBe(200);
    expect(await changed.json()).not.toMatchObject({ recording: { id: saved.id } });
    expect((await getRecording(app, saved.id)).summary.actions).toBe(5);
    const another = await post({ ...part, segment: { ...segment, key: "b".repeat(64) } });
    expect(another.status).toBe(200);
    const next = await another.json() as { recording: { id: string } };
    expect(next.recording.id).toMatch(/^rec\w+$/);
    expect(next.recording.id).not.toBe(saved.id);
  });

  it("分段回执丢失后重试不重复记进演示，演示结束不追加", async () => {
    const demo = await startDemo(app, "owner", { goal: "核对订单" });
    const part = { ...recording, organize: false, demoId: demo.id, segment: { key: "a".repeat(64), index: 1, first: 1 } };
    // 在另一窗口单独保存的段不参与结束演示时按时间补收的录制。
    expect((await post({ ...part, demoId: undefined })).status).toBe(200);
    const r = await post(part);
    expect(r.status).toBe(200);
    expect(await post(part).then(response => response.json())).toEqual(await r.json());
    expect((await getDemo(app, demo.id, "owner")).entries.recording).toBe(1);
    expect((await post({ ...part, segment: { ...part.segment, index: 2, first: 7 } })).status).toBe(200);
    expect((await getDemo(app, demo.id, "owner")).entries.recording).toBe(2);
    await stopDemo(app, "owner", demo.id, "none");
    expect((await getDemo(app, demo.id, "owner")).entries.recording).toBe(2);
    expect((await post({ ...part, segment: { ...part.segment, index: 3, first: 13 } })).status).toBe(409);
  });

  it("is the owner's only, and takes only images", async () => {
    expect((await post({ goal: "x", steps: [] }, member)).status).toBe(403);
    const bad = await post({ steps: [{ ...recording.steps[4], screenshot: "s1" }], images: [{ key: "s1", data: Buffer.from("<svg/>").toString("base64") }], organize: false });
    expect(bad.status).toBe(400);
  });

  it("redacts like aad's redact_network, and twice is the same as once", () => {
    const url = "https://u:p@example.test/cb?code=xyz&returnTo=%2Fhome&q=1#frag";
    expect(redactUrl(url)).toBe("https://example.test/cb?code=%5BREDACTED%5D&returnTo=%5BREDACTED%5D&q=1");
    expect(redactUrl(redactUrl(url))).toBe(redactUrl(url));
    // A front-end route stays, without what follows its "?"; an OAuth fragment goes.
    expect(redactUrl("https://a.test/app#/orders/7?access_token=t")).toBe("https://a.test/app#/orders/7");
    expect(redactUrl("https://a.test/login#access_token=t")).toBe("https://a.test/login");
    expect(redactBody('{"user":{"password":"p","name":"小王"},"next":{"url":"https://x.test/?ticket=t"}}')).toBe('{"user":{"password":"[REDACTED]","name":"小王"},"next":{"url":"https://x.test/?ticket=%5BREDACTED%5D"}}');
    expect(redactBody("user=wang&passwd=123")).toBe("user=wang&passwd=[REDACTED]");
    expect(redactBody(redactBody("user=wang&passwd=123"))).toBe("user=wang&passwd=[REDACTED]");
    expect(redactBody("<html>secret page</html>")).toBe("[REDACTED OPAQUE BODY]");
  });
});
