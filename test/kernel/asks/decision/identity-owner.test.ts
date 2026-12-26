import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerAsk, createAsk, getAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import * as recipients from "../../../../src/kernel/asks/recipients.ts";
import { callTool, registerTool, unregisterTools, type ToolContext } from "../../../../src/agents/tools.ts";
import { held } from "../../../../src/kernel/tools/approval.ts";
import { ownerDocGate } from "../../../../src/adapters/channels/lark/tools/documents.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { one } from "../../../../src/core/db.ts";
import { createUser, linkIdentity, updateUser } from "../../../../src/core/users.ts";
import { forgetPluginToolCapabilities, setPluginToolCapabilities } from "../../../../src/kernel/identity/tools.ts";
import { decideRunAs, endActing } from "../../../../src/loops/rules/run-as.ts";
import { saveRule } from "../../../../src/loops/rules/store.ts";
import { testApp } from "../../../helpers.ts";

// Who may approve a call that uses one person's identity. The texts are the ones people saw before the policy took over.
const OWNER_ONLY = "只有这次使用飞书身份的成员能批准";
const NOT_LISTED = "你不在这次提问的名单里，或授权已经失效";
const STALE = "审批人或运行成员已变化，工具审批已失效。";

const TOOL = "sample_doc_edit";
const member = "ann";
const admin = "wang";
let app: Awaited<ReturnType<typeof testApp>>;
const runs: string[] = [];
let seen: { userId: string; approvedBy?: string; larkApproved?: boolean; larkUserId?: string; keys: string[] }[];

beforeEach(async () => {
  app = await testApp();
  app.config.approvals.waitSeconds = 0;
  await createUser(app, { id: member, name: "小安", role: "member" });
  await linkIdentity(app, member, "lark", "ou_ann", { kind: "alias" });
  await createUser(app, { id: admin, name: "小王", role: "admin" });
  seen = [];
  registerTool({ name: TOOL, description: "示例", schema: z.object({ text: z.string() }), handler: (ctx: ToolContext) => {
    seen.push({ userId: ctx.userId, approvedBy: ctx.approvedBy, larkApproved: ctx.larkApproved, larkUserId: ctx.larkUserId, keys: Object.keys(ctx) });
    return "已编辑";
  } });
  // A tool members may call, like the Feishu tools a rule acting as a member uses.
  setPluginToolCapabilities([{ name: TOOL, write: false }]);
});

afterEach(async () => {
  vi.restoreAllMocks();
  unregisterTools([TOOL]);
  forgetPluginToolCapabilities([TOOL]);
  for (const id of runs.splice(0)) endActing(id);
  await new Promise<void>(r => setImmediate(r));
  app.db.close();
});

/** The owner's run of a rule the member agreed to act for, using the member's Feishu identity. */
async function ownerRunAsMember(): Promise<ToolContext> {
  const rule = await saveRule(app, { name: "填周报", description: "用成员自己的身份整理周报", trigger: { event: "schedule", cron: "0 17 * * 5" }, judge: "code",
    actions: [{ type: "agent", spec: "assistant", task: "整理周报", reply: "none", runAs: [member] }] }, "user", "owner");
  await decideRunAs(app, rule.id, member, true, member);
  const { id: runId } = await createRun(app, { kind: "agent", spaceId: "personal", title: "填周报", userId: "owner",
    input: { rule: { id: rule.id, runAs: [member] } } });
  runs.push(runId);
  return { app, runId, actor: "agent", spaceId: "personal", spaces: null, tools: null, userId: "owner", larkUserId: member };
}

const contextOf = async (id: string) => JSON.parse((await one<{ context: string }>(app.db, "select context from asks where id = ?", id))!.context) as Record<string, unknown>;
const pendingOf = async (runId: string | null) => (await listAsks(app, { status: "pending" })).filter(a => a.runId === runId);
const refused = (id: string, by: string, text: string) => expect(answerAsk(app, id, { by, approved: true })).rejects.toMatchObject({ status: 403, message: text });

