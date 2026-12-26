import { fakeCloudReceipt } from "../../../fake-cloud-probe.ts";
import { expect, it, vi } from "vitest";
import { cloudRequest, cloudTurn, cloudUsage, revokeCloud } from "../../../../src/kernel/agent/backends/cloud-tools.ts";
import { confirmProbe, probeCloud } from "../../../../src/kernel/agent/backends/cloud-probe.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { createRun, runEvents } from "../../../../src/kernel/agent/run/runs.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import * as toolApi from "../../../../src/agents/tools.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";
import { storeConnection } from "../../../../src/kernel/identity/vault.ts";
import { DOUBAO_SCOPES } from "../../../../src/adapters/backends/doubao/doubao.ts";

it.each(["header", "url"] as const)("binds %s grants to one member, scope and turn", async mode => {
  const app = await testApp();
  const profile = agentProfileSchema.parse({ id: "cloud-a", command: "unused", transport: "doubao" });
  app.config.agents.profiles = [profile];
  app.config.webUrl = "https://8.8.8.8";
  Object.assign(app.config.agents.cloudTools, { enabled: true, backends: [profile.id], credentialIn: "message", maxCalls: 7 });
  const probe = await probeCloud(app, profile.id, async (_app, _p, req) => {
    const nonce = req.prompt.match(/challenge\/([\w-]+)/)![1];
    return { text: fakeCloudReceipt(app, nonce, mode), agent: "test", stopReason: "end_turn" };
  }, "owner");
  await confirmProbe(app, profile.id, probe.id, "owner");
  await createSpace(app, { id: "team", name: "项目 A" });
  await createUser(app, { id: "reader", name: "用户" });
  await addMember(app, "team", "reader", "reader");
  // The member authorized Doubao: the owner's confirmation applies to them (no probe of their own).
  testLarkConfig(app).appId = "demo";
  await storeConnection(app, { userId: "reader", provider: "lark", accountId: "reader", accountName: "示例成员", scopes: DOUBAO_SCOPES, accessToken: "reader-token", expiresIn: 7200 });
  const id = (await createRun(app, { kind: "ask", title: "测试", userId: "reader" })).id;
  await run(app.db, "update runs set status='running' where id=?", id);
  const data = async (spaceId: string) => (await upsertSource(app, { spaceId, kind: "doc", title: "材料", uri: "doc", text: "项目说明" })).id;
  const inside = await data("team"), outside = await data("personal");
  const ctx: ToolContext = { app, actor: "agent", userId: "reader", runId: id, spaceId: "team", spaces: ["team"], tools: new Set(["read_source"]) };
  const large = await upsertSource(app, { spaceId: "team", kind: "doc", uri: "large", title: "大材料", text: "资料".repeat(10000) });
  const args = { source: inside };
  const expected = await callTool(ctx, "read_source", args);
  expect(expected.isError).toBe(false);
  const events: unknown[] = [];
  let first = "";
  const req = { cwd: app.home, prompt: "任务", system: "常驻说明", runId: id };
  const perform = async (choice: "read" | "revoke" | "renew" | "cancel" | "finished" | "large", ctrl = new AbortController()) => cloudTurn(app, profile, ctx, { ...req, signal: ctrl.signal }, e => events.push(e), async (turn, emit) => {
    if (!turn.prompt.includes("oct_")) return { text: "按已有材料回答", agent: "test", stopReason: "end_turn" };
    first = turn.prompt.match(/oct_[\w-]+/)![0];
    expect(turn.system).toBe(req.system);
    expect(turn.mcp).toBeUndefined();
    expect(turn.cloudChannel).toBeUndefined();
    if (choice === "large") {
      const result = await cloudRequest(app, first, mode, "read_source", { source: large.id });
      expect(result).toMatchObject({ text: expect.stringContaining("已截断") });
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(32000);
      const tool = vi.spyOn(toolApi, "callTool").mockResolvedValueOnce({ text: `读取失败 ${first} ${"长".repeat(600)}`, isError: true });
      try {
        const failed = await cloudRequest(app, result.next?.split("/").pop() ?? first, mode, "read_source", args);
        expect(failed).toMatchObject({ text: expect.stringContaining("读取失败 [云端凭据]"), isError: true });
        const event = (await runEvents(app, id)).at(-1)?.data as { status: string; output: string };
        expect(event.status).toBe("failed");
        expect(event.output).toHaveLength(500);
        expect(event.output).not.toContain(first);
      } finally { tool.mockRestore(); }
    } else if (choice === "cancel") {
      ctrl.abort();
      await expect(cloudRequest(app, first, mode)).rejects.toThrow("作废");
    } else if (choice === "finished") {
      await run(app.db, "update runs set status='done' where id=?", id);
      try { await expect(cloudRequest(app, first, mode)).rejects.toThrow("授权已结束"); }
      finally { await run(app.db, "update runs set status='running' where id=?", id); }
    } else if (choice === "renew") {
      const time = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 60000);
      try {
        expect((await cloudUsage(app)).activeCredentials).toBe(1);
        await expect(cloudRequest(app, first, mode, "read_source", args)).resolves.toMatchObject(expected);
      } finally { time.mockRestore(); }
    } else if (choice === "revoke") {
      expect(await revokeCloud(app)).toBe(1);
      await expect(cloudRequest(app, first, mode)).rejects.toThrow("作废");
    } else {
      const other = (await createRun(app, { kind: "ask", title: "另一轮", userId: "reader" })).id;
      await run(app.db, "update runs set status='running' where id=?", other);
      await cloudTurn(app, profile, { ...ctx, runId: other, tools: new Set() }, { ...req, runId: other }, () => {}, async otherTurn => {
        const otherSecret = otherTurn.prompt.match(/oct_[\w-]+/)![0];
        await expect(cloudRequest(app, otherSecret, mode, "read_source", args)).resolves.toMatchObject({ isError: true, text: expect.stringContaining("本轮可用：无") });
        expect(JSON.stringify(await runEvents(app, other))).toContain("read_source");
        return { text: "", agent: "test", stopReason: "end_turn" };
      });
      const list = await cloudRequest(app, first, mode);
      expect(list).toMatchObject({ tools: [{ name: "read_source" }] });
      let secret = list.next?.split("/").pop() ?? first;
      if (mode === "url") await expect(cloudRequest(app, first, mode)).rejects.toThrow("已使用");
      const result = await cloudRequest(app, secret, mode, "read_source", args);
      expect(result).toMatchObject(expected);
      secret = result.next?.split("/").pop() ?? first;
      const denied = await cloudRequest(app, secret, mode, "read_source", { source: outside });
      expect(denied).toMatchObject({ isError: true });
      secret = denied.next?.split("/").pop() ?? first;
      const unavailable = await cloudRequest(app, secret, mode, "remember", {});
      expect(unavailable).toMatchObject({ isError: true, text: expect.stringContaining("本轮可用：read_source（读材料）") });
      await expect(cloudRequest(app, unavailable.next?.split("/").pop() ?? first, mode)).rejects.toThrow("用完");
    }
    emit({ type: "thought", text: first });
    return { text: first, agent: "test", stopReason: "end_turn" };
  });
  try {
    await perform("large");
    await perform("cancel");
    await perform("finished");
    await perform("renew");
    await perform("revoke");
    const result = await perform("read");
    expect(result.text).not.toContain(first);
    await expect(cloudRequest(app, first, mode)).rejects.toThrow("作废");
    expect((await cloudUsage(app)).activeCredentials).toBe(0);
    const recorded = JSON.stringify(await runEvents(app, id));
    expect(recorded).toContain("cloud-http");
    expect(recorded).toContain(inside);
    const reasons = (await runEvents(app, id)).filter(e => e.type === "tool" && (e.data as { status?: string }).status === "failed");
    expect(reasons).toEqual(expect.arrayContaining([
      expect.objectContaining({ data: expect.objectContaining({ title: "remember", output: expect.stringContaining("read_source（读材料）") }) }),
      expect.objectContaining({ data: expect.objectContaining({ title: "read_source", output: expect.stringContaining("材料") }) }),
      expect.objectContaining({ data: expect.objectContaining({ title: "云端工具请求", output: expect.stringContaining("调用次数") }) }),
    ]));
    expect(JSON.stringify([events, recorded, await all(app.db, "select * from audit_events")])).not.toContain("oct_");
  } finally { app.db.close(); }
});
