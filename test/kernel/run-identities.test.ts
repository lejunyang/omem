import { afterEach, describe, expect, it, vi } from "vitest";
import { receive } from "../../src/agents/inbox.ts";
import "../../src/agents/jobs.ts";
import * as runner from "../../src/agents/runner.ts";
import { __testHandlers, createRun, listRuns, runUser } from "../../src/agents/runs.ts";
import { saveAgentSpec } from "../../src/agents/specs.ts";
import { createThread } from "../../src/agents/threads.ts";
import { canReadRun } from "../../src/auth/permissions.ts";
import { one, run } from "../../src/core/db.ts";
import { createSpace } from "../../src/core/spaces.ts";
import { accessibleSpaces, addMember, createUser, removeMember } from "../../src/core/users.ts";
import { LOOSE_PAGES, movePages, writePage } from "../../src/wiki/store.ts";
import { testApp } from "../helpers.ts";
import { inspectRunIdentities } from "./run-identity-cases.ts";

const spaceId = "team", userId = "editor";
const apps: ReturnType<typeof testApp>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) app.db.close();
});

function setup() {
  const app = testApp();
  apps.push(app);
  return app;
}

function memberApp() {
  const app = setup();
  createSpace(app, { id: spaceId, name: "项目 A" });
  createUser(app, { id: userId, name: "编辑成员" });
  addMember(app, spaceId, userId, "editor");
  return app;
}

function expectUser(app: ReturnType<typeof testApp>, id: string, user: string) {
  const row = one<{ user_id: string; scope: string | null }>(app.db, "select user_id,scope from runs where id=?", id)!;
  expect(row.user_id).toBe(user);
  expect(runUser(app, id)).toBe(user);
  expect(row.scope === null ? null : JSON.parse(row.scope).sort()).toEqual(accessibleSpaces(app, user)?.sort() ?? null);
}

describe("成员发起的运行", () => {
  it("只读成员不能排队，编辑成员能读自己的运行，范围不含未授权的项目", async () => {
    const app = setup();
    const rows = await inspectRunIdentities(app);
    expect(rows).toHaveLength(7);
    expect(rows.filter(r => !r.ok)).toEqual([]);
    for (const { id, label } of rows) {
      expectUser(app, id, userId);
      expect(canReadRun(app, userId, id), label).toBe(true);
      expect(canReadRun(app, "reader", id), label).toBe(false);
    }
  });

  it("/as 单次交办按当前消息的发起人归属，即使会话由另一个人创建", async () => {
    const app = memberApp();
    saveAgentSpec(app, { name: "sample", description: "整理示例", prompt: "整理项目说明。" }, "user");
    for (const [creator, sender] of [["owner", userId], [userId, undefined]] as const) {
      const thread = createThread(app, { userId: creator, channel: "web", spaceId });
      const sent = await receive(app, { conversationId: thread.id, userId: sender, text: "/as sample 整理项目说明" });
      const task = listRuns(app, { kind: "agent" }).find(r => r.input.threadId === thread.id)!;
      expect(sent.reply).toContain(task.id);
      expectUser(app, task.id, sender ?? "owner");
    }
  });
});

describe("整理目录的续轮", () => {
  it.each(["memory-organize", "wiki-organize"] as const)("%s 继承发起人，并按下一轮的成员资格重算范围", async kind => {
    const app = memberApp();
    createSpace(app, { id: "other", name: "项目 B" });
    addMember(app, "other", userId, "reader");
    const first = createRun(app, { kind, spaceId, userId, title: "整理目录" });
    expectUser(app, first.id, userId);
    if (kind === "memory-organize") {
      for (let i = 0; i < 61; i++) {
        const at = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
        run(app.db, "insert into memories(id,space_id,kind,subject,content,created_by,created_at,updated_at) values(?,?,?,?,?,?,?,?)",
          `m_${i}`, spaceId, "fact", "", `项目 A 的第 ${i} 条约定`, "user", at, at);
      }
    } else {
      for (let i = 0; i <= LOOSE_PAGES; i++) {
        const title = `项目说明 ${i}`;
        writePage(app, spaceId, `p${i}`, { meta: { title, summary: title, kind: "guide" }, body: title }, { commit: false });
      }
    }
    // Drive the real handler through one full batch without contacting a model.
    const role = vi.spyOn(runner, "runRole").mockImplementation(async () => {
      removeMember(app, "other", userId);
      if (kind === "wiki-organize") movePages(app, spaceId, [{ from: "p0", to: "指南/p0" }]);
      return { text: "已整理", profileId: "fake" } as Awaited<ReturnType<typeof runner.runRole>>;
    });
    await __testHandlers.get(kind)!({ app, run: first, signal: new AbortController().signal, event() {}, output() {} });
    expect(role).toHaveBeenCalledTimes(1);
    const next = listRuns(app, { kind }).filter(r => r.id !== first.id);
    expect(next).toHaveLength(1);
    expect(next[0].input.round).toBe(2);
    expect(next[0].parentId).toBe(first.parentId);
    expect(accessibleSpaces(app, userId)).not.toContain("other");
    expectUser(app, next[0].id, userId);
  });
});
