import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { roleOverrideText, roleSourceText, saveRoleOverride } from "../../../src/kernel/agent/prompt/builtin-roles.ts";
import * as oneshot from "../../../src/kernel/agent/backends/oneshot.ts";
import { __testHandlers, createRun, getRun, listRuns, type Run } from "../../../src/kernel/agent/run/runs.ts";
import { reviewTask, scheduleProfileReview } from "../../../src/context/profiles/profile-jobs.ts";
import { saveAgentSpec } from "../../../src/kernel/agent/prompt/specs.ts";
import { addMessage, createThread } from "../../../src/kernel/agent/session/threads.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { saveRole } from "../../../src/kernel/identity/permissions.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createApiToken, createUser, personalSpaceId } from "../../../src/core/users.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp } from "../../helpers.ts";

type Fixture = Awaited<ReturnType<typeof testApp>>;
afterEach(() => { vi.restoreAllMocks(); });

function conflict(app: Fixture) {
  const source = roleSourceText("reviewer");
  const copy = source.replace("你是独立评审者。", "你是严格的评审者。");
  saveRoleOverride(app, "reviewer", copy);
  writeFileSync(join(app.libraryDir, "_roles", ".base", "reviewer.md"), source.replace("你是独立评审者。", "你是宽松的评审者。"));
  return { source, copy };
}

function execute(app: Fixture, run: Run) {
  return __testHandlers.get(run.kind)!({ app, run, signal: new AbortController().signal, event() {}, output() {} });
}

it("档案专属记忆、使用次数和复盘材料按原空间筛选，隐藏的运行不占名额", async () => {
  const app = await testApp();
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const member = (await createUser(app, { id: "reader", name: "成员" })).id;
    const name = "code-review";
    saveAgentSpec(app, { name, description: "评审代码", prompt: "按约定评审。" }, "user");
    const secret = "成员的个人笔记";
    const record = async (userId: string, title: string, n: number) => {
      const spaceId = personalSpaceId(userId);
      const t = await createThread(app, { userId, spaceId, channel: "web" });
      const memory = await remember(app, { spaceId, kind: "fact", agent: name, content: title });
      for (let i = 0; i < n; i++) {
        const r = await createRun(app, { userId, kind: "agent", spaceId, title, input: { spec: name, threadId: t.id, spaces: [spaceId] } });
        const at = new Date().toISOString();
        await run(app.db, "update runs set status='done', finished_at=?, output=? where id=?", at, JSON.stringify({ answer: title }), r.id);
        await run(app.db, "insert into memory_recalls(memory_id,run_id,at) values(?,?,?)", memory.id, r.id, at);
      }
      return t;
    };
    const mine = await record("owner", "本人的评审", 1);
    await addMessage(app, mine.id, "user", "成员补充的消息", null, { userId: member });
    await record(member, secret, 13);
    const read = async () => (await server.inject({ url: "/api/agents/" + name })).json();
    expect((await read()).usage.runs30d).toEqual({ done: 14 });
    const old = await scheduleProfileReview(app, name);
    app.config.members.ownerSeesPersonal = false;
    const detail = await read();
    expect(detail.usage).toMatchObject({ runs30d: { done: 1 }, recalls30d: 1 });
    expect(detail.memories.map((m: { content: string }) => m.content)).toEqual(["本人的评审"]);
    expect(JSON.stringify(detail)).not.toContain(secret);
    const review = await reviewTask(app, name, "2000-01-01");
    expect(review.runs).toBe(1);
    expect(review.task).toContain("本人的评审");
    expect(review.task).not.toContain(secret);
    expect(review.task).not.toContain("成员补充的消息");
    await expect(execute(app, old)).rejects.toMatchObject({ status: 403 });
    const next = await scheduleProfileReview(app, name);
    expect(next.id).not.toBe(old.id);
    app.config.members.ownerSeesPersonal = true;
    expect((await reviewTask(app, name, "2000-01-01", next.id)).task).not.toContain(secret);
  } finally { await server.close(); app.db.close(); }
});

it("档案管理权限不含把私有正文和复盘材料交给模型的权限", async () => {
  const app = await testApp();
  await saveRole(app, { id: "profiles", name: "档案管理", scope: "global", permissions: ["agents.manage"] });
  await createUser(app, { id: "manager", name: "成员", role: "profiles" });
  const headers = { authorization: "Bearer " + await createApiToken(app, "manager") };
  const { copy, source } = conflict(app);
  const merged = source.replace("你是独立评审者。", "你是严格、独立的评审者。");
  const ask = vi.spyOn(oneshot, "askModel").mockResolvedValue(merged);
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const requests = [
      { url: "/api/roles/reviewer/merge", kind: "role-merge" },
      { url: "/api/profiles/reviewer/review", kind: "profile-review" },
      { url: "/api/learn/generate", kind: "tutor", payload: { space: "personal", sourceIds: ["example"] } },
    ] as const;
    for (const request of requests) {
      const { url, kind } = request;
      const payload = { ...("payload" in request ? request.payload : {}), userId: "owner" };
      const refused = await server.inject({ url, method: "POST", headers, payload });
      expect(refused.statusCode, url).toBe(403);
      expect(await listRuns(app, { kind })).toHaveLength(0);
      const own = await server.inject({ url, method: "POST", payload: { ...payload, userId: "manager" } });
      expect(own.statusCode, url).toBe(200);
      const id = own.json().runId ?? own.json().id;
      expect(await one(app.db, "select kind,user_id,space_id from runs where id=?", id)).toEqual({ kind, user_id: "owner", space_id: "personal" });
      if (kind === "role-merge") {
        expect(roleOverrideText(app, "reviewer")).toBe(copy);
        await execute(app, await getRun(app, id));
        expect(ask).toHaveBeenCalledWith(app, expect.stringContaining("严格的评审者"), expect.objectContaining({ userId: "owner" }));
        expect(roleOverrideText(app, "reviewer")?.trim()).toBe(merged.trim());
        const notes = await all<{ user_id: string; context: string }>(app.db, "select user_id,context from notifications where title like ?", "内置角色 reviewer%");
        expect(notes.map(n => [n.user_id, JSON.parse(n.context).runId])).toEqual([["owner", id]]);
      }
    }
  } finally { await server.close(); app.db.close(); }
});

it.each(["role-merge", "profile-review"] as const)("%s 执行前检查运行归属，不能靠重试或改输入换人", async kind => {
  const app = await testApp();
  try {
    await createUser(app, { id: "manager", name: "管理员", role: "admin" });
    const { copy } = conflict(app);
    const ask = vi.spyOn(oneshot, "askModel").mockResolvedValue(null);
    const run = await createRun(app, { kind, title: "检查归属", userId: "manager", spaceId: "personal", input: { role: "reviewer", target: "reviewer", userId: "owner" } });
    await expect(execute(app, run)).rejects.toMatchObject({ status: 403 });
    expect(roleOverrideText(app, "reviewer")).toBe(copy);
    expect(ask).not.toHaveBeenCalled();
    expect(await all(app.db, "select id from notifications")).toHaveLength(0);
  } finally { app.db.close(); }
});
