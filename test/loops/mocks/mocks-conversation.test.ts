import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ask } from "../../../src/kernel/agent/jobs.ts";
import { addMessage, createThread } from "../../../src/kernel/agent/session/threads.ts";
import { one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../src/core/users.ts";
import { decideProposal, proposeMockChange } from "../../../src/loops/mocks/proposals.ts";
import { saveMockSet } from "../../../src/loops/mocks/store.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp } from "../../helpers.ts";
import { queryPlan } from "../../db-backends.ts";

vi.mock("../../../src/kernel/agent/jobs.ts", async importOriginal => ({
  ...await importOriginal<typeof import("../../../src/kernel/agent/jobs.ts")>(), ask: vi.fn(),
}));

describe("读取 Mock 当前对话", async () => {
  const app = await testApp();
  app.config.auth.enabled = true;
  const space = (await createSpace(app, { id: "project-a", name: "项目 A" })).id;
  const otherSpace = (await createSpace(app, { id: "project-b", name: "项目 B" })).id;
  const tokens: Record<string, string> = {};
  for (const id of ["member-a", "member-b", "guest"]) {
    await createUser(app, { id, name: id });
    tokens[id] = await createApiToken(app, id, "浏览器测试");
  }
  for (const user of ["member-a", "member-b"]) await addMember(app, space, user, "contributor");
  const server = await startServer(app, { port: 0, quiet: true });
  afterAll(async () => { await server.close(); app.db.close(); });
  beforeEach(() => {
    vi.mocked(ask).mockReset().mockImplementation(async (_, input) => {
      await addMessage(app, input.conversationId!, "user", input.text, null, input.meta);
      return { conversationId: input.conversationId!, runId: "run-test", messageId: "msg-test", merged: false, reply: null };
    });
  });
  const headers = (user = "member-a") => ({ authorization: `Bearer ${tokens[user]}`, "x-forwarded-for": "203.0.113.9" });
  const newSet = async () => (await saveMockSet(app, { name: "订单", repo: null, sites: [],
    content: { interfaces: [], dimensions: [], switches: [], flows: [], scenes: [] },
  }, { space, user: "owner", baseRevision: 0, note: "新建" })).id;
  const post = async (setId?: string, fresh?: boolean, user = "member-a") => {
    const response = await server.inject({ method: "POST", url: "/api/mocks/assist", headers: headers(user),
      payload: { setId, fresh, pageUrl: "https://shop.example.test/orders", text: "三条订单", samples: [] } });
    expect(response.statusCode).toBe(200);
    return response.json().conversationId as string;
  };
  const read = (url: string, user = "member-a") => server.inject({ method: "GET", url, headers: headers(user) });
  const proposal = (setId: string | undefined, conversationId: string, target = space) => proposeMockChange(app, {
    setId, changes: setId ? [{ kind: "sites", sites: [], from: { kind: "manual" }, reason: "改站点" }]
      : [{ kind: "create", name: "新集", repo: null, sites: [], from: { kind: "manual" }, reason: "新建" }],
  }, target, null, conversationId);

  it("空返回不创建对话、材料或运行，未知和不可读的集返回 404", async () => {
    const id = await newSet();
    const before = (await one<{ n: number }>(app.db, "select count(*) n from conversations"))!.n;
    for (const url of [`/api/mocks/${id}/conversation`, "/api/mocks/conversation"]) {
      const response = await read(url);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ conversationId: null, messages: [], proposals: [] });
    }
    expect((await one<{ n: number }>(app.db, "select count(*) n from conversations"))!.n).toBe(before);
    expect(ask).not.toHaveBeenCalled();
    expect((await read("/api/mocks/unknown/conversation")).statusCode).toBe(404);
    expect((await read(`/api/mocks/${id}/conversation`, "guest")).statusCode).toBe(404);
  });

  it("按集和用户读取原话、助手回答和这段对话的待处理提议，fresh 后只读新对话", async () => {
    const id = await newSet();
    const first = await post(id), other = await post(id, false, "member-b");
    await addMessage(app, first, "assistant", "订单已准备");
    const own = await proposal(id, first), theirs = await proposal(id, other);
    const response = await read(`/api/mocks/${id}/conversation`);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ conversationId: first, messages: [
      { role: "user", text: "三条订单", at: expect.any(String) },
      { role: "assistant", text: "订单已准备", at: expect.any(String) },
    ] });
    expect(response.json().messages[0]).not.toHaveProperty("runId");
    expect(response.json().proposals).toEqual([{ id: own.id, setId: id, baseRevision: 1, status: "pending", runId: null,
      conversationId: first, createdAt: expect.any(String) }]);
    const fresh = await post(id, true);
    expect(fresh).not.toBe(first);
    const current = (await read(`/api/mocks/${id}/conversation`)).json();
    expect(current.conversationId).toBe(fresh);
    expect(current.messages).toHaveLength(1);
    expect(current.proposals).toEqual([]);
    expect((await read(`/api/mocks/${id}/conversation`, "member-b")).json().proposals[0].id).toBe(theirs.id);
    expect((await read(`/api/mocks/conversation?conversationId=${first}`)).json().conversationId).toBeNull();
  });

  it("无集对话用查询参数读取，接受新集后按集读取同一对话", async () => {
    const cid = await post();
    const draft = await proposal(undefined, cid);
    const url = `/api/mocks/conversation?conversationId=${cid}`;
    expect((await read(url)).json()).toMatchObject({ conversationId: cid, proposals: [{ id: draft.id }] });
    await decideProposal(app, draft.setId, draft.id, "member-a", true);
    expect((await read(`/api/mocks/${draft.setId}/conversation`)).json()).toMatchObject({ conversationId: cid, proposals: [] });
    const fresh = await post(undefined, true);
    expect((await read(`/api/mocks/conversation?conversationId=${fresh}`)).json().conversationId).toBe(fresh);
  });

  it("只返回最近 50 条本人和助手的话，内部记录不占名额，正文最多 16000 单位", async () => {
    const cid = await post();
    const at = "2026-12-01T12:00:00.000Z";
    await run(app.db, "update messages set created_at='2026-12-01T11:00:00.000Z' where conversation_id=?", cid);
    for (let i = 0; i < 65; i++) await run(app.db, `insert into messages(id,conversation_id,role,text,created_at)
      values(?,?,'user',?,?)`, `bounded-${i}`, cid, `订单 ${i}`, at);
    for (let i = 0; i < 60; i++) await run(app.db, `insert into messages(id,conversation_id,role,text,meta,created_at)
      values(?,?,'assistant','内部记录','{"record":true}',?)`, `record-${i}`, cid, at);
    for (const [id, role, meta] of [["wake", "assistant", { wake: {} }], ["progress", "assistant", { progressOnly: true }],
      ["tool", "tool", {}], ["other-user", "user", { userId: "member-b" }]] as const)
      await run(app.db, "insert into messages(id,conversation_id,role,text,meta,created_at) values(?,?,?,'不返回',?,?)", id, cid, role, JSON.stringify(meta), at);
    await run(app.db, "insert into messages(id,conversation_id,role,text,run_id,created_at) values('long',?,'assistant',?,'run-test',?)", cid, "😀".repeat(16001), at);
    const response = (await read(`/api/mocks/conversation?conversationId=${cid}`)).json();
    expect(response.messages).toHaveLength(50);
    expect(response.messages[0].text).toBe("订单 16");
    expect(response.messages.at(-2).text).toBe("订单 64");
    expect(response.messages.at(-1)).toMatchObject({ role: "assistant", text: "😀".repeat(8000), at, runId: "run-test" });
    expect(response.messages.some((m: { text: string }) => m.text === "不返回" || m.text === "内部记录")).toBe(false);
  });

  it("查询参数不能读取别人的、其他渠道或其他空间的会话；撤销集空间权限后不可读", async () => {
    const id = await newSet(), cid = await post(id);
    const wrongChannel = (await createThread(app, { spaceId: "personal-member-a", userId: "member-a", channel: "web" })).id;
    const wrongSpace = (await createThread(app, { spaceId: space, userId: "member-a", channel: "mock-assist" })).id;
    for (const conversation of [cid, wrongChannel, wrongSpace, "unknown"]) {
      const user = conversation === cid ? "member-b" : "member-a";
      expect((await read(`/api/mocks/conversation?conversationId=${conversation}`, user)).json()).toEqual({ conversationId: null, messages: [], proposals: [] });
    }
    await run(app.db, "delete from space_members where space_id=? and user_id='member-a'", space);
    expect((await read(`/api/mocks/${id}/conversation`)).statusCode).toBe(404);
    await addMember(app, space, "member-a", "contributor");
    expect((await read("/api/mocks/conversation?conversationId=" + "a".repeat(101))).statusCode).toBe(400);
    expect((await read(`/api/mocks/${id}/conversation?conversationId=${cid}`)).statusCode).toBe(400);
  });

  it("本地对话的提议按空间过滤、最多 100 条，按索引取而不扫其他对话", async () => {
    const cid = await post();
    const hidden = await proposal(undefined, cid, otherSpace);
    for (let i = 0; i < 105; i++) await proposal(undefined, cid);
    const response = (await read(`/api/mocks/conversation?conversationId=${cid}`)).json();
    expect(response.proposals).toHaveLength(100);
    expect(response.proposals.some((p: { id: string }) => p.id === hidden.id)).toBe(false);
    const plan = await queryPlan(app.db, `select id from mock_proposals
      where conversation_id=? and status='pending' order by id limit 100`, [cid], ["mock_proposals_conversation"]);
    if (plan.sqlite !== null) expect(plan.sqlite).toContain("mock_proposals_conversation");
  });
});
