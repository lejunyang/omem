import { afterEach, beforeEach, expect, it } from "vitest";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { inAnsweredChat } from "../../../../src/context/items/work/evidence.ts";
import { agentSpecSchema } from "../../../../src/kernel/agent/prompt/specs.ts";
import { createRun, getRun } from "../../../../src/kernel/agent/run/runs.ts";
import { guestSession } from "../../../../src/kernel/agent/session/guest.ts";
import { createThread, getThread, listThreads, resolveThread, setChatSettings } from "../../../../src/kernel/agent/session/threads.ts";
import { runCommand } from "../../../../src/loops/chat/commands.ts";
import { testApp } from "../../../helpers.ts";

const address = { channel: "lark", chatId: "oc_demo", topicId: "topic-a", spaceId: "project-a", userId: "owner" };
const guest = { ...address, guestSpec: "duty" };
let app: ReturnType<typeof testApp>;
beforeEach(() => {
  app = testApp();
  createSpace(app, { id: address.spaceId, name: "项目 A", kind: "project" });
});
afterEach(() => app.db.close());

it("群共用上下文时，访客仍按档案和话题隔离，续开不沿用本人或旧会话的资料", async () => {
  setChatSettings(app, address.channel, address.chatId, { context: "chat", idleHours: 1, spec: "ordinary", lark: { chats: null } });
  const own = resolveThread(app, address).thread;
  const topic = createThread(app, { ...address, key: "oc_demo#topic-a", settings: { isolatedTopic: true } });
  const { thread } = resolveThread(app, guest);
  expect(listThreads(app, { userId: address.userId }).map(t => t.id)).not.toContain(thread.id);
  const text = `/resume ${thread.id}`;
  expect(await runCommand(app, own, text, { ...address, isGroup: true, text })).toContain("找不到会话");
  expect(resolveThread(app, address).thread.id).toBe(topic.id);
  expect(resolveThread(app, guest)).toMatchObject({ started: null, thread: { id: thread.id, settings: {} } });
  for (const other of [own, topic, resolveThread(app, { ...guest, guestSpec: "other" }).thread]) {
    expect(inAnsweredChat(app, thread.id, other.id)).toBe(false);
    expect(inAnsweredChat(app, other.id, thread.id)).toBe(false);
  }
  expect(resolveThread(app, { ...guest, topicId: "topic-b" }).thread.id).not.toBe(thread.id);
  run(app.db, "update conversations set updated_at = ? where id = ?", new Date(Date.now() - 2 * 3600_000).toISOString(), thread.id);
  const next = resolveThread(app, guest);
  expect(next.started).toBe("renewed");
  expect(next.thread.parentId).toBeNull();
  expect(getThread(app, thread.id).status).toBe("archived");
  expect(getThread(app, topic.id).status).toBe("active");
});

it("同一访客的历史只随原档案的可读范围续用，换范围后不重复声明", () => {
  const spec = { ...agentSpecSchema.parse({ name: guest.guestSpec, description: "值班答疑", guest: {}, tools: ["search"] }), prompt: "查资料。" };
  const { thread } = resolveThread(app, guest);
  const turn = (spaces: string[]) => guestSession(app, thread.id, "ou_demo", address.userId, spec, spaces);
  const spaces = [address.spaceId, "project-b"];
  expect(turn(spaces).first).toBe(true);
  turn(spaces).save({ ai: { profile: "fake" }, sessionId: "demo-session" });
  expect(turn(spaces).resume.resumeSessionId).toBe("demo-session");
  expect(turn([address.spaceId]).resume.resumeSessionId).toBeUndefined();
  expect(turn([address.spaceId]).first).toBe(false);
});

it("访客 /stop 只停自己在当前档案会话里的运行", async () => {
  const { thread } = resolveThread(app, guest);
  const ask = (senderId: string) => createRun(app, { kind: "guest", userId: address.userId, title: "访客提问", lane: thread.id,
    input: { senderId, guestSpec: guest.guestSpec, threadId: thread.id } });
  const a = ask("ou_a"), b = ask("ou_b");
  const stop = () => runCommand(app, thread, "/stop", { ...address, text: "/stop", asker: "小王", larkSenderId: "ou_a" });
  expect(await stop()).toBe("已停止 1 个任务。");
  expect(getRun(app, a.id).status).toBe("cancelled");
  expect(await stop()).toContain("只有这轮的发起人");
  expect(getRun(app, b.id).status).toBe("queued");
});
