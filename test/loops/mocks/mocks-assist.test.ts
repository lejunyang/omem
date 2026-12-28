import Fastify from "fastify";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ask } from "../../../src/kernel/agent/jobs.ts";
import { addMessage, getThread, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { one } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { HttpError } from "../../../src/core/util.ts";
import { registerMockAssistRoute } from "../../../src/loops/mocks/assist.ts";
import { decideProposal, proposeMockChange } from "../../../src/loops/mocks/proposals.ts";
import { saveMockSet } from "../../../src/loops/mocks/store.ts";
import { browserBridge } from "../../../src/adapters/remote/bridge/browser-bridge.ts";
import { browserOrigin } from "../../../src/adapters/remote/browser/browser-tools.ts";
import { testApp } from "../../helpers.ts";

vi.mock("../../../src/kernel/agent/jobs.ts", async importOriginal => ({
  ...await importOriginal<typeof import("../../../src/kernel/agent/jobs.ts")>(),
  ask: vi.fn(),
}));

describe("Mock 采样和对话", async () => {
  const app = await testApp();
  const server = Fastify({ bodyLimit: 8 * 1024 * 1024 });
  server.setErrorHandler((error, _req, reply) => reply.code(error instanceof HttpError ? error.status : 500).send({ error: String(error) }));
  registerMockAssistRoute(server, app, req => String(req.headers["x-test-user"]));
  afterAll(async () => { await server.close(); app.db.close(); });
  beforeEach(() => {
    vi.mocked(ask).mockReset().mockImplementation(async (_, input) => ({
      conversationId: input.conversationId!, runId: "run-test", messageId: "msg-test", merged: false, reply: null,
    }));
  });

  const space = (await createSpace(app, { id: "sample-project", name: "项目 A", kind: "repo" })).id;
  for (const id of ["member-a", "member-b", "guest", "reader"]) await createUser(app, { id, name: id });
  for (const id of ["member-a", "member-b"]) await addMember(app, space, id, "contributor");
  await addMember(app, space, "reader", "reader");
  const set = await saveMockSet(app, {
    name: "订单样本", repo: space, sites: [{ host: "shop.example.test" }],
    content: { interfaces: [], dimensions: [], switches: [], flows: [], scenes: [] },
  }, { space, user: "owner", baseRevision: 0, note: "新建" });
  const url = "https://shop.example.test/orders";
  const sample = { method: "GET", url, status: 200, contentType: "application/json" };
  const post = (fields: Record<string, unknown>, user = "member-a") => server.inject({
    method: "POST", url: "/api/mocks/assist", headers: { "x-test-user": user },
    payload: { pageUrl: url, text: "列出三条订单", samples: [], ...fields },
  });
  const sourceCount = async () => (await one<{ n: number }>(app.db, "select count(*) n from sources"))!.n;

  it("本人的已登记浏览器沿用消息上下文，标签页留给助手选择", async () => {
    browserBridge(app, "owner").hello({ browserId: "browser-a", name: "浏览器 A", version: "1", sites: ["shop.example.test"], capabilities: [] });
    const response = await post({ browser: "browser-a", pageTitle: "订单", pageUrl: url + "?token=secret" }, "owner");
    expect(response.statusCode).toBe(200);
    expect(response.json()).not.toHaveProperty("browserIgnored");
    const origin = vi.mocked(ask).mock.calls[0][1].meta?.browser;
    expect(browserOrigin.parse(origin)).toEqual({ id: "browser-a", url: url + "?token=%5BREDACTED%5D", title: "订单" });
    expect(origin).not.toHaveProperty("tabId");
  });

  it("未知和其他用户的浏览器仍正常发问，并说明已忽略", async () => {
    browserBridge(app, "owner").hello({ browserId: "browser-owner", name: "浏览器", version: "1", sites: [], capabilities: [] });
    for (const [user, browser] of [["owner", "unknown"], ["member-a", "browser-owner"]]) {
      const response = await post({ browser }, user);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ runId: "run-test", browserIgnored: expect.stringContaining("已忽略") });
      expect(vi.mocked(ask).mock.lastCall?.[1].meta).not.toHaveProperty("browser");
    }
  });

  it("保留可读的样本与出处，二次遮盖地址、正文和站点线索，本人原话放最后", async () => {
    const text = "  保留真实的状态值\n加一个空列表。 ";
    const result = await post({
      setId: set.id, sceneId: "empty", text, pageTitle: "订单列表", pageUrl: url + "?token=page-secret",
      samples: [{ ...sample, method: "post", url: url + "?key=1&token=url-secret",
        requestBody: "a=1&password=form-secret", responseBody: '{"data":{"count":3,"apiKey":"json-secret"}}', truncated: true },
      { ...sample, responseBody: "<html>opaque-secret</html>" }],
      clues: { scripts: ["/assets/app.js?ticket=script-secret"], apiPaths: ["/api/orders?token=path-secret"] },
    });
    expect(result.statusCode).toBe(200);
    const { conversationId } = result.json();
    expect(result.json()).toEqual({ conversationId, runId: "run-test" });
    const [, turn] = vi.mocked(ask).mock.calls[0];
    expect(turn).toMatchObject({ conversationId, userId: "member-a" });
    expect(turn.text.endsWith(text)).toBe(true);
    for (const context of [set.id, "当前场景：empty", "目标空间：" + space, "仓库：" + space]) expect(turn.text).toContain(context);
    const source = (await one<{ space_id: string; text: string }>(app.db, "select space_id,text from sources where id=?",
      turn.text.match(/src:(\w+)/)![1]))!;
    expect(source.space_id).toBe("personal-member-a");
    expect(source.text + turn.text).not.toContain("-secret");
    const material = JSON.parse(source.text);
    expect(material).toMatchObject({ pageTitle: "订单列表", pageUrl: expect.stringContaining("%5BREDACTED%5D"),
      at: expect.any(String), samples: [
        { method: "POST", requestBody: "a=1&password=[REDACTED]", truncated: true, status: 200 },
        { responseBody: "[REDACTED OPAQUE BODY]" },
      ] });
    expect(JSON.parse(material.samples[0].responseBody)).toEqual({ data: { count: 3, apiKey: "[REDACTED]" } });
    expect(material.scripts[0]).toContain("/assets/app.js");
    expect(material.apiPaths[0]).toContain("/api/orders");
  });

  it("同一集的重复和并发请求复用本人的会话，多名成员的对话各自归入个人空间", async () => {
    const ids = async (user: string) => Promise.all([1, 2].map(async () => {
      const response = await post({ setId: set.id }, user);
      expect(response.statusCode).toBe(200);
      return response.json().conversationId as string;
    }));
    const [a, a2] = await ids("member-a"), [b, b2] = await ids("member-b");
    expect(a).toEqual(a2);
    expect(b).toEqual(b2);
    expect(a).not.toEqual(b);
    expect(await getThread(app, a)).toMatchObject({ spaceId: "personal-member-a", userId: "member-a" });
    expect(await getThread(app, b)).toMatchObject({ spaceId: "personal-member-b", userId: "member-b" });
    expect(await one(app.db, "select conversation_id from mock_sets where id=?", set.id)).toEqual({ conversation_id: a });
    expect((await post({ setId: set.id }, "member-a")).json().conversationId).toBe(a);
  });

  it("还没有集时照站点找到空间与仓库，新建提议接受后回到发起对话", async () => {
    const initial = await post({});
    expect(initial.statusCode).toBe(200);
    const conversationId = initial.json().conversationId;
    const [, turn] = vi.mocked(ask).mock.calls[0];
    for (const hint of ["还没有集", "目标空间：" + space, "仓库：" + space]) expect(turn.text).toContain(hint);
    const draft = await proposeMockChange(app, { changes: [
      { kind: "create", name: "新场景", sites: [], repo: null, from: { kind: "manual" }, reason: "新增" },
    ] }, space, null, conversationId);
    await decideProposal(app, draft.setId, draft.id, "member-a", true);
    expect((await post({ setId: draft.setId }, "member-b")).json().conversationId).not.toBe(conversationId);
    expect((await post({ setId: draft.setId })).json().conversationId).toBe(conversationId);
  });

  it("识别不了站点也能带样本发问", async () => {
    const result = await post({ pageUrl: "http://localhost:3000/demo", samples: [sample] });
    expect(result.statusCode).toBe(200);
    expect(vi.mocked(ask).mock.calls[0][1].text).toContain("还没有集");
  });

  it("fresh 新建当前对话，后续续接新的，旧对话和其他成员的当前对话保留", async () => {
    const isolated = await saveMockSet(app, {
      name: "新对话样本", repo: null, sites: [], content: { interfaces: [], dimensions: [], switches: [], flows: [], scenes: [] },
    }, { space, user: "owner", baseRevision: 0, note: "新建" });
    const first = (await post({ setId: isolated.id })).json().conversationId;
    const other = (await post({ setId: isolated.id }, "member-b")).json().conversationId;
    const oldMessage = await addMessage(app, first, "user", "保留这条旧需求");
    const fresh = await post({ setId: isolated.id, fresh: true });
    expect(fresh.statusCode).toBe(200);
    const current = fresh.json().conversationId;
    expect(current).not.toBe(first);
    expect(current).not.toBe(other);
    expect((await post({ setId: isolated.id })).json().conversationId).toBe(current);
    expect((await post({ setId: isolated.id, fresh: false })).json().conversationId).toBe(current);
    expect((await post({ setId: isolated.id }, "member-b")).json().conversationId).toBe(other);
    expect(await getThread(app, current)).toMatchObject({ userId: "member-a", spaceId: "personal-member-a", status: "active" });
    expect(await getThread(app, first)).toMatchObject({ userId: "member-a", status: "archived" });
    expect((await threadMessages(app, first)).map(m => m.id)).toContain(oldMessage);
    const next = (await post({ setId: isolated.id, fresh: true })).json().conversationId;
    expect(next).not.toBe(current);
    expect((await post({ setId: isolated.id })).json().conversationId).toBe(next);
    expect((await getThread(app, current)).id).toBe(current);
    expect(await one(app.db, "select conversation_id from mock_sets where id=?", isolated.id)).toEqual({ conversation_id: first });
  });

  it("从无集对话接受的新集，fresh 后也优先续接新的而非最初对话", async () => {
    const original = (await post({})).json().conversationId;
    const draft = await proposeMockChange(app, { changes: [
      { kind: "create", name: "旧对话创建", sites: [], repo: null, from: { kind: "manual" }, reason: "新增" },
    ] }, space, null, original);
    await decideProposal(app, draft.setId, draft.id, "member-a", true);
    const fresh = (await post({ setId: draft.setId, fresh: true })).json().conversationId;
    expect(fresh).not.toBe(original);
    expect((await post({ setId: draft.setId })).json().conversationId).toBe(fresh);
    expect((await getThread(app, original)).id).toBe(original);
  });

  it("拒绝超量样本、超长正文和线索，数量与长度的上限仍可用", async () => {
    const before = await sourceCount();
    for (const body of [{ browser: "a".repeat(129) }, { browser: 1 }, { fresh: "true" }, { samples: Array(61).fill(sample) }, { samples: [{ ...sample, requestBody: "a".repeat(32769) }] },
      { samples: [{ ...sample, responseBody: "b".repeat(32769) }] }, { clues: { scripts: Array(61).fill("a.js") } },
      { clues: { apiPaths: ["/" + "a".repeat(2048)] } }]) expect((await post(body)).statusCode).toBe(400);
    expect(ask).not.toHaveBeenCalled();
    expect(await sourceCount()).toBe(before);
    const samples = Array(60).fill(sample);
    samples[0] = { ...sample, responseBody: "x".repeat(32768) };
    expect((await post({ samples })).statusCode).toBe(200);
  });

  it("拒绝不可访问的集、空间和不一致的空间，拒绝时不留材料", async () => {
    const before = await sourceCount();
    expect((await post({ setId: set.id }, "guest")).statusCode).toBe(404);
    expect((await post({ setId: set.id }, "reader")).statusCode).toBe(403);
    expect((await post({ space }, "guest")).statusCode).toBe(403);
    expect((await post({ setId: set.id, space: "personal-member-a" })).statusCode).toBe(400);
    expect(ask).not.toHaveBeenCalled();
    expect(await sourceCount()).toBe(before);
  });
});
