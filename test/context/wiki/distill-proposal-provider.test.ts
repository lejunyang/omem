import { afterEach, describe, expect, it } from "vitest";
import Fastify from "fastify";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { createUser } from "../../../src/core/users.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { registerMetricRoutes } from "../../../src/context/metrics/http.ts";
import { registerDistillRoutes } from "../../../src/context/wiki/http/distill.ts";
import { distillNominationProposalKind as provider } from "../../../src/context/wiki/distill/proposal-provider.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { findProposalKind, registerProposalKind } from "../../../src/kernel/proposals/registry.ts";
import { encodeProposalCursor } from "../../../src/kernel/proposals/repository.ts";
import { enableDefinitions, testApp } from "../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
const caller = { userId: "owner", runId: null };
async function fixture() {
  const app = await testApp(); apps.push(app);
  await createSpace(app, { id: "project-a", name: "项目 A" });
  await enableDefinitions(app, "project-a");
  return app;
}
async function nomination(app: Awaited<ReturnType<typeof testApp>>, id: string, status = "owner") {
  const doc = await upsertSource(app, { spaceId: "project-a", kind: "doc", uri: "doc:plan", title: "统计说明", text: "按用户去重" });
  await run(app.db, `insert into distill_nominations(id,kind,conclusion,why,detail,target,space_id,origin_space,refs,status,created_at,updated_at)
    values(?,'data','按用户去重统计','统一统计口径','先按用户去重，再按日期汇总',null,'project-a','project-a',?,?,'2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z')`, id, JSON.stringify([`src:${doc.id}#L1`]), status);
}
function http(app: Awaited<ReturnType<typeof testApp>>) {
  const server = Fastify();
  server.setErrorHandler((error, _req, reply) => reply.code((error as Error & { status?: number }).status ?? 500).send({ error: (error as Error).message }));
  registerMetricRoutes(server, app, () => caller.userId);
  registerDistillRoutes(server, app);
  return server;
}