describe("委托审批：本人的运行用成员的飞书身份写文档", () => {
  async function delegatedAsk() {
    const ctx = await ownerRunAsMember();
    const text = await ownerDocGate(ctx, TOOL, { text: "补一行" }, "编辑《周报》", false);
    expect(text).toContain("需要小安批准");
    const [ask] = await pendingOf(ctx.runId);
    return { ctx, ask };
  }

  it("只发给成员，context 记身份主人，回答名单只有成员", async () => {
    const { ask } = await delegatedAsk();
    expect(ask).toMatchObject({ userId: member, askedBy: "owner", conversationId: null, tool: TOOL });
    const context = await contextOf(ask.id);
    expect(context).toMatchObject({ identityOwner: member, askedBy: "owner", toName: "小安",
      answerPolicy: { decision: { action: "identity.use", ownerId: member }, users: [member] } });
    expect(context).not.toHaveProperty("larkApprover");
  });

  it("本人和管理员来答被拒，原句不变，提问仍在等", async () => {
    const { ask } = await delegatedAsk();
    await refused(ask.id, "owner", OWNER_ONLY);
    await refused(ask.id, admin, OWNER_ONLY);
    expect(await getAsk(app, ask.id)).toMatchObject({ status: "pending", answeredBy: null, result: null });
    expect(seen).toHaveLength(0);
  });

  it("成员停用后谁都答不了；停用前批准、执行前停用时执行器拒绝", async () => {
    const first = await delegatedAsk();
    await updateUser(app, member, { disabled: true });
    await refused(first.ask.id, member, NOT_LISTED);
    await refused(first.ask.id, "owner", OWNER_ONLY);
    expect((await getAsk(app, first.ask.id)).status).toBe("pending");

    await updateUser(app, member, { disabled: false });
    const second = await delegatedAsk();
    expect((await answerAsk(app, second.ask.id, { by: member, approved: true, deferEffects: true })).status).toBe("answered");
    await updateUser(app, member, { disabled: true });
    // Even with the answer list not checked again, the executor itself refuses.
    vi.spyOn(recipients, "requireAnswerer").mockImplementation(async () => undefined);
    await vi.waitFor(async () => expect((await getAsk(app, second.ask.id)).result).toBe(`失败：${STALE}`));
    expect(seen).toHaveLength(0);
  });

  it("执行前停用、名单复核拦下时写原来的失败文字", async () => {
    const { ask } = await delegatedAsk();
    await answerAsk(app, ask.id, { by: member, approved: true, deferEffects: true });
    await updateUser(app, member, { disabled: true });
    await vi.waitFor(async () => expect((await getAsk(app, ask.id)).result).toBe(`失败：${NOT_LISTED}`));
    expect(seen).toHaveLength(0);
  });

  it("成员批准后照常执行：approvedBy 是成员，larkApproved 为真，身份主人不进工具的上下文", async () => {
    const { ask } = await delegatedAsk();
    expect((await answerAsk(app, ask.id, { by: member, approved: true })).result).toBe("已编辑");
    expect(seen).toEqual([expect.objectContaining({ userId: "owner", approvedBy: member, larkApproved: true, larkUserId: member })]);
    expect(seen[0].keys).not.toContain("identityOwner");
    expect(seen[0].keys).not.toContain("larkApprover");
    // A delegated approval never offers "stop asking for this tool".
    await new Promise(r => setTimeout(r, 30));
    expect(await listAsks(app, { status: "pending" })).toHaveLength(0);
  });
});

describe("拉人进群：成员的请求以本人为身份主人", () => {
  async function inviteAsk(requester = member) {
    const ctx: ToolContext = { app, runId: null, actor: "agent", spaceId: "personal", spaces: null, tools: null, userId: requester };
    const r = await held(ctx, TOOL, { text: "拉小林进项目 A" }, "小安想用你的身份拉人", undefined, undefined, "owner");
    expect(r.isError).toBe(false);
    return (await pendingOf(null))[0];
  }

  it("只有本人能答：成员和管理员被拒", async () => {
    const ask = await inviteAsk();
    expect(ask).toMatchObject({ userId: "owner", askedBy: member });
    expect(await contextOf(ask.id)).toMatchObject({ identityOwner: "owner", answerPolicy: { decision: { action: "identity.use", ownerId: "owner" }, users: ["owner"] } });
    await refused(ask.id, member, OWNER_ONLY);
    await refused(ask.id, admin, OWNER_ONLY);
    expect((await answerAsk(app, ask.id, { by: "owner", approved: true })).result).toBe("已编辑");
    expect(seen).toEqual([expect.objectContaining({ userId: member, approvedBy: "owner" })]);
    expect(seen[0].larkApproved).toBeFalsy();
  });

  it("提出的成员停用后，本人批准也不执行", async () => {
    const ask = await inviteAsk();
    await updateUser(app, member, { disabled: true });
    expect((await answerAsk(app, ask.id, { by: "owner", approved: true })).result).toBe(`失败：${STALE}`);
    expect(seen).toHaveLength(0);
  });
});

