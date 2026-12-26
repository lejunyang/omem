import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { run } from "../../../src/core/db.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../src/core/users.ts";
import { can } from "../../../src/kernel/identity/permissions.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { findProposalKind, listProposalKinds } from "../../../src/kernel/proposals/registry.ts";
import { encodeProposalCursor, listMergedProposals } from "../../../src/kernel/proposals/repository.ts";
import { uiDesignSpecProposalKind as kind } from "../../../src/loops/uidesign/module/proposal-provider.ts";
import { readSpec, readSpecFile, writeSpecFile } from "../../../src/loops/uidesign/spec.ts";

describe("设计规范原表 provider", async () => {
  const app = await testApp(), caller = { userId: "editor", runId: null };
  const ctx: ToolContext = { app, userId: "owner", runId: null, spaceId: "demo", spaces: ["demo"], actor: "agent", tools: null };
  let server: Awaited<ReturnType<typeof startServer>>;
  let headers: { authorization: string };
  const propose = async (path: string, value: unknown) => {
    const result = await callTool(ctx, "uidesign_spec_propose", { change: { kind: "token", path, value, reason: "调整示例", evidence: ["src:s_demo#L3-L9"] } });
    expect(result.isError, result.text).toBe(false);
    return { id: /已记下提议 ([^：\s]+)/.exec(result.text)![1] };
  };
  const read = async (id: string) => (await kind.read(app, id, caller)).proposal;
  const url = (id: string) => `/api/uidesign/specs/example-spec/proposals/${id}/accept`;
  const oldRead = async (id: string, status: string) => {
    const result = await server.inject({ headers, url: `/api/uidesign/specs/example-spec/proposals?status=${status}` });
    expect(result.statusCode, result.body).toBe(200);
    return result.json().proposals.find((p: { id: string }) => p.id === id);
  };

  beforeAll(async () => {
    for (const id of ["demo", "other"]) {
      await createSpace(app, { id, name: id });
      await updateSpace(app, id, { settings: { uidesign: { spec: "example-spec" } } });
    }
    await writeSpecFile(app, "example-spec", "tokens.json", JSON.stringify({ version: 1, space: [0, 8], radius: [0, 4] }), "owner");
    for (const id of ["editor", "reader", "outsider"]) await createUser(app, { id, name: id });
    await addMember(app, "demo", "editor", "reader");
    await addMember(app, "demo", "reader", "reader");
    await addMember(app, "other", "outsider", "reader");
    for (const id of ["editor", "outsider"])
      await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values(?,'uidesign.spec.edit','global','','allow','0','owner','0')", id);
    headers = { authorization: "Bearer " + await createApiToken(app, "editor", "test") };
    server = await startServer(app, { port: 0, quiet: true });
  });
  afterAll(async () => { await server.close(); app.db.close(); });

  it("原能力用户经旧 HTTP 采纳，provider 映射状态并保留决定人与 commit", async () => {
    const p = await propose("space", [0, 8, 16]), detail = await kind.read(app, p.id, caller);
    expect(await can(app, caller.userId, "space.manage", "demo")).toBe(false);
    expect(detail.actions).toEqual(["adopt", "reject"]);
    expect(detail.proposal).toMatchObject({ state: "pending", nativeState: "pending", origin: { userId: "owner" }, evidence: { refs: ["src:s_demo#L3-L9"] }, decision: null });
    expect(await kind.decision(app, detail.proposal)).toBeNull();
    expect(detail.diff[0].before).toContain('"space"');
    expect(JSON.parse(detail.diff[0].after!).space).toEqual([0, 8, 16]);
    expect(kind.summary(detail.proposal).link).toBe("#/uidesign/specs/example-spec");
    const old = await server.inject({ method: "POST", headers, url: url(p.id), payload: { note: "采纳示例" } });
    expect(old.statusCode, old.body).toBe(200);
    expect(old.json()).toMatchObject({ status: "accepted", decidedBy: "editor", note: "采纳示例" });
    const applied = await kind.read(app, p.id, caller);
    expect(applied.proposal).toMatchObject({ state: "applied", nativeState: "accepted", decided: { by: "editor" } });
    expect(applied.proposal.resultRefs).toContain(`commit:${old.json().commit}`);
    expect(old.json().commit).toMatch(/^[0-9a-f]{40}$/);
    expect(applied.proposal.version).not.toBe(detail.proposal.version);
    expect(applied.diff).toEqual([]);
    expect(applied.actions).toEqual([]);
    expect(readSpec(app, "example-spec").tokens.space).toEqual([0, 8, 16]);
  });

  it("provider 采纳实际写文件并提交，旧接口回读同一状态与成果", async () => {
    const p = await propose("radius", [0, 4, 8]);
    const applied = await kind.adopt!(app, await read(p.id), caller);
    expect(applied.state).toBe("applied");
    const old = await oldRead(p.id, "accepted");
    expect(old).toMatchObject({ decidedBy: "editor", status: "accepted" });
    expect(applied.resultRefs).toEqual(["uidesign-spec:example-spec/tokens.json", `commit:${old.commit}`]);
    expect(JSON.parse(readSpecFile(app, "example-spec", "tokens.json")!).radius).toEqual([0, 4, 8]);
    await expect(kind.adopt!(app, applied, caller)).rejects.toMatchObject({ status: 409 });
  });

  it("另一字段的旧提议仍可采纳，同字段 guard 冲突保持 pending", async () => {
    const first = await propose("space", [0, 12]), other = await propose("radius", [0, 6]), conflict = await propose("space", [0, 10]);
    const otherBefore = await read(other.id);
    await kind.adopt!(app, await read(first.id), caller);
    await kind.adopt!(app, otherBefore, caller);
    const currentFile = readSpecFile(app, "example-spec", "tokens.json");
    await expect(kind.adopt!(app, await read(conflict.id), caller)).rejects.toMatchObject({ status: 409 });
    expect((await read(conflict.id)).state).toBe("pending");
    expect(readSpecFile(app, "example-spec", "tokens.json")).toBe(currentFile);
    expect((await kind.reject!(app, await read(conflict.id), caller, "保留当前规范")).state).toBe("rejected");
    expect(await oldRead(conflict.id, "rejected")).toMatchObject({ status: "rejected", note: "保留当前规范" });
  });

  it("原接口处理后版本冲突，旧数据未记创建者时返回 null", async () => {
    const p = await propose("radius", [0, 3]);
    await run(app.db, "update uidesign_spec_proposals set created_by='' where id=?", p.id);
    const oldVersion = await read(p.id);
    expect(oldVersion.origin.userId).toBeNull();
    await server.inject({ method: "POST", headers, url: url(p.id) });
    await expect(kind.reject!(app, oldVersion, caller, "旧版本")).rejects.toMatchObject({ statusCode: 409 });
  });

  it("读者没有动作，有能力但不能读提议空间的人也不能决定", async () => {
    const p = await propose("space", [0, 14]), proposal = await read(p.id);
    const reader = { userId: "reader", runId: null }, outsider = { userId: "outsider", runId: null };
    expect((await kind.read(app, p.id, reader)).actions).toEqual([]);
    await expect(kind.adopt!(app, proposal, reader)).rejects.toMatchObject({ status: 403 });
    await expect(kind.reject!(app, proposal, reader, "拒绝")).rejects.toMatchObject({ status: 403 });
    await expect(kind.read(app, p.id, outsider)).rejects.toMatchObject({ status: 404 });
    await expect(kind.adopt!(app, proposal, outsider)).rejects.toMatchObject({ status: 404 });
    expect((await kind.list(app, { limit: 10 }, outsider)).entries).toEqual([]);
    expect((await read(p.id)).state).toBe("pending");
  });

  it("可读提议空间也要能看到原规范", async () => {
    await createSpace(app, { id: "temporary", name: "项目 B" });
    await addMember(app, "temporary", "editor", "reader");
    await updateSpace(app, "temporary", { settings: { uidesign: { spec: "temporary-spec" } } });
    await writeSpecFile(app, "temporary-spec", "tokens.json", JSON.stringify({ space: [0, 8] }), "owner");
    const result = await callTool({ ...ctx, spaceId: "temporary", spaces: ["temporary"] }, "uidesign_spec_propose", { change: { kind: "token", path: "space", value: [0, 16], reason: "调整示例" } });
    expect(result.isError, result.text).toBe(false);
    const p = { id: /已记下提议 ([^：\s]+)/.exec(result.text)![1] };
    const original = await read(p.id);
    await updateSpace(app, "temporary", { settings: {} });
    await expect(kind.read(app, p.id, caller)).rejects.toMatchObject({ status: 404 });
    await expect(kind.adopt!(app, original, caller)).rejects.toMatchObject({ status: 404 });
    expect((await kind.list(app, { space: "temporary", limit: 10 }, caller)).entries).toEqual([]);
  });

  it("分页按统一游标处理同时间记录，并过滤状态与空间", async () => {
    const created = [await propose("space", [0, 18]), await propose("radius", [0, 5]), await propose("space", [0, 20])];
    for (const p of created) await run(app.db, "update uidesign_spec_proposals set created_at=? where id=?", "2099-01-01T00:00:00.000Z", p.id);
    const first = await kind.list(app, { limit: 2, state: "pending", space: "demo" }, caller);
    expect(first.entries.map(p => p.ref.id)).toEqual(created.map(p => p.id).sort().slice(0, 2));
    const next = await kind.list(app, { limit: 1, state: "pending", cursor: first.next! }, caller);
    expect(next.entries[0].ref.id).toBe(created.map(p => p.id).sort()[2]);
    const laterKind = encodeProposalCursor({ ...first.entries[0], ref: { kind: "zzz", id: "a" } });
    expect((await kind.list(app, { limit: 1, cursor: laterKind }, caller)).entries[0].createdAt).not.toBe(first.entries[0].createdAt);
    expect((await kind.list(app, { limit: 10, state: "applied" }, caller)).entries.every(p => p.nativeState === "accepted")).toBe(true);
    expect((await kind.list(app, { limit: 10, space: "other" }, caller)).entries).toEqual([]);
    expect((await kind.list(app, { limit: 10, kind: "mock.change" }, caller)).entries).toEqual([]);
  });

  it("实现链登记，关闭隐藏种类和数据，重开恢复同一记录与动作", async () => {
    const p = await propose("radius", [0, 7]);
    expect(findProposalKind(kind.id)).toBe(kind);
    try {
      syncModules({ modules: { disabled: ["uidesign"] } });
      expect(findProposalKind(kind.id)).toBeUndefined();
      expect(listProposalKinds().some(k => k.id === kind.id)).toBe(false);
      expect((await listMergedProposals(app, listProposalKinds(), { kind: kind.id, limit: 10 }, caller)).entries).toEqual([]);
    } finally { syncModules({}); }
    expect(findProposalKind(kind.id)).toBe(kind);
    expect((await findProposalKind(kind.id)!.read(app, p.id, caller)).actions).toEqual(["adopt", "reject"]);
  });
});
