import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../src/core/users.ts";
import { run } from "../../../src/core/db.ts";
import { can } from "../../../src/kernel/identity/permissions.ts";
import { encodeProposalCursor, listMergedProposals } from "../../../src/kernel/proposals/repository.ts";
import { findProposalKind, listProposalKinds } from "../../../src/kernel/proposals/registry.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { mockChangeProposalKind as kind } from "../../../src/loops/mocks/proposal-provider.ts";
import { getMockSet } from "../../../src/loops/mocks/store.ts";

describe("Mock 原表 provider", async () => {
  const app = await testApp(), caller = { userId: "editor", runId: null };
  const ctx: ToolContext = { app, userId: "owner", runId: null, spaceId: "demo", spaces: ["demo"], actor: "agent", tools: null };
  let server: Awaited<ReturnType<typeof startServer>>, headers: { authorization: string };
  const evidence = { reason: "调整示例", from: { kind: "manual" } };
  const scene = (id: string, label = id) => ({ ...evidence, kind: "scene", value: { id, label } });
  const propose = async (changes: unknown[], setId?: string) => {
    const result = await callTool(ctx, "propose_mock_change", { changes, setId });
    expect(result.isError, result.text).toBe(false);
    return JSON.parse(result.text) as { id: string; setId: string };
  };
  const make = () => propose([{ ...evidence, kind: "create", name: "项目 A 场景", sites: [] }, scene("empty")]);
  const read = async (id: string) => (await kind.read(app, id, caller)).proposal;
  const accept = (p: { id: string; setId: string }) => server.inject({ method: "POST", headers, url: `/api/mocks/${p.setId}/proposals/${p.id}/accept` });

  beforeAll(async () => {
    await createSpace(app, { id: "demo", name: "项目 A" });
    for (const id of ["editor", "reader", "outsider"]) await createUser(app, { id, name: id });
    await addMember(app, "demo", "editor", "editor");
    await addMember(app, "demo", "reader", "reader");
    headers = { authorization: "Bearer " + await createApiToken(app, "editor", "test") };
    server = await startServer(app, { port: 0, quiet: true });
  });
  afterAll(async () => { await server.close(); app.db.close(); });

  it("旧 HTTP 采纳与 provider 采纳回读同一原表，身份缺失原样返回", async () => {
    const p = await make(), detail = await kind.read(app, p.id, caller);
    expect(await can(app, caller.userId, "space.manage", "demo")).toBe(false);
    expect(detail.actions).toEqual(["adopt", "reject"]);
    expect(detail.proposal).toMatchObject({ state: "pending", nativeState: "pending", origin: { userId: null }, decided: null, decision: null });
    expect(await kind.decision(app, detail.proposal)).toBeNull();
    expect(detail.diff[0]).toMatchObject({ before: null });
    expect(detail.originView).toMatchObject({ setId: p.setId });
    expect((await accept(p)).json()).toMatchObject({ status: "accepted", revision: 1 });
    const applied = await read(p.id);
    expect(applied).toMatchObject({ state: "applied", nativeState: "accepted", decided: null, resultRefs: [`mock:${p.setId}`] });
    expect(applied.version).not.toBe(detail.proposal.version);
    const next = await propose([scene("full")], p.setId);
    expect((await kind.adopt!(app, await read(next.id), caller)).state).toBe("applied");
    const old = await server.inject(`/api/mocks/${p.setId}/proposals?proposal=${next.id}`);
    expect(old.json().status).toBe("accepted");
    expect((await getMockSet(app, p.setId)).revision).toBe(2);
  });

  it("未触及条目套新版，同条 guard 返回 409 并保留 pending", async () => {
    const p = await make(); await accept(p);
    const first = await propose([scene("empty", "新名字")], p.setId);
    const other = await propose([scene("full")], p.setId), stale = await read(other.id);
    const conflict = await propose([scene("empty", "另一个名字")], p.setId);
    await kind.adopt!(app, await read(first.id), caller);
    expect((await kind.adopt!(app, stale, caller)).state).toBe("applied");
    await expect(kind.adopt!(app, await read(conflict.id), caller)).rejects.toMatchObject({ status: 409 });
    expect((await read(conflict.id)).state).toBe("pending");
    expect((await getMockSet(app, p.setId)).content.scenes.map(s => s.label)).toEqual(["新名字", "full"]);
    await kind.reject!(app, await read(conflict.id), caller, "保留当前条目");
    expect((await server.inject(`/api/mocks/${p.setId}/proposals?proposal=${conflict.id}`)).json().status).toBe("rejected");
  });

  it("只读者不能采纳或拒绝，不可读空间隐藏记录", async () => {
    const p = await make(), proposal = await read(p.id), reader = { userId: "reader", runId: null };
    expect((await kind.read(app, p.id, reader)).actions).toEqual([]);
    await expect(kind.adopt!(app, proposal, reader)).rejects.toMatchObject({ status: 403 });
    await expect(kind.reject!(app, proposal, reader, "拒绝")).rejects.toMatchObject({ status: 403 });
    const outsider = { userId: "outsider", runId: null };
    await expect(kind.read(app, p.id, outsider)).rejects.toMatchObject({ status: 404 });
    expect((await kind.list(app, { limit: 10 }, outsider)).entries).toEqual([]);
    expect((await read(p.id)).state).toBe("pending");
  });

  it("旧入口处理后旧版本动作冲突，删除集后仍能读和拒绝", async () => {
    const p = await make(), original = await read(p.id); await accept(p);
    await expect(kind.adopt!(app, original, caller)).rejects.toMatchObject({ statusCode: 409 });
    const next = await propose([scene("later")], p.setId);
    await server.inject({ method: "DELETE", url: `/api/mocks/${p.setId}` });
    expect((await kind.read(app, next.id, caller)).diff[0].before).toContain("empty");
    await expect(kind.adopt!(app, await read(next.id), caller)).rejects.toMatchObject({ status: 409 });
    expect((await kind.reject!(app, await read(next.id), caller, "已删除")).state).toBe("rejected");
  });

  it("统一游标按时间及 id 分页，过滤状态、空间与种类", async () => {
    const created = [await make(), await make(), await make()];
    for (const p of created) await run(app.db, "update mock_proposals set created_at=? where id=?", "2099-01-01T00:00:00.000Z", p.id);
    const first = await kind.list(app, { limit: 2, state: "pending", space: "demo" }, caller);
    expect(first.entries.map(p => p.ref.id)).toEqual(created.map(p => p.id).sort().slice(0, 2));
    const next = await kind.list(app, { limit: 1, cursor: first.next!, state: "pending" }, caller);
    expect(next.entries[0].ref.id).toBe(created.map(p => p.id).sort()[2]);
    const earlier = encodeProposalCursor({ ...first.entries[0], ref: { kind: "aaa", id: "z" } });
    expect((await kind.list(app, { limit: 1, cursor: earlier }, caller)).entries[0].ref.id).toBe(created.map(p => p.id).sort()[0]);
    expect((await kind.list(app, { limit: 10, state: "applied" }, caller)).entries.every(p => p.nativeState === "accepted")).toBe(true);
    expect((await kind.list(app, { limit: 10, space: "personal" }, caller)).entries).toEqual([]);
    expect((await kind.list(app, { limit: 10, kind: "uidesign.spec" }, caller)).entries).toEqual([]);
  });

  it("实现链登记种类，关闭不列种类和数据，恢复后回到同一提议与动作", async () => {
    const p = await make();
    expect(findProposalKind(kind.id)).toBe(kind);
    try {
      syncModules({ modules: { disabled: ["mocks"] } });
      expect(findProposalKind(kind.id)).toBeUndefined();
      expect(listProposalKinds().some(k => k.id === kind.id)).toBe(false);
      expect((await listMergedProposals(app, listProposalKinds(), { kind: kind.id, limit: 10 }, caller)).entries).toEqual([]);
    } finally { syncModules({}); }
    const restored = findProposalKind(kind.id)!;
    expect(restored).toBe(kind);
    expect((await restored.read(app, p.id, caller)).actions).toEqual(["adopt", "reject"]);
  });
});