describe("升级前留下的提问", () => {
  const snapshot = (runId: string) => ({ userId: "owner", actor: "agent", spaceId: "personal", spaces: null, runId, larkUserId: member, tools: null, askedBy: "owner", toName: "小安" });
  // Written the way held wrote it before the key was renamed, and before asks had an answer list.
  const legacyAsk = async () => {
    const { runId } = await ownerRunAsMember();
    return createAsk(app, { runId, conversationId: null, userId: member, kind: "approval", question: "要以小安的身份编辑《周报》",
      tool: TOOL, args: { text: "补一行" }, context: { ...snapshot(runId!), larkApprover: member } });
  };

  it("只有旧键、没有回答名单：只有那位成员能答", async () => {
    const ask = await legacyAsk();
    expect(await contextOf(ask.id)).not.toHaveProperty("answerPolicy");
    await refused(ask.id, "owner", OWNER_ONLY);
    await refused(ask.id, admin, OWNER_ONLY);
    expect((await answerAsk(app, ask.id, { by: member, approved: true })).result).toBe("已编辑");
    expect(seen).toEqual([expect.objectContaining({ userId: "owner", approvedBy: member, larkApproved: true })]);
    expect(seen[0].keys).not.toContain("larkApprover");
  });

  it("只有旧键：成员停用后谁都答不了", async () => {
    const ask = await legacyAsk();
    await updateUser(app, member, { disabled: true });
    await refused(ask.id, member, NOT_LISTED);
    await refused(ask.id, "owner", OWNER_ONLY);
    await refused(ask.id, admin, OWNER_ONLY);
    expect(await getAsk(app, ask.id)).toMatchObject({ status: "pending", answeredBy: null });
    expect(seen).toHaveLength(0);
  });

  it("旧键加上回答名单（改名前、有名单之后建的）：仍按成员审批并执行", async () => {
    const { runId } = await ownerRunAsMember();
    const ask = await createAsk(app, { runId, conversationId: null, decision: { action: "identity.use", ownerId: member }, kind: "approval",
      question: "要以小安的身份编辑《周报》", tool: TOOL, args: { text: "补一行" }, context: { ...snapshot(runId!), larkApprover: member } });
    await refused(ask.id, "owner", OWNER_ONLY);
    expect((await answerAsk(app, ask.id, { by: member, approved: true })).result).toBe("已编辑");
    expect(seen).toEqual([expect.objectContaining({ approvedBy: member, larkApproved: true })]);
  });
});

describe("不是委托的审批不变", () => {
  it("普通工具审批：只有调用者本人能答，名单外的人拿到原来的文字", async () => {
    app.config.approvals.tools = [TOOL];
    const ctx = await ownerRunAsMember();
    delete ctx.larkUserId;
    expect((await callTool(ctx, TOOL, { text: "补一行" })).text).toContain("需要本人批准");
    const [ask] = await pendingOf(ctx.runId);
    const context = await contextOf(ask.id);
    expect(context).toMatchObject({ answerPolicy: { decision: { action: "tool.approve", ownerId: "owner" } } });
    expect(context).not.toHaveProperty("identityOwner");
    await refused(ask.id, member, NOT_LISTED);
    expect((await answerAsk(app, ask.id, { by: "owner", approved: true })).result).toBe("已编辑");
    expect(seen).toEqual([expect.objectContaining({ approvedBy: "owner" })]);
    expect(seen[0].larkApproved).toBeFalsy();
  });

  it("身份主人就是调用者时不算委托", async () => {
    const ctx = await ownerRunAsMember();
    ctx.larkUserId = "owner";
    await held(ctx, TOOL, { text: "补一行" }, undefined, undefined, undefined, "owner");
    const [ask] = await pendingOf(ctx.runId);
    const context = await contextOf(ask.id);
    expect(context).not.toHaveProperty("identityOwner");
    expect(context).toMatchObject({ answerPolicy: { decision: { action: "tool.approve", ownerId: "owner" } } });
    expect(ask.askedBy).toBeNull();
    await refused(ask.id, admin, NOT_LISTED);
    expect((await answerAsk(app, ask.id, { by: "owner", approved: true })).result).toBe("已编辑");
    expect(seen).toEqual([expect.objectContaining({ approvedBy: "owner" })]);
    expect(seen[0].larkApproved).toBeFalsy();
  });

  it("操作规则的审批：审批人是规则指定的人", async () => {
    app.config.security.operationRules = [{ id: "doc-edit", revision: 1, enabled: true, match: { kind: "tool", name: TOOL }, action: "approve" }];
    const ctx: ToolContext = { app, runId: null, actor: "agent", spaceId: "personal", spaces: null, tools: null, userId: member };
    expect((await callTool(ctx, TOOL, { text: "补一行" })).text).toContain("需要本人批准");
    const [ask] = await listAsks(app, { status: "pending" });
    expect(ask.userId).toBe("owner");
    expect(await contextOf(ask.id)).not.toHaveProperty("identityOwner");
    await refused(ask.id, member, NOT_LISTED);
    expect(await answerAsk(app, ask.id, { by: "owner", approved: true })).toMatchObject({ status: "answered", answeredBy: "owner" });
    expect((await getAsk(app, ask.id, member)).result).toBe("已编辑");
    expect(seen).toEqual([expect.objectContaining({ userId: member, approvedBy: "owner" })]);
  });
});

it("src 下旧键名只出现在 identityOwnerOf 里", () => {
  const root = join(import.meta.dirname, "../../../../src");
  const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter(f => /\.(ts|vue)$/.test(f));
  const hits = files.filter(f => readFileSync(join(root, f), "utf8").includes("larkApprover")).map(f => f.replaceAll("\\", "/"));
  expect(hits).toEqual(["kernel/asks/recipients.ts"]);
  const source = readFileSync(join(root, "kernel/asks/recipients.ts"), "utf8");
  const fn = source.match(/export function identityOwnerOf\([\s\S]*?\r?\n\}\r?\n/)![0];
  expect(source.split("larkApprover").length).toBe(fn.split("larkApprover").length);
  expect(fn.split("larkApprover").length).toBeGreaterThan(1);
});