describe("知识更新建议原表 provider", () => {
  it("加载只导出，登记由组装负责", () => {
    // src/app/proposal-code.ts names the permanent kinds; a second registration of the same kind is refused.
    expect(findProposalKind(provider.id)).toBe(provider);
    expect(() => registerProposalKind(null, provider)).toThrow(/登记了两次/);
  });
  it("保留所有原生状态，只有 owner 等待决定，pending 写作中没有动作", async () => {
    const app = await fixture();
    for (const status of ["owner", "pending", "written", "merged", "rejected"]) await nomination(app, status, status);
    for (const [nativeState, state] of [["owner", "pending"], ["pending", "processing"], ["written", "applied"], ["merged", "applied"], ["rejected", "rejected"]]) {
      const detail = await provider.read(app, nativeState, caller);
      expect(detail.proposal).toMatchObject({ nativeState, state, decided: null, decision: null });
      expect(detail.actions).toEqual(nativeState === "owner" ? ["adopt", "reject"] : []);
    }
    const entry = (await provider.read(app, "pending", caller)).proposal;
    await expect(provider.adopt!(app, entry, caller)).rejects.toMatchObject({ status: 409 });
    await expect(provider.reject!(app, entry, caller, "停止写作")).rejects.toMatchObject({ status: 409 });
    expect((await provider.list(app, { state: "applied", limit: 10 }, caller)).entries).toHaveLength(2);
    expect((await provider.list(app, { state: "pending", limit: 10 }, caller)).entries.map(p => p.ref.id)).toEqual(["owner"]);
  });
  it("provider 放行只排写作，旧 HTTP 回读同一记录，原批次工具才交成果", async () => {
    const app = await fixture(); await nomination(app, "n"); await nomination(app, "outside", "pending");
    await run(app.db, "update distill_nominations set batch_run='old-batch',write_run='old-write',tries=3 where id='n'");
    const entry = (await provider.read(app, "n", caller)).proposal;
    expect((await provider.adopt!(app, entry, caller))).toMatchObject({ state: "processing", nativeState: "pending", resultRefs: [] });
    expect(await one(app.db, "select status,batch_run,write_run,tries,written_at from distill_nominations where id='n'"))
      .toEqual({ status: "pending", batch_run: null, write_run: null, tries: 0, written_at: null });
    const server = http(app);
    try {
      expect((await server.inject("/api/distill/nominations?status=pending")).json().nominations.find((n: { id: string }) => n.id === "n").status).toBe("pending");
    } finally { await server.close(); }
    const writer = await createRun(app, { userId: caller.userId, kind: "distill", spaceId: "project-a", title: "写统计口径", input: { ids: ["n"], group: "data" } });
    await run(app.db, "update distill_nominations set batch_run=?,write_run=? where id='n'", writer.id, writer.id);
    const source = (await upsertSource(app, { spaceId: "project-a", kind: "work", uri: "work:result", title: "统计口径", text: "按用户去重" })).id;
    const ctx: ToolContext = { app, userId: caller.userId, runId: writer.id, spaceId: "project-a", spaces: ["project-a"], actor: "agent", tools: new Set(["settle_nominations"]) };
    const result = await callTool(ctx, "settle_nominations", { items: [
      { id: "n", decision: "written", result: [`src:${source}`], note: "写成了统计口径" },
      { id: "outside", decision: "written", result: [`src:${source}`], note: "不属于本批" },
    ] });
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toContain("不在这一批里");
    expect((await provider.read(app, "n", caller)).proposal).toMatchObject({ state: "applied", nativeState: "written", resultRefs: [`src:${source}`] });
    expect((await provider.read(app, "outside", caller)).proposal.state).toBe("processing");
    expect(await one(app.db, "select batch_run,write_run from distill_nominations where id='n'")).toEqual({ batch_run: writer.id, write_run: writer.id });
  });
  it("旧 HTTP 参数返回保持，采纳或拒绝都能从 provider 回读", async () => {
    const app = await fixture(); await nomination(app, "n"); await nomination(app, "reject");
    const server = http(app);
    try {
      const privateWrite = await server.inject({ method: "POST", url: "/api/distill/nominations/n", payload: { status: "pending", space: "personal" } });
      expect(privateWrite.statusCode).toBe(409);
      const response = await server.inject({ method: "POST", url: "/api/distill/nominations/n", payload: { status: "pending", space: "project-a", note: "核对分母" } });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ id: "n", status: "pending", space_id: "project-a", note: "本人让写：核对分母", tries: 0 });
      expect((await provider.read(app, "n", caller)).proposal).toMatchObject({ state: "processing", to: { level: "space", spaceId: "project-a" } });
      expect((await server.inject({ method: "POST", url: "/api/distill/nominations/n", payload: { status: "pending" } })).json().note).toBe("本人让写");
      const rejected = await provider.reject!(app, (await provider.read(app, "reject", caller)).proposal, caller, "已有口径覆盖");
      expect(rejected).toMatchObject({ state: "rejected", nativeState: "rejected" });
      expect((await server.inject("/api/distill/nominations?status=rejected")).json().nominations[0]).toMatchObject({ id: "reject", note: "已有口径覆盖" });
      expect((await server.inject({ method: "POST", url: "/api/distill/nominations/reject", payload: { status: "pending" } })).statusCode).toBe(409);
      expect((await server.inject({ method: "POST", url: "/api/distill/nominations/missing", payload: { status: "pending" } })).statusCode).toBe(404);
    } finally { await server.close(); }
  });
  it("成员和管理者不读私有提名，越权和过期预览不改变原表", async () => {
    const app = await fixture(); await nomination(app, "n");
    const entry = (await provider.read(app, "n", caller)).proposal;
    for (const role of ["member", "admin"]) {
      await createUser(app, { id: role, name: "成员", role });
      const other = { userId: role, runId: null };
      expect((await provider.list(app, { limit: 10 }, other)).entries).toEqual([]);
      await expect(provider.read(app, "n", other)).rejects.toMatchObject({ status: 403 });
      await expect(provider.adopt!(app, entry, other)).rejects.toMatchObject({ status: 403 });
      await expect(provider.reject!(app, entry, other, "越权拒绝")).rejects.toMatchObject({ status: 403 });
    }
    await run(app.db, "update distill_nominations set detail='核查后的新草稿' where id='n'");
    await expect(provider.adopt!(app, entry, caller)).rejects.toMatchObject({ code: "PROPOSAL_VERSION_CONFLICT" });
    expect(await one(app.db, "select status from distill_nominations where id='n'")).toEqual({ status: "owner" });
  });
  it("统一游标顺序与空间筛选稳定，不写通用表或补造决定人", async () => {
    const app = await fixture(); for (const id of ["c", "a", "b"]) await nomination(app, id);
    const first = await provider.list(app, { limit: 1, space: "project-a" }, caller);
    expect(first.entries[0].ref.id).toBe("a");
    const second = await provider.list(app, { limit: 2, cursor: first.next! }, caller);
    expect(second.entries.map(p => p.ref.id)).toEqual(["b", "c"]);
    expect(second.next).toBeNull();
    const laterKind = encodeProposalCursor({ ...first.entries[0], ref: { kind: "zzz", id: "a" } });
    expect((await provider.list(app, { limit: 10, cursor: laterKind }, caller)).entries).toEqual([]);
    expect((await provider.list(app, { limit: 10, space: "personal" }, caller)).entries).toEqual([]);
    expect((await provider.list(app, { limit: 10, state: "draft" }, caller)).entries).toEqual([]);
    expect((await provider.list(app, { limit: 10, kind: "other" }, caller)).entries).toEqual([]);
    expect(await all(app.db, "select * from proposals")).toEqual([]);
  });
});
