import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { git } from "../../../src/core/git.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { run } from "../../../src/core/db.ts";
import { createThread, updateThread } from "../../../src/kernel/agent/session/threads.ts";
import { createRun, getRun } from "../../../src/kernel/agent/run/runs.ts";
import { runCodeTask } from "../../../src/loops/coding/code.ts";
import { flushCodeProgress, registerCodeProgress } from "../../../src/adapters/channels/lark/cards/lark-code-progress.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
const undo: (() => void)[] = [];
afterEach(() => { for (const fn of undo.splice(0)) fn(); setLarkClient(null); for (const app of apps.splice(0)) app.db.close(); syncModules({}); });

it.each([false, true])("编码入口发进度事件，飞书关闭=%s", async disabled => {
  const app = await testApp(); apps.push(app);
  app.config.modules.disabled = disabled ? ["lark"] : [];
  syncModules(app.config);
  const reply = vi.fn().mockResolvedValue({ code: 0, data: { message_id: "om_progress" } });
  const list = vi.fn().mockResolvedValue({ code: 0, data: { items: [{ message_id: "om_anchor" }] } });
  setLarkClient({ im: { message: { reply, list } } });
  if (!disabled) undo.push((await registerCodeProgress(app))!);
  const repo = mkdtempSync(join(tmpdir(), "omem-progress-event-"));
  for (const args of [["init", "-q", "-b", "main"], ["config", "user.name", "Example"], ["config", "user.email", "example@example.com"]]) expect(git(repo, args).ok).toBe(true);
  writeFileSync(join(repo, "README.md"), "项目 A\n");
  expect(git(repo, ["add", "README.md"]).ok).toBe(true);
  expect(git(repo, ["commit", "-qm", "初始说明"]).ok).toBe(true);
  await createSpace(app, { id: "project-a", name: "项目 A", kind: "repo", rootPath: repo });
  const thread = await createThread(app, { userId: "owner", spaceId: "project-a", channel: "lark", key: "oc_example#omt_example" });
  await updateThread(app, thread.id, { settings: { lastMessageId: "om_original" } });
  const parent = await createRun(app, { userId: "owner", kind: "ask", title: "交办", input: { conversationId: thread.id } });
  const code = await createRun(app, { userId: "owner", spaceId: "project-a", kind: "code", title: "修改说明", parentId: parent.id, input: { task: "修改说明", repos: ["project-a"], fetch: false } });
  await run(app.db, "update runs set status='running' where id=?", code.id);
  const emit = vi.spyOn(app.events, "emit");
  const stop = new Error("已到进度入口，停止后续模型调用");
  await expect(runCodeTask({ app, run: await getRun(app, code.id), signal: new AbortController().signal, event: () => {}, output: () => { throw stop; } })).rejects.toBe(stop);
  expect(emit).toHaveBeenCalledWith("event", { type: "run", runId: code.id, status: "running" });
  if (disabled) expect(reply).not.toHaveBeenCalled();
  else {
    await flushCodeProgress(app, parent.id);
    expect(reply).toHaveBeenCalledOnce();
    expect(reply.mock.calls[0][0]).toMatchObject({ path: { message_id: "om_anchor" }, data: { reply_in_thread: true } });
    expect((await getRun(app, parent.id)).output.codeChain).toMatchObject({ larkKey: "oc_example#omt_example", larkMessageId: "om_progress" });
  }
});
