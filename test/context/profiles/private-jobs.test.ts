import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { roleOverrideText, roleSourceText, saveRoleOverride } from "../../../src/kernel/agent/prompt/builtin-roles.ts";
import * as oneshot from "../../../src/kernel/agent/backends/oneshot.ts";
import { __testHandlers, createRun, getRun, listRuns, type Run } from "../../../src/kernel/agent/run/runs.ts";
import "../../../src/context/profiles/profile-jobs.ts";
import { saveRole } from "../../../src/kernel/identity/permissions.ts";
import { all, one } from "../../../src/core/db.ts";
import { createApiToken, createUser } from "../../../src/core/users.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp } from "../../helpers.ts";

type Fixture = ReturnType<typeof testApp>;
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

it("档案管理权限不含把私有正文和复盘材料交给模型的权限", async () => {
  const app = testApp();
  saveRole(app, { id: "profiles", name: "档案管理", scope: "global", permissions: ["agents.manage"] });
  createUser(app, { id: "manager", name: "成员", role: "profiles" });
  const headers = { authorization: "Bearer " + createApiToken(app, "manager") };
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
      expect(listRuns(app, { kind })).toHaveLength(0);
      const own = await server.inject({ url, method: "POST", payload: { ...payload, userId: "manager" } });
      expect(own.statusCode, url).toBe(200);
      const id = own.json().runId ?? own.json().id;
      expect(one(app.db, "select kind,user_id,space_id from runs where id=?", id)).toEqual({ kind, user_id: "owner", space_id: "personal" });
      if (kind === "role-merge") {
        expect(roleOverrideText(app, "reviewer")).toBe(copy);
        await execute(app, getRun(app, id));
        expect(ask).toHaveBeenCalledWith(app, expect.stringContaining("严格的评审者"), expect.objectContaining({ userId: "owner" }));
        expect(roleOverrideText(app, "reviewer")?.trim()).toBe(merged.trim());
        const notes = all<{ user_id: string; context: string }>(app.db, "select user_id,context from notifications where title like ?", "内置角色 reviewer%");
        expect(notes.map(n => [n.user_id, JSON.parse(n.context).runId])).toEqual([["owner", id]]);
      }
    }
  } finally { await server.close(); app.db.close(); }
});

it.each(["role-merge", "profile-review"] as const)("%s 执行前检查运行归属，不能靠重试或改输入换人", async kind => {
  const app = testApp();
  try {
    createUser(app, { id: "manager", name: "管理员", role: "admin" });
    const { copy } = conflict(app);
    const ask = vi.spyOn(oneshot, "askModel").mockResolvedValue(null);
    const run = createRun(app, { kind, title: "检查归属", userId: "manager", spaceId: "personal", input: { role: "reviewer", target: "reviewer", userId: "owner" } });
    await expect(execute(app, run)).rejects.toMatchObject({ status: 403 });
    expect(roleOverrideText(app, "reviewer")).toBe(copy);
    expect(ask).not.toHaveBeenCalled();
    expect(all(app.db, "select id from notifications")).toHaveLength(0);
  } finally { app.db.close(); }
});
