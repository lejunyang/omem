import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testApp } from "./helpers.ts";
import { startServer } from "../src/server/http.ts";
import { callTool, type ToolContext } from "../src/agents/tools.ts";
import { createSpace } from "../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../src/core/users.ts";
import { getMockSet, listMockSets } from "../src/mocks/store.ts";
import type { AppEvent } from "../src/core/app.ts";

describe("Mock 提议", () => {
  const app = testApp();
  let server: Awaited<ReturnType<typeof startServer>>;
  const ctx: ToolContext = { app, userId: "owner", runId: null, spaceId: "demo", spaces: ["demo"], actor: "agent", tools: null };
  const events: AppEvent[] = [];
  let headers: { authorization: string };
  beforeAll(async () => {
    createSpace(app, { id: "demo", name: "项目" });
    createUser(app, { id: "reader", name: "读者" });
    addMember(app, "demo", "reader", "reader");
    headers = { authorization: "Bearer " + createApiToken(app, "reader", "test") };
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

  it("新建只出提议，读者可预览，只有可编辑者能接受", async () => {
    const p = await make();
    expect(listMockSets(app, {}).find(s => s.id === p.setId)).toBeUndefined();
    expect(events).toContainEqual(expect.objectContaining({ entity: "mock-proposal", id: p.setId, proposalId: p.id, spaceId: "demo" }));
    expect((await server.inject({ headers, url: `/api/mocks/${p.setId}/proposals?proposal=${p.id}` })).json().result.name).toBe("项目场景");
    expect((await server.inject({ headers, method: "POST", url: url(p) + "/accept" })).statusCode).toBe(403);
    expect((await accept(p)).json()).toMatchObject({ status: "accepted", revision: 1 });
    expect(getMockSet(app, p.setId).content.scenes[0].from).toEqual(evidence.from);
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
    expect(getMockSet(app, p.setId).revision).toBe(3);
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
    expect(getMockSet(app, p.setId).revision).toBe(1);
  });
});
