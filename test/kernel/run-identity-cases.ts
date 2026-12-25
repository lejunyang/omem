// Exercise the real API and inbox in an empty test home. No worker is started.
import { seqMap } from "../../src/core/seq.ts";
import assert from "node:assert/strict";
import type { App } from "../../src/core/app.ts";
import { receive } from "../../src/kernel/agent/session/inbox.ts";
import { createRun, runUser } from "../../src/kernel/agent/run/runs.ts";
import { maybeSummarize } from "../../src/kernel/agent/session/sessions.ts";
import { saveAgentSpec } from "../../src/kernel/agent/prompt/specs.ts";
import { addMessage, createThread } from "../../src/kernel/agent/session/threads.ts";
import { all, one } from "../../src/core/db.ts";
import { createSpace } from "../../src/core/spaces.ts";
import { accessibleSpaces, addMember, createApiToken, createUser } from "../../src/core/users.ts";
import { startServer } from "../../src/app/http/server.ts";

const actions = [
  ["/api/wiki/team/write", { slug: "demo", title: "项目说明", question: "项目 A 是什么？" }],
  ["/api/wiki/team/lint", {}],
  ["/api/memory-folders/organize", { space: "team" }],
  ["/api/wiki/team/organize", {}],
] as const;

export async function inspectRunIdentities(app: App) {
  const userId = "editor", spaceId = "team";
  await createSpace(app, { id: spaceId, name: "项目 A" });
  await createSpace(app, { id: "other", name: "项目 B" });
  const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true, secure: false });
  try {
    const runs = new Map<string, string>();
    for (const id of ["reader", userId]) {
      await createUser(app, { id, name: id });
      await addMember(app, spaceId, id, id);
      const token = await createApiToken(app, id, "test");
      for (const [url, payload] of actions) {
        const res = await server.inject({ method: "POST", url, headers: { authorization: `Bearer ${token}` }, payload });
        assert.equal(res.statusCode, id === userId ? 200 : 403, `${id} ${url} 返回 ${res.statusCode}`);
        if (id === userId) runs.set(url, res.json().id);
      }
      if (id === "reader") assert.equal((await all(app.db, "select id from runs")).length, 0, "只读成员不应排入任何运行");
    }

    const thread = await createThread(app, { userId, channel: "web", spaceId });
    await addMessage(app, thread.id, "user", "整理项目 A 的说明。");
    const summary = await maybeSummarize(app, thread.id, 1);
    assert.ok(summary, "没有排入会话摘要");
    runs.set("会话摘要", summary.id);
    saveAgentSpec(app, { name: "sample", description: "整理示例", prompt: "整理项目说明。" }, "user");
    await receive(app, { userId, conversationId: thread.id, text: "/as sample 整理项目说明" });
    const agents = await all<{ id: string }>(app.db, "select id from runs where kind = 'agent'");
    assert.equal(agents.length, 1, "单次交办应排入一条运行");
    runs.set("单次交办", agents[0].id);

    const parentId = runs.get("/api/wiki/team/organize");
    assert.ok(parentId);
    runs.set("继承父运行", (await createRun(app, { userId: await runUser(app, parentId), kind: "wiki-lint", spaceId, parentId, title: "检查页面" })).id);
    const allowed = await accessibleSpaces(app, userId);
    assert.ok(allowed && allowed.includes(spaceId) && !allowed.includes("other"));
    return await seqMap(runs, async ([label, id]) => {
      const row = await one<{ user_id: string | null; scope: string | null; status: string }>(app.db,
        "select user_id,scope,status from runs where id=?", id);
      assert.ok(row && row.status === "queued", `${label} 没有留在队列里`);
      const scope: unknown = row.scope && JSON.parse(row.scope);
      const resolved = await runUser(app, id);
      const ok = row.user_id === userId && resolved === userId && Array.isArray(scope) &&
        scope.includes(spaceId) && scope.every(s => allowed.includes(s));
      return { label, id, ok, userId: row.user_id, resolved, scope };
    });
  } finally {
    await server.close();
  }
}
