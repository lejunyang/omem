import { afterEach, expect, it } from "vitest";
import { callTool, toolList, type ToolContext } from "../../../src/agents/tools.ts";
import { expandTools, TOOL_GROUPS } from "../../../src/agents/tool-help.ts";
import { roleNames } from "../../../src/kernel/agent/role-catalog.ts";
import { loadRole } from "../../../src/kernel/agent/run/runner.ts";
import { addMember } from "../../../src/core/users.ts";
import { insertProposal } from "../../../src/kernel/proposals/repository.ts";
import { submitProposal } from "../../../src/kernel/proposals/service.ts";
import type { Proposal, ProposalPage } from "../../../src/kernel/proposals/types.ts";
import { testApp } from "../../helpers.ts";
import { fixtureKind, promotionInput, proposalUsers } from "./fixtures.ts";

const kind = fixtureKind("tool.note");
const names = ["list_proposals", "read_proposal", "propose_promotion"];
const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
async function context(spaces: string[] | null = ["team-a"]): Promise<ToolContext> {
  const app = await testApp();
  apps.push(app);
  await proposalUsers(app);
  return { app, userId: "author", runId: null, spaceId: "team-a", spaces, tools: new Set(names), actor: "agent" };
}

it("三个工具恰好在proposals分组，内置角色里只有主助手携带，也没有决定工具", async () => {
  const ctx = await context();
  expect(expandTools(["group:proposals"])).toEqual(names);
  for (const name of names) expect(TOOL_GROUPS.filter(group => group.tools.includes(name))).toHaveLength(1);
  for (const role of roleNames) for (const name of names) {
    if (role === "assistant") expect(loadRole(role, ctx.app).tools, role).toContain(name);
    else expect(loadRole(role, ctx.app).tools, role).not.toContain(name);
  }
  expect(toolList().filter(tool => /^(decide|adopt|reject)_proposal$/.test(tool.name))).toEqual([]);
});

it("晋升工具拒绝未知种类、无创建能力和不合登记schema的内容", async () => {
  const ctx = await context();
  const input = { ...promotionInput(), kind: kind.id };
  for (const value of [{ ...input, kind: "missing" }, { ...input, kind: "skill.share" },
    { ...input, content: { text: 42 } }, { ...input, content: { text: "" } }]) {
    expect((await callTool(ctx, "propose_promotion", value)).isError).toBe(true);
  }
  const result = await callTool(ctx, "propose_promotion", input);
  expect(result.isError).toBe(false);
  expect(JSON.parse(result.text)).toMatchObject({ state: "pending", origin: { userId: ctx.userId, type: "human" } });
});

it("模型不能传来源人、决定名单和源版本，本轮工具身份是来源人", async () => {
  const ctx = await context();
  for (const extra of [{ from: { userId: "manager" } }, { origin: { userId: "manager" } },
    { approvers: ["manager"] }, { sourceVersion: "v1" }]) {
    expect((await callTool(ctx, "propose_promotion", { kind: kind.id, ...promotionInput(), ...extra })).isError).toBe(true);
    expect((await callTool(ctx, "propose_promotion", { kind: kind.id, ...promotionInput(),
      content: { text: "公开正文", ...extra } })).isError).toBe(true);
  }
  ctx.runId = "test-run";
  const result = await callTool(ctx, "propose_promotion", { kind: kind.id, ...promotionInput() });
  expect(result.isError).toBe(false);
  expect(JSON.parse(result.text).origin).toEqual({ type: "agent", userId: "author", runId: "test-run" });
});

it("读取与晋升限定在本轮空间，合并各空间页不重复并保持稳定游标", async () => {
  const ctx = await context(["team-a"]);
  const p = await submitProposal(ctx.app, { userId: ctx.userId, runId: null }, { kind: kind.id, input: promotionInput() });
  for (let i = 0; i < 6; i++) await insertProposal(ctx.app.db, { ...p, ref: { kind: kind.id, id: `scope-${i}` },
    from: { level: "space", spaceId: "team-b" }, to: { level: "space", spaceId: i % 2 ? "team-a" : "team-b" },
    createdAt: "2090-01-01T00:00:00.000Z", origin: { ...p.origin, userId: "author" } });
  const page = await callTool(ctx, "list_proposals", { kind: kind.id, limit: 2 });
  expect(page.isError).toBe(false);
  expect(JSON.parse(page.text).entries.map((p: Proposal) => p.ref.id)).toEqual(["scope-1", "scope-3"]);
  const next = await callTool(ctx, "list_proposals", { kind: kind.id, limit: 2, cursor: JSON.parse(page.text).next });
  expect(JSON.parse(next.text).entries.map((p: Proposal) => p.ref.id)).toEqual(["scope-5", p.ref.id]);
  expect((await callTool(ctx, "list_proposals", { space: "team-b" })).isError).toBe(true);
  expect((await callTool(ctx, "read_proposal", { kind: kind.id, id: "scope-0" })).isError).toBe(true);
  expect((await callTool(ctx, "propose_promotion", { kind: kind.id, ...promotionInput("范围外", "team-b") })).isError).toBe(true);
  ctx.writable = [];
  expect((await callTool(ctx, "propose_promotion", { kind: kind.id, ...promotionInput() })).isError).toBe(true);
  ctx.spaces = ["team-a", "team-b"];
  await addMember(ctx.app, "team-b", "author", "reader");
  const both = await callTool(ctx, "list_proposals", { kind: kind.id, limit: 4 });
  const entries = JSON.parse(both.text) as ProposalPage;
  expect(entries.entries.map(p => p.ref.id)).toEqual(["scope-0", "scope-1", "scope-2", "scope-3"]);
  expect(new Set(entries.entries.map(p => p.ref.id)).size).toBe(4);
});
