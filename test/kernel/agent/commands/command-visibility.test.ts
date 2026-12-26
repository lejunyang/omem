import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId, setUserRole } from "../../../../src/core/users.ts";
import { createRun, listRuns } from "../../../../src/kernel/agent/run/runs.ts";
import { saveAgentSpec } from "../../../../src/kernel/agent/prompt/specs.ts";
import { receive } from "../../../../src/kernel/agent/session/inbox.ts";
import { coldContext } from "../../../../src/kernel/agent/session/history.ts";
import { createThread, getThread, updateThread, type Thread } from "../../../../src/kernel/agent/session/threads.ts";
import { runCommand } from "../../../../src/loops/chat/commands.ts";
import { reviewReply } from "../../../../src/loops/chat/commands/knowledge.ts";
import { createCard } from "../../../../src/loops/learn/cards.ts";
import { testApp } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const member = "user-a";
const own = personalSpaceId(member);
let thread: Thread;
let other: Thread;

beforeEach(async () => {
  app = await testApp();
  await createUser(app, { id: member, name: "用户 A" });
  thread = await createThread(app, { channel: "lark", key: "oc_demo", userId: member, spaceId: own });
  other = await createThread(app, { channel: "web", spaceId: "personal", userId: "owner", title: "另一人的对话" });
});
afterEach(async () => {
  app.db.close();
  await setImmediate();
});

const send = async (text: string) => runCommand(app, await getThread(app, thread.id), text, { userId: member, text });

it("列出空间和纠正空间名都只提示发送人能看的空间", async () => {
  await createSpace(app, { id: "closed", name: "未加入的空间" });
  expect(await send("/space")).toContain(own);
  expect(await send("/space")).not.toContain("closed");
  expect(await send("/space unknown")).not.toContain("closed");
  expect(await send("/space closed")).toBe((await send("/space unknown") as string).replace("unknown", "closed"));
  expect((await getThread(app, thread.id)).spaceId).toBe(own);
});

it("最近运行和本会话的排队情况都按发送人过滤", async () => {
  await createRun(app, { kind: "ask", userId: member, spaceId: own, title: "我的任务", lane: thread.id });
  await createRun(app, { kind: "ask", userId: "owner", spaceId: "personal", title: "别人的任务", lane: thread.id });
  for (const name of ["/runs", "/status"]) {
    const result = await send(name);
    expect(result).toContain("我的任务");
    expect(result).not.toContain("别人的任务");
  }
});

it("知道别人的会话编号也不能关联或把它接到自己这里", async () => {
  for (const command of ["link", "resume"]) {
    const response = await send(`/${command} ${other.id}`);
    expect(response).toContain("找不到会话");
    expect(response).not.toContain(other.title);
  }
  expect((await getThread(app, thread.id)).settings.links).toBeUndefined();
  expect((await getThread(app, other.id)).key).toBeNull();
  const mine = await createThread(app, { userId: member, channel: "web", spaceId: own });
  expect(await send(`/link ${mine.id}`)).toContain("已关联");
  expect(await send(`/resume ${mine.id}`)).toContain("已切换");
  expect((await getThread(app, mine.id)).key).toBe(thread.key);
});

it("关闭查看个人空间后，旧关联不再带入标题和摘要，还能解除", async () => {
  const target = await updateThread(app, thread.id, { summary: "只给成员看的摘要" });
  const byOwner = async (text: string) => runCommand(app, await getThread(app, other.id), text, { userId: "owner", text });
  expect(await byOwner(`/link ${target.id}`)).toContain("已关联");
  const context = async (userId: string | null) => coldContext(app, await getThread(app, other.id), undefined, [], true, userId);
  expect(await context("owner")).toContain(target.summary);
  expect(await context(null)).not.toContain(target.summary);
  app.config.members.ownerSeesPersonal = false;
  expect(await context("owner")).not.toContain(target.summary);
  expect(await byOwner("/status")).not.toContain(target.id);
  expect(await byOwner(`/link ${target.id}`)).toContain("找不到会话");
  expect(await byOwner(`/link -${target.id}`)).toContain("已取消关联");
  expect((await getThread(app, other.id)).settings.links).toEqual([]);
});

it("群里有只读权限的成员不能用命令写事项和记忆，也不能启用全库技能", async () => {
  await createSpace(app, { id: "team", name: "团队" });
  await addMember(app, "team", member, "reader");
  await updateThread(app, thread.id, { spaceId: "team" });
  for (const text of ["/todo 核对样例", "/remember 项目 A 的入口在首页"]) expect(await send(text)).toContain("没有写入权限");
  expect(await send("/approve skill demo")).toContain("没有管理权限");
  await addMember(app, "team", member, "contributor");
  expect(await send("/todo 核对样例")).toContain("已加待办");
});

it("只有能管理档案的人能启用草稿，指定空间的档案仍要检查读权限", async () => {
  saveAgentSpec(app, { name: "sample", space: "personal", description: "整理示例", prompt: "整理项目说明。", status: "draft" }, "user");
  expect(await send("/agents")).not.toContain("整理示例");
  expect(await send("/approve agent sample")).toContain("没有管理权限");
  await setUserRole(app, member, "admin");
  expect(await send("/agents")).toContain("整理示例");
  expect(await send("/approve agent sample")).toContain("已启用");
  expect(await send("/as sample 帮忙整理")).toContain("不能访问");
  expect(await listRuns(app, { kind: "agent" })).toHaveLength(0);
});

it("其他人补充的文字不能代用当前账号执行命令或命令串", async () => {
  for (const via of [{ asker: "访客" }, { speaker: "用户 B" }, { fromAsk: true }, { meta: { wake: true } }]) {
    for (const text of ["/runs", "/login", "/todo 写入", "/space personal /new 再问", "/approve skill demo"]) {
      expect(await runCommand(app, other, text, { userId: "owner", text, ...via })).toBeNull();
    }
  }
});

it("共享会话中的其他成员不能翻看或给别人的学习卡评分", async () => {
  const { card } = await createCard(app, { userId: member, spaceId: own, front: "题目", back: "卡片答案" });
  for (const stage of ["front", "rate"] as const) {
    const current = await updateThread(app, thread.id, { settings: { review: { cardId: card.id, done: 0, stage } } });
    expect(await reviewReply(app, current, "3", "owner")).toBeNull();
    expect((await getThread(app, thread.id)).settings.review?.stage).toBe(stage);
    const guest = await receive(app, { userId: member, conversationId: thread.id, text: "3", asker: "访客" });
    expect(guest.reply).toBeFalsy();
    expect((await getThread(app, thread.id)).settings.review?.stage).toBe(stage);
  }
});
