import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { __testHandlers, createRun, getRun, runUser } from "../../src/agents/runs.ts";
import { saveAgentSpec } from "../../src/agents/specs.ts";
import { callTool, type ToolContext } from "../../src/agents/tools.ts";
import "../../src/agents/jobs.ts";
import { saveRole } from "../../src/auth/permissions.ts";
import { all } from "../../src/core/db.ts";
import { listNotifications } from "../../src/core/notify.ts";
import { createSpace } from "../../src/core/spaces.ts";
import { addMember, createUser } from "../../src/core/users.ts";
import { runSubjects } from "../../src/kernel/identity/run-subjects.ts";
import { endActing, setActing } from "../../src/rules/acting.ts";
import { testApp } from "../helpers.ts";

const { execute } = vi.hoisted(() => ({
  execute: vi.fn(async (_app: unknown, _input: unknown) => ({ text: "已核对", profileId: "fake", agent: "fake" })),
}));
vi.mock("../../src/agents/runner.ts", async orig => ({
  ...await orig<typeof import("../../src/agents/runner.ts")>(), runRole: execute,
}));

afterEach(() => { execute.mockClear(); });

function fixture(forMember = true) {
  const app = testApp();
  saveRole(app, { id: "developer", name: "开发", scope: "global", permissions: ["code.delegate"] });
  createUser(app, { id: "dev", name: "开发成员", role: "developer" });
  const rootPath = join(app.home, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", rootPath]);
  createSpace(app, { id: "shop", name: "示例商城", kind: "repo", rootPath });
  addMember(app, "shop", "dev", "editor");
  saveAgentSpec(app, { name: "check-x", description: "核对", prompt: "核对", status: "active", space: "shop" }, "user");
  const parent = createRun(app, {
    kind: "agent", spaceId: "shop", title: "规则运行", userId: "owner",
    input: {
      rule: { id: "rule_x", name: "排查", runAs: ["dev"], ...(forMember && { runAsFor: "member" }) },
      spec: "assistant", task: "核对退款", fullAccess: true, execution: { profileId: "private" },
    },
  });
  setActing(app, parent.id, "dev", forMember);
  const ctx: ToolContext = { app, actor: "agent", userId: "owner", spaceId: "shop", spaces: ["shop", "personal"], tools: null, runId: parent.id };
  const children = () => all<{ id: string }>(app.db, "select id from runs where parent_id=?", parent.id).map(r => getRun(app, r.id));
  return { app, ctx, children, close: () => { endActing(parent.id); app.db.close(); } };
}

it.each([true, false])("规则转交档案和回复通知跟着受益人，替成员做事为 %s", async forMember => {
  const { app, ctx, children, close } = fixture(forMember);
  try {
    const out = await callTool(ctx, "run_agent", { name: "check-x", task: "查退款" });
    expect(out.isError, out.text).toBe(false);
    const [child] = children();
    const userId = forMember ? "dev" : "owner";
    expect(runSubjects(app, child.id)).toMatchObject({ beneficiaryId: userId, identityId: userId });
    expect(child.input.assistantScope).toMatchObject({ userId, readScope: forMember ? ["shop"] : ctx.spaces });
    expect(child.input.fullAccess).toBe(forMember ? undefined : true);
    expect(child.input.execution).toEqual(forMember ? undefined : { profileId: "private" });
    if (forMember) {
      expect(child.input.rule).toEqual({ id: "rule_x", name: "排查" });
      expect(child.input.task).not.toContain("核对退款");
    }
    endActing(ctx.runId!);
    await __testHandlers.get("agent")!({ app, run: child, signal: new AbortController().signal, event: () => {} } as never);
    expect(execute.mock.calls[0][1]).toMatchObject({ userId });
    expect(listNotifications(app, 20, userId).some(n => n.body.includes("已核对"))).toBe(true);
    expect(listNotifications(app, 20, forMember ? "owner" : "dev").some(n => n.body.includes("已核对"))).toBe(false);
  } finally { close(); }
});

it("规则替成员请教档案，保留成员和规则都可用的范围", async () => {
  const { app, ctx, children, close } = fixture();
  try {
    const out = await callTool(ctx, "ask_agent", { name: "check-x", question: "退款怎么算" });
    expect(out.isError, out.text).toBe(false);
    expect(runUser(app, children()[0].id)).toBe("dev");
    expect(execute.mock.calls[0][1]).toMatchObject({ userId: "dev", readScope: ["shop"] });
  } finally { close(); }
});

it("缺少用户字段时恢复原成员，不能越过空间边界请教档案或使用本人的跨设备授权", async () => {
  const { app, ctx, children, close } = fixture();
  try {
    saveAgentSpec(app, { name: "personal-x", description: "私有", prompt: "核对", status: "active", space: "personal" }, "user");
    const ask = (name: string) => callTool(ctx, "ask_agent", { name, question: "核对" });
    expect((await ask("personal-x")).isError).toBe(true);
    expect((await ask("check-x@other")).text).toContain("只有本人的运行");
    const own = createRun(app, { kind: "agent", spaceId: "shop", title: "成员任务", userId: "dev" });
    const out = await callTool({ ...ctx, runId: own.id, userId: undefined }, "ask_agent", { name: "personal-x", question: "核对" });
    expect(out.isError).toBe(true);
    expect(children()).toHaveLength(0);
    expect(execute).not.toHaveBeenCalled();
  } finally { close(); }
});

it.each([true, false])("编码交办和分支评审用同一个受益人，替成员做事为 %s", async forMember => {
  const { app, ctx, children, close } = fixture(forMember);
  try {
    const args = { repo_spaces: ["shop"], task: "核对退款" };
    const code = await callTool(ctx, "delegate_code", args);
    expect(code.isError, code.text).toBe(false);
    const review = await callTool(ctx, "review_branch", { ...args, branch: "refund" });
    expect(review.isError, review.text).toBe(false);
    const userId = forMember ? "dev" : "owner";
    expect(children().map(r => runUser(app, r.id))).toEqual([userId, userId]);
    expect(ctx.userId).toBe("owner");
  } finally { close(); }
});
