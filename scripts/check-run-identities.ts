// Third-phase acceptance probe. Start the API on an empty test home without a
// worker: no queued job executes and no configured account or agent is needed.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqliteTestApp } from "../test/helpers.ts";
import { receive } from "../src/agents/inbox.ts";
import { createRun, runUser } from "../src/agents/runs.ts";
import { maybeSummarize } from "../src/agents/sessions.ts";
import { saveAgentSpec } from "../src/agents/specs.ts";
import { addMessage, createThread } from "../src/agents/threads.ts";
import { all, one } from "../src/core/db.ts";
import { createSpace } from "../src/core/spaces.ts";
import { accessibleSpaces, addMember, createApiToken, createUser } from "../src/core/users.ts";
import { startServer } from "../src/server/http.ts";

const actions = [
  ["/api/wiki/team/write", { slug: "demo", title: "项目说明", question: "项目 A 是什么？" }],
  ["/api/wiki/team/lint", {}],
  ["/api/memory-folders/organize", { space: "team" }],
  ["/api/wiki/team/organize", {}],
] as const;

async function check(app: ReturnType<typeof sqliteTestApp>) {
  const userId = "editor", spaceId = "team";
  createSpace(app, { id: spaceId, name: "项目 A" });
  createSpace(app, { id: "other", name: "项目 B" });
  const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true, secure: false });
  try {
    const runs = new Map<string, string>();
    for (const id of ["reader", userId]) {
      createUser(app, { id, name: id });
      addMember(app, spaceId, id, id);
      const token = createApiToken(app, id, "test");
      for (const [url, payload] of actions) {
        const res = await server.inject({ method: "POST", url, headers: { authorization: `Bearer ${token}` }, payload });
        assert.equal(res.statusCode, id === userId ? 200 : 403, `${id} ${url} 返回 ${res.statusCode}`);
        if (id === userId) runs.set(url, res.json().id);
      }
      if (id === "reader") assert.equal(all(app.db, "select id from runs").length, 0, "只读成员不应排入任何运行");
    }

    const thread = createThread(app, { userId, channel: "web", spaceId });
    addMessage(app, thread.id, "user", "整理项目 A 的说明。");
    const summary = maybeSummarize(app, thread.id, 1);
    assert.ok(summary, "没有排入会话摘要");
    runs.set("会话摘要", summary.id);
    saveAgentSpec(app, { name: "sample", description: "整理示例", prompt: "整理项目说明。" }, "user");
    await receive(app, { userId, conversationId: thread.id, text: "/as sample 整理项目说明" });
    const agents = all<{ id: string }>(app.db, "select id from runs where kind = 'agent'");
    assert.equal(agents.length, 1, "单次交办应排入一条运行");
    runs.set("单次交办", agents[0].id);

    const parentId = runs.get("/api/wiki/team/organize");
    assert.ok(parentId);
    runs.set("继承父运行", createRun(app, { kind: "wiki-lint", spaceId, parentId, title: "检查页面" }).id);
    const allowed = accessibleSpaces(app, userId);
    assert.ok(allowed && allowed.includes(spaceId) && !allowed.includes("other"));
    let mismatches = 0;
    for (const [label, id] of runs) {
      const row = one<{ user_id: string | null; scope: string | null; status: string }>(app.db,
        "select user_id,scope,status from runs where id=?", id);
      assert.ok(row && row.status === "queued", `${label} 没有留在队列里`);
      const scope: unknown = row.scope && JSON.parse(row.scope);
      const resolved = runUser(app, id);
      const ok = row.user_id === userId && resolved === userId && Array.isArray(scope) &&
        scope.includes(spaceId) && scope.every(s => allowed.includes(s));
      if (!ok) mismatches++;
      console.log(`${ok ? "通过" : "待修"}  ${label}  user_id=${row.user_id}  runUser=${resolved}  scope=${row.scope}`);
    }
    return mismatches;
  } finally {
    await server.close();
  }
}

const args = process.argv.slice(2);
if (args.some(a => a !== "--check")) throw new Error("用法为 node scripts/check-run-identities.ts [--check]");
const home = mkdtempSync(join(tmpdir(), "omem-test-identities-"));
try {
  const app = sqliteTestApp(home);
  try {
    const mismatches = await check(app);
    if (mismatches && args.includes("--check")) process.exitCode = 1;
  } finally { app.db.close(); }
} finally { rmSync(home, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }); }
