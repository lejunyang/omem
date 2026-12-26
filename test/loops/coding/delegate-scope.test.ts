import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createRun, getRun } from "../../../src/kernel/agent/run/runs.ts";
import { addMessage, createThread } from "../../../src/kernel/agent/session/threads.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { OWNER } from "../../../src/core/users.ts";
import { droppedFor, latestCodeWork } from "../../../src/loops/flows/objects.ts";
import { listTasks, updateTask } from "../../../src/loops/coding/tasks/code-tasks.ts";
import { getItem, upsertItem } from "../../../src/context/items/store.ts";
import { testApp } from "../../helpers.ts";

const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
function repo() {
  const dir = mkdtempSync(join(tmpdir(), "omem-delegate-scope-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env });
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "refund.ts"), "export const refund = 0;\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return dir;
}

describe("delegate_code from a run that writes only its project space", () => {
  it("hands coding to a repository under that project, not to one elsewhere", async () => {
    const app = await testApp();
    await createSpace(app, { id: "shop", name: "示例商城", kind: "project" });
    await createSpace(app, { id: "shop-web", name: "商城前端", kind: "repo", rootPath: repo(), parentId: "shop" });
    await createSpace(app, { id: "other-api", name: "别的服务", kind: "repo", rootPath: repo() });
    const stage = await createRun(app, { userId: "owner", kind: "flow-stage", spaceId: "shop", title: "退款缺陷 · 修复", input: {} });
    // A flow stage: it reads the project's repositories but writes only the project space.
    const ctx: ToolContext = { app, runId: stage.id, spaceId: "shop", spaces: ["shop", "shop-web", "other-api"], writable: ["shop"], tools: null, actor: "agent", userId: OWNER };

    const ok = await callTool(ctx, "delegate_code", { repo_spaces: ["shop-web"], task: "退款金额只按未发货的行计算", conditions: [] });
    expect(ok.isError, ok.text).toBe(false);
    expect(ok.text).toMatch(/运行 r\w+/);

    const outside = await callTool(ctx, "delegate_code", { repo_spaces: ["other-api"], task: "顺手改一下别的服务", conditions: [] });
    expect(outside.isError).toBe(true);
    expect(outside.text).toContain("只能读");

    // Writing the repository's own content (a memory, a page) is still out of scope for this run.
    const note = await callTool(ctx, "remember", { space: "shop-web", content: "退款金额按未发货的行计算，见退款缺陷的复现记录。", kind: "fact" });
    expect(note.isError).toBe(true);
    await run(app.db, "update runs set status = 'cancelled' where kind = 'code'");
  });

  it("writes into the task who asked for each condition, and sets the assistant's own apart", async () => {
    const app = await testApp();
    await createSpace(app, { id: "shop-web", name: "商城前端", kind: "repo", rootPath: repo() });
    const chat = await createThread(app, { userId: OWNER, channel: "web", spaceId: "shop-web" });
    // Said some messages ago, by the owner; what a colleague said there is not theirs.
    await addMessage(app, chat.id, "user", "退款只退还没发货的，已经发的不要动");
    await addMessage(app, chat.id, "user", "导出也要带上退款单号", null, { speaker: { name: "小王" } });
    const ask = await createRun(app, { userId: OWNER, kind: "ask", spaceId: "shop-web", title: "对话", input: { conversationId: chat.id, messageIds: [await addMessage(app, chat.id, "user", "开始改吧")] } });
    const ctx: ToolContext = { app, runId: ask.id, spaceId: "shop-web", spaces: null, tools: null, actor: "agent", userId: OWNER };
    const delegate = async (conditions: object[]) => {
      const r = await callTool(ctx, "delegate_code", { repo_spaces: ["shop-web"], task: "退款金额按行计算\n\n背景：现在按整单退。", conditions });
      expect(r.isError, r.text).toBe(false);
      return getRun(app, /运行 (r\w+)/.exec(r.text)![1]);
    };
    const made = await delegate([
      { text: "只退未发货的行", said: "退款只退还没发货的" },
      { text: "导出带上退款单号", said: "导出也要带上退款单号" },
      { text: "金额保留两位小数", ref: "src:s1#L3-L4" },
      { text: "金额为 0 时按钮置灰" },
    ]);
    expect(made.title).toBe("退款金额按行计算");
    const [head, met, added] = String(made.input.task).split(/\n\n(?=## )/);
    expect(head).toBe("退款金额按行计算\n\n背景：现在按整单退。");
    expect(met.split("\n").slice(2)).toEqual([
      "- 只退未发货的行（本人说的：“退款只退还没发货的”）",
      "- 导出带上退款单号（助手记的本人原话，这个会话的消息里没找到：“导出也要带上退款单号”）",
      "- 金额保留两位小数（依据：src:s1#L3-L4）",
    ]);
    expect(added).toMatch(/^## 助手补充的条件\n\n本人没说过/);
    expect(added.split("\n").at(-1)).toBe("- 金额为 0 时按钮置灰");
    expect((await delegate([])).input.task).toBe(head);
    await run(app.db, "update runs set status = 'cancelled' where kind = 'code'");
  });

  it("puts another item's change into the open delegation on the branch, and that item follows it", async () => {
    const app = await testApp();
    await createSpace(app, { id: "shop", name: "示例商城", kind: "project" });
    await createSpace(app, { id: "shop-web", name: "商城前端", kind: "repo", rootPath: repo(), parentId: "shop" });
    const a = await upsertItem(app, undefined, { title: "退款金额按未发货的行算", spaceId: "shop" }, "user");
    const b = await upsertItem(app, undefined, { title: "退款单号显示不全", spaceId: "shop" }, "user");
    const stage = await createRun(app, { userId: "owner", kind: "flow-stage", spaceId: "shop", title: "修复", input: {} });
    const ctx: ToolContext = { app, runId: stage.id, spaceId: "shop", spaces: ["shop", "shop-web"], writable: ["shop"], tools: null, actor: "agent", userId: OWNER };
    const first = await callTool(ctx, "delegate_code", { repo_spaces: ["shop-web"], task: "退款金额按未发货的行算", conditions: [], item_id: a.id, branch: "feat/refund" });
    expect(first.isError, first.text).toBe(false);
    const runId = /运行 (r\w+)/.exec(first.text)![1];
    expect(await latestCodeWork(app, await getItem(app, b.id))).toBeNull();

    const joined = await callTool(ctx, "continue_code_run", { run_id: runId, when: "now", task: "退款单号在列表里显示不全，改成完整显示", new_item: true, item_id: b.id });
    expect(joined.isError, joined.text).toBe(false);
    expect((await latestCodeWork(app, await getItem(app, b.id)))?.rootId).toBe((await latestCodeWork(app, await getItem(app, a.id)))?.rootId);
    await run(app.db, "update runs set status = 'cancelled' where kind = 'code'");
  });

  it("a joined item whose own change was declined is not fixed when the delegation ends", async () => {
    const app = await testApp();
    await createSpace(app, { id: "shop", name: "示例商城", kind: "project" });
    await createSpace(app, { id: "shop-web", name: "商城前端", kind: "repo", rootPath: repo(), parentId: "shop" });
    const a = await upsertItem(app, undefined, { title: "退款金额按未发货的行算", spaceId: "shop" }, "user");
    const b = await upsertItem(app, undefined, { title: "退款单保存失败", spaceId: "shop" }, "user");
    const stage = await createRun(app, { userId: "owner", kind: "flow-stage", spaceId: "shop", title: "修复", input: {} });
    const ctx: ToolContext = { app, runId: stage.id, spaceId: "shop", spaces: ["shop", "shop-web"], writable: ["shop"], tools: null, actor: "agent", userId: OWNER };
    const first = await callTool(ctx, "delegate_code", { repo_spaces: ["shop-web"], task: "退款金额按未发货的行算", conditions: [], item_id: a.id, branch: "feat/refund" });
    const runId = /运行 (r\w+)/.exec(first.text)![1];
    // Between rounds the joined change becomes a task of its own, marked with the item it came from.
    await run(app.db, "update runs set status = 'done', output = json_set(coalesce(output, '{}'), '$.coderSummary', '做完了') where kind = 'code'");
    const joined = await callTool(ctx, "continue_code_run", { run_id: runId, when: "now", task: "退款单保存失败，查清后修复", new_item: true, item_id: b.id });
    expect(joined.text).toContain("已记成修改项");
    const rootId = (await latestCodeWork(app, await getItem(app, b.id)))!.rootId;
    const mine = (await listTasks(app, rootId)).filter((t) => t.origin.item === b.id);
    expect(mine).toHaveLength(1);
    expect(await droppedFor(app, await getItem(app, a.id), rootId)).toBeNull();
    expect(await droppedFor(app, await getItem(app, b.id), rootId)).toBeNull();
    await updateTask(app, rootId, mine[0].seq, { state: "wontdo", answer: "原因在下游服务，不在这个仓库" });
    expect(await droppedFor(app, await getItem(app, b.id), rootId)).toContain("原因在下游服务");
    await run(app.db, "update runs set status = 'cancelled' where kind = 'code'");
  });
});
