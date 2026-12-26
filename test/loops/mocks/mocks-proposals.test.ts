import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../src/core/users.ts";
import { getMockSet, listMockSets } from "../../../src/loops/mocks/store.ts";
import type { AppEvent } from "../../../src/core/app.ts";
import { createRun, runUser } from "../../../src/kernel/agent/run/runs.ts";
import { createThread } from "../../../src/kernel/agent/session/threads.ts";

describe("Mock 提议", async () => {
  const app = await testApp();
  let server: Awaited<ReturnType<typeof startServer>>;
  const ctx: ToolContext = { app, userId: "owner", runId: null, spaceId: "demo", spaces: ["demo"], actor: "agent", tools: null };
  const events: AppEvent[] = [];
  let headers: { authorization: string };
  beforeAll(async () => {
    await createSpace(app, { id: "demo", name: "项目" });
    await createUser(app, { id: "reader", name: "用户" });
    await addMember(app, "demo", "reader", "reader");
    headers = { authorization: "Bearer " + await createApiToken(app, "reader", "test") };
    app.events.on("event", event => events.push(event));
    server = await startServer(app, { port: 0, quiet: true });
  });
  afterAll(async () => { await server.close(); app.db.close(); });
  const evidence = { reason: "按示例调整", from: { kind: "manual" } };
  const site = { host: "orders.example.test" };
  const scene = (id: string, label = id) => ({ ...evidence, kind: "scene", value: { id, label } });
  const propose = async (changes: unknown[], setId?: string) => {
    const r = await callTool(ctx, "propose_mock_change", { setId, changes });
    expect(r.isError, r.text).toBe(false);
    return JSON.parse(r.text) as { id: string; setId: string };
  };
  const make = () => propose([{ ...evidence, kind: "create", name: "项目场景", sites: [site] }, scene("empty")]);
  const url = (p: { id: string; setId: string }) => `/api/mocks/${p.setId}/proposals/${p.id}`;
  const accept = (p: { id: string; setId: string }) => server.inject({ method: "POST", url: url(p) + "/accept" });

  it("新建只出提议，用户可预览，只有可编辑者能接受", async () => {
    const p = await make();
    expect((await listMockSets(app, {})).find(s => s.id === p.setId)).toBeUndefined();
    expect(events).toContainEqual(expect.objectContaining({ entity: "mock-proposal", id: p.setId, proposalId: p.id, spaceId: "demo" }));
    expect((await server.inject({ headers, url: `/api/mocks/${p.setId}/proposals?proposal=${p.id}` })).json().result.name).toBe("项目场景");
    expect((await server.inject({ headers, method: "POST", url: url(p) + "/accept" })).statusCode).toBe(403);
    expect((await accept(p)).json()).toMatchObject({ status: "accepted", revision: 1 });
    expect((await getMockSet(app, p.setId)).content.scenes[0].from).toEqual(evidence.from);
    expect((await accept(p)).statusCode).toBe(409);
    const partial = await callTool(ctx, "read_mock_set", { id: p.setId, scene: "empty" });
    expect(JSON.parse(partial.text)).toMatchObject({ revision: 1, value: { id: "empty" } });
    expect(JSON.parse(partial.text)).not.toHaveProperty("content");
    const hidden = await callTool({ ...ctx, spaces: ["personal"] }, "read_mock_set", { id: p.setId });
    expect(hidden.isError).toBe(true);
  });

  it("不同条目可以在新版重试，目标发生变化则保留待处理提议", async () => {
    const p = await make();
    await accept(p);
    const first = await propose([scene("empty", "空列表")], p.setId);
    const other = await propose([scene("full")], p.setId);
    const conflicting = await propose([scene("empty", "另一个名字")], p.setId);
    expect((await accept(first)).json().revision).toBe(2);
    expect((await accept(other)).json().revision).toBe(3);
    const conflict = await accept(conflicting);
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({ revision: 3 });
    const pending = (await server.inject({ url: `/api/mocks/${p.setId}/proposals` })).json().proposals;
    expect(pending.map((v: {id: string}) => v.id)).toEqual([conflicting.id]);
    expect((await server.inject({ method: "POST", url: url(conflicting) + "/reject" })).json().status).toBe("rejected");
    expect((await getMockSet(app, p.setId)).revision).toBe(3);
  });

  it("追加子项时保留同批原始改动和出处，集删除后不能再接受", async () => {
    const parent = "orders";
    const p = await propose([{ ...evidence, kind: "create", name: "订单", sites: [] },
      { ...evidence, kind: "interface", value: { id: parent, label: "订单", match: { method: "GET", path: "/orders" }, variants: [] } },
      { ...evidence, kind: "variant", interface: parent, value: { id: "ok", label: "示例", body: [] } },
      { ...evidence, kind: "dimension", value: { id: "rows", label: "数量", values: [] } },
      { ...evidence, kind: "dimensionValue", dimension: "rows", value: { id: "none", label: "空", variants: { orders: "ok" } } }]);
    const { result, changes } = (await server.inject({ url: `/api/mocks/${p.setId}/proposals?proposal=${p.id}` })).json();
    expect(changes[1].value.variants).toEqual([]);
    expect(result.content.interfaces[0].variants[0].from).toEqual(evidence.from);
    expect(result.content.dimensions[0].values[0].from).toEqual(evidence.from);
    await accept(p);
    const pending = await propose([scene("late")], p.setId);
    await server.inject({ method: "DELETE", url: "/api/mocks/" + p.setId });
    expect((await accept(pending)).statusCode).toBe(409);
  });

  it("提议先验证全部引用，缺来源或试套失败时整份不写", async () => {
    const p = await make();
    await accept(p);
    for (const change of [{ kind: "scene", value: { id: "x", label: "x" } },
      { ...scene("x"), value: { id: "x", label: "x", switches: ["unknown"] } }]) {
      const r = await callTool(ctx, "propose_mock_change", { setId: p.setId, changes: [change] });
      expect(r.isError).toBe(true);
    }
    expect((await server.inject({ url: `/api/mocks/${p.setId}/proposals` })).json().proposals).toEqual([]);
    expect((await getMockSet(app, p.setId)).revision).toBe(1);
  });
  it("不同运行和后续轮的提议以原 Mock 对话关联，列表、预览、处理结果和事件一致", async () => {
    const original = await createThread(app, { userId: "owner", spaceId: "personal", channel: "mock-assist" });
    const work = await createThread(app, { userId: "owner", spaceId: "demo", channel: "web", parentId: original.id });
    const child = await createThread(app, { userId: "owner", spaceId: "demo", channel: "web", parentId: work.id });
    const assistRun = await createRun(app, { userId: "owner", kind: "ask", title: "Mock 提问", input: { conversationId: original.id } });
    const delegated = await createRun(app, { userId: await runUser(app, assistRun.id), kind: "agent", title: "Mock 草拟", parentId: assistRun.id, input: { threadId: child.id } });
    const proposed = await callTool({ ...ctx, runId: delegated.id }, "propose_mock_change", {
      changes: [{ ...evidence, kind: "create", name: "对话关联", sites: [] }, scene("new")],
    });
    expect(proposed.isError, proposed.text).toBe(false);
    const p = JSON.parse(proposed.text);
    expect(p.conversationId).toBe(original.id);
    const meta = { conversationId: original.id, runId: delegated.id };
    expect(delegated.id).not.toBe(assistRun.id);
    expect((await server.inject(`/api/mocks/${p.setId}/proposals`)).json().proposals[0]).toMatchObject(meta);
    expect((await server.inject(`/api/mocks/${p.setId}/proposals?proposal=${p.id}`)).json()).toMatchObject(meta);
    expect(events).toContainEqual(expect.objectContaining({ entity: "mock-proposal", proposalId: p.id, ...meta }));
    expect((await accept(p)).json()).toMatchObject({ status: "accepted", ...meta });
    const later = await createRun(app, { userId: "owner", kind: "ask", title: "Mock 续改", input: { conversationId: original.id } });
    const proposal = await callTool({ ...ctx, runId: later.id }, "propose_mock_change", { setId: p.setId, changes: [scene("later")] });
    const next = JSON.parse(proposal.text);
    expect(next.conversationId).toBe(original.id);
    expect((await server.inject({ method: "POST", url: url(next) + "/reject" })).json()).toMatchObject({
      status: "rejected", conversationId: original.id, runId: later.id,
    });
    expect(events.filter(e => e.type === "changed" && e.entity === "mock-proposal" && e.proposalId === next.id)).toHaveLength(2);
    expect(events.at(-1)).toMatchObject({ entity: "mock-proposal", proposalId: next.id, conversationId: original.id, runId: later.id });
  });

  it("没有对话来源的提议显式返回 conversationId=null", async () => {
    const p = await make();
    expect((await server.inject(`/api/mocks/${p.setId}/proposals`)).json().proposals[0].conversationId).toBeNull();
    expect((await server.inject(`/api/mocks/${p.setId}/proposals?proposal=${p.id}`)).json().conversationId).toBeNull();
    expect(events.at(-1)).toMatchObject({ entity: "mock-proposal", proposalId: p.id, conversationId: null });
  });
});
