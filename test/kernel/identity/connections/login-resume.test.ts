import { setImmediate } from "node:timers/promises";
import { expect, it } from "vitest";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId, removeMember } from "../../../../src/core/users.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { archiveThread, createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { connectionGranted, needConnection } from "../../../../src/kernel/identity/connections/connect-wait.ts";
import { assignRun, canResumeLogin, releaseAssignment } from "../../../../src/kernel/identity/run-subjects.ts";
import { storeConnection } from "../../../../src/kernel/identity/vault.ts";
import { testApp } from "../../../helpers.ts";

it("登录回调只接回原账号和原范围内的会话，失效的委托不能唤醒", async () => {
  const app = testApp();
  try {
    const userId = createUser(app, { id: "editor", name: "项目成员" }).id;
    const spaceId = personalSpaceId(userId);
    createSpace(app, { id: "proj", name: "项目 A" });
    addMember(app, "proj", userId);
    const thread = (user = userId) => createThread(app, { userId: user, spaceId: personalSpaceId(user), channel: "web" }).id;
    const ask = (conversationId: string) => createRun(app, {
      kind: "ask", userId, spaceId, title: "读取材料", input: { conversationId },
    }).id;
    const changed = thread(), cancelled = thread(), closed = thread(), other = thread("owner");
    const job = ask(changed), stopped = ask(cancelled), old = ask(closed);
    const rule = createRun(app, { kind: "agent", userId: "owner", spaceId: "personal", title: "规则", input: { conversationId: other } });
    try {
      assignRun(app, rule.id, userId, true);
      expect(canResumeLogin(app, userId, other, rule.id)).toBe(false);
    } finally { releaseAssignment(rule.id); }
    expect(canResumeLogin(app, "owner", other, rule.id)).toBe(false);
    expect(canResumeLogin(app, userId, changed, job)).toBe(true);
    expect(canResumeLogin(app, userId, cancelled, job)).toBe(false);
    expect(canResumeLogin(app, userId, other)).toBe(false);
    run(app.db, "update runs set status='cancelled' where id=?", stopped);
    archiveThread(app, closed);
    expect(canResumeLogin(app, userId, cancelled, stopped)).toBe(false);
    expect(canResumeLogin(app, userId, closed, old)).toBe(false);
    needConnection(app, userId, job, { features: [], reason: "读取材料" });
    const key = `connect_wait:${userId}`;
    expect(one(app.db, "select 1 from kv where key=?", key)).toBeTruthy();
    removeMember(app, "proj", userId);
    expect(canResumeLogin(app, userId, changed, job)).toBe(false);
    const current = thread();
    needConnection(app, userId, ask(current), { features: [], reason: "读取材料" });
    storeConnection(app, { userId, provider: "lark", accountId: "demo", accountName: "项目成员",
      scopes: [], accessToken: "sample-token", expiresIn: 7200 });
    connectionGranted(app, userId, "lark");
    expect(one(app.db, "select 1 from kv where key=?", key)).toBeUndefined();
    const replies = () => all(app.db, "select conversation_id from messages where text like '[授权]%'");
    await expect.poll(replies, { timeout: 15_000 }).toEqual([{ conversation_id: current }]);
  } finally {
    app.db.close();
    await setImmediate();
  }
});
