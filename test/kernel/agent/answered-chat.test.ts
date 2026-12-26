import { rmSync } from "node:fs";
import { expect, it } from "vitest";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { addMessage, createThread } from "../../../src/kernel/agent/session/threads.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { createUser, personalSpaceId } from "../../../src/core/users.ts";
import { validateItemRefs } from "../../../src/context/items/work/evidence.ts";
import { testApp } from "../../helpers.ts";

it("a member's run reads and cites the group chat it is answering, though the group is filed in the owner's space", async () => {
  const app = await testApp();
  try {
    await createUser(app, { id: "u2", name: "小王" });
    const mine = personalSpaceId("u2");
    // Two topics of one group filed in the owner's space, and a chat the member is not answering.
    const here = await createThread(app, { spaceId: "personal", channel: "lark", key: "oc_group#omt_1", userId: "owner", title: "这次" });
    const earlier = await createThread(app, { spaceId: "personal", channel: "lark", key: "oc_group#omt_0", userId: "owner", title: "上次" });
    const other = await createThread(app, { spaceId: "personal", channel: "lark", key: "oc_elsewhere", userId: "owner", title: "别处" });
    const said = await addMessage(app, here.id, "user", "帮我更新文档里的数据");
    const before = await addMessage(app, earlier.id, "user", "上次说的口径");
    const hidden = await addMessage(app, other.id, "user", "别的群的话");
    const run = await createRun(app, { kind: "ask", spaceId: mine, title: "回答", input: { conversationId: here.id }, userId: "u2" });
    const ctx: ToolContext = { app, runId: run.id, spaceId: mine, spaces: [mine], tools: null, actor: "agent", userId: "u2" };

    expect((await callTool(ctx, "read_conversation", { conversation: here.id })).text).toContain("帮我更新文档里的数据");
    expect((await callTool(ctx, "read_conversation", { conversation: earlier.id })).text).toContain("上次说的口径");
    expect(await callTool(ctx, "read_conversation", { conversation: other.id })).toMatchObject({ isError: true, text: expect.stringContaining("不能访问") });

    await expect((() => validateItemRefs(app, [`msg:${said}`, `msg:${before}`], "u2", [mine], here.id))()).resolves.not.toThrow();
    await expect(() => validateItemRefs(app, [`msg:${hidden}`], "u2", [mine], here.id)).rejects.toThrow(/无权引用/);
    await expect(() => validateItemRefs(app, [`msg:${said}`], "u2", [mine])).rejects.toThrow(/无权引用/);
  } finally { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});
