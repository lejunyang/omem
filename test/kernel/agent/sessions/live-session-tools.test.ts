import { afterEach, expect, it } from "vitest";
import { aliasToolToken, callTool, contextToolNames, issueToolToken, retargetToolToken, revokeToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { CODE_HANDOFF_DENY } from "../../../../src/loops/coding/tasks/code-chain.ts";
import { testApp } from "../../../helpers.ts";
import { createUser } from "../../../../src/core/users.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { modelOnlyContext } from "../../../../src/kernel/tools/tokens.ts";
import { operationWho } from "../../../../src/kernel/agent/commands/operation-policy.ts";

const issued: string[] = [];
afterEach(async () => { for (const t of issued.splice(0)) await revokeToolToken(t); });
const token = (tools: string[]) => {
  const t = issueToolToken({ userId: "owner", runId: "r-open", spaceId: "personal", spaces: null, tools: new Set(tools), actor: "agent" });
  issued.push(t);
  return t;
};
const refused = "本次运行未开放";

it("没有工具令牌的模型请求也按发起人检查，不按付费账号", async () => {
  const app = await testApp();
  try {
    const userId = (await createUser(app, { id: "author", name: "小林" })).id;
    const run = await createRun(app, { kind: "ask", title: "整理说明", userId });
    const ctx = await modelOnlyContext(app, "sample", run.id, "owner");
    expect(await operationWho(ctx)).toMatchObject({ member: userId, runId: run.id });
    expect(ctx.spaces).toEqual([]);
    expect((await contextToolNames(ctx)).size).toBe(0);
    expect((await modelOnlyContext(app, "sample", null, userId)).userId).toBe(userId);
    expect((await modelOnlyContext(app, "sample", null)).userId).toBe("owner");
    const missing = { ...ctx, userId: "", tools: null };
    expect((await contextToolNames(missing)).size).toBe(0);
    expect(await callTool(missing, "list_spaces", {})).toMatchObject({ isError: true, text: expect.stringContaining("缺少使用人") });
  } finally { app.db.close(); }
});

it("复用工具令牌要同一个账号，并按新一轮的空间和群权限办事", async () => {
  const app = await testApp();
  try {
    const issue = (userId: string, spaces: string[]) => {
      const t = issueToolToken({ userId, spaceId: spaces[0], spaces, writable: spaces, actor: "agent",
        larkChats: spaces.map(s => `oc_${s}`), runId: "r-open", tools: new Set(["read_source"]) });
      issued.push(t);
      return t;
    };
    const live = issue("editor", ["proj", "other"]);
    expect(aliasToolToken("prior-session", live)).toBe(true);
    expect(() => issue("", ["proj"])).toThrow("使用人");
    expect(() => retargetToolToken(live, "r-cross", issue("owner", ["personal"]))).toThrow("跨账号");
    const expired = issue("editor", ["other"]);
    await revokeToolToken(expired);
    expect(() => retargetToolToken(live, "r-invalid", expired)).toThrow();
    expect(await toolContextForToken(app, live)).toMatchObject({ userId: "editor", runId: "r-open", spaces: ["proj", "other"] });
    retargetToolToken(live, "r-next", issue("editor", ["other"]));
    expect(await toolContextForToken(app, live)).toMatchObject({ userId: "editor", runId: "r-next",
      spaceId: "other", spaces: ["other"], writable: ["other"], larkChats: ["oc_other"] });
    const limited = issueToolToken({ userId: "editor", spaceId: "proj", runId: "r-last", spaces: [], writable: [], tools: new Set(), actor: "agent" });
    issued.push(limited);
    retargetToolToken(live, "r-last", limited);
    const alias = await toolContextForToken(app, "prior-session");
    expect(alias).toMatchObject({ userId: "editor", runId: "r-last", spaces: [], writable: [] });
    expect(alias?.larkChats).toBeUndefined();
  } finally { app.db.close(); }
});

it("会话续用时按这一轮的工具清单：交回编码结果的一轮不能续轮，本人接着说的一轮可以", async () => {
  const app = await testApp();
  try {
    const all = ["list_runs", "continue_code_run"];
    // The session was opened by a handoff turn (what a restart leaves as a conversation's first turn).
    const live = token(all.filter((t) => !CODE_HANDOFF_DENY.includes(t)));
    expect((await callTool((await toolContextForToken(app, live))!, "continue_code_run", { run_id: "r-none" })).text).toContain(refused);
    // The owner's next message reuses the session with its own, full tool set.
    retargetToolToken(live, "r-owner", token(all));
    const owner = (await toolContextForToken(app, live))!;
    expect(owner.runId).toBe("r-owner");
    expect((await callTool(owner, "continue_code_run", { run_id: "r-none" })).text).not.toContain(refused);
    // And a later handoff turn in the same session is limited again.
    retargetToolToken(live, "r-handoff", token(all.filter((t) => !CODE_HANDOFF_DENY.includes(t))));
    expect((await callTool((await toolContextForToken(app, live))!, "continue_code_run", { run_id: "r-none" })).text).toContain(refused);
    // Without a turn token (other callers) only the run changes.
    retargetToolToken(live, null);
    expect((await toolContextForToken(app, live))!.tools!.has("continue_code_run")).toBe(false);
  } finally { app.db.close(); }
});
