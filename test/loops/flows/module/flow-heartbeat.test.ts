import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import "../../../../src/main.ts"; // registers the real heartbeat schedule and run handler
import { one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { addMaterials } from "../../../../src/context/items/work/materials.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { __testHandlers, listRuns } from "../../../../src/kernel/agent/run/runs.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { ensureDefaultSchedules, triggerSchedule } from "../../../../src/kernel/runs/scheduler.ts";
import { saveFlow } from "../../../../src/loops/flows/definitions.ts";
import { startFlow } from "../../../../src/loops/flows/engine.ts";
import { initFollow } from "../../../../src/loops/flows/follow/sources.ts";
import { getStage } from "../../../../src/loops/flows/store.ts";
import { setItemListening } from "../../../../src/loops/intake/listen-items.ts";
import { testApp } from "../../../helpers.ts";

it("流程关着时，实际巡检仍排独立事项跟进和本地提交归属，不跑旧阶段的跟进", async () => {
  const app = await testApp();
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("心跳夹具不连接外部服务"));
  try {
    app.config.flows.follow.maxMessages = 1;
    app.config.flows.commits.quietMinutes = 0;
    const project = (title: string) => upsertItem(app, undefined, { title, spaceId: "personal" }, "user");
    const plain = await project("普通事项");
    const staged = await project("旧流程事项");
    await saveFlow(app, "id: demo\nname: 示例流程\nstages:\n  - id: check\n    name: 核验\n    note: 等本人核验。\n    by: wait\n    gate: confirm\n", "owner");
    await startFlow(app, staged.id, "demo", { actor: "owner", userId: "owner" });
    const before = await getStage(app, staged.id, "check");
    await setItemListening(app, plain.id, true);
    for (const item of [plain, staged]) {
      const doc = { spaceId: "personal", kind: "doc" as const, uri: "fixture:" + item.id, title: item.title };
      const src = (await upsertSource(app, { ...doc, text: "已有说明" })).id;
      await addMaterials(app, item.id, [{ kind: "source", ref: src }], "owner");
      await initFollow(app, item.id);
      await run(app.db, "update item_follow_cursors set source_updated_at=? where item_id=? and source_id=?", "2000-01-01T00:00:00Z", item.id, src);
      await upsertSource(app, { ...doc, text: "已有说明\n新的执行依据：" + item.title });
    }

    const repo = join(app.home, "repo");
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: join(repo, "absent-config"), GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Example", GIT_AUTHOR_EMAIL: "example@example.test",
        GIT_COMMITTER_NAME: "Example", GIT_COMMITTER_EMAIL: "example@example.test" } }).trim();
    git("init", "-q", "-b", "main", "--template=");
    git("config", "user.name", "Example");
    git("config", "user.email", "example@example.test");
    git("commit", "-qm", "空仓库基线", "--allow-empty");
    await createSpace(app, { kind: "repo", id: "testrepo", name: "本地测试仓库", rootPath: repo });
    syncModules({ modules: { disabled: ["flows"] } });
    await ensureDefaultSchedules(app);
    const tick = async () => {
      expect(await triggerSchedule(app, "heartbeat")).toBe(true);
      const job = (await listRuns(app, { kind: "heartbeat", status: "queued" }))[0];
      expect(job).toBeDefined();
      await __testHandlers.get("heartbeat")!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
      await run(app.db, "update runs set status='done' where id=?", job.id);
    };
    await tick();
    expect((await listRuns(app, { kind: "item-follow", status: "queued" })).map(r => r.input.itemId)).toEqual([plain.id]);
    expect(await getStage(app, staged.id, "check")).toEqual(before);
    expect(await one(app.db, "select commit_id from git_commit_cursors where space_id=? and branch='main'", "testrepo")).toEqual({ commit_id: git("rev-parse", "HEAD") });
    expect(await listRuns(app, { kind: "commit-claim", includeQuiet: true })).toHaveLength(0);

    writeFileSync(join(repo, "fixture.txt"), "post-baseline\n");
    git("add", "fixture.txt"); git("commit", "-qm", "变更说明");
    // The production scanner checks at most twice an hour. Make the previously checked repo due again.
    await run(app.db, "update kv set value='2000-01-01T00:00:00Z' where key='flow-commits:testrepo'");
    await tick();
    const claims = await listRuns(app, { kind: "commit-claim", includeQuiet: true });
    expect(claims).toHaveLength(1);
    expect(claims[0].input.task).toContain("fixture.txt");
  } finally {
    fetch.mockRestore();
    syncModules({});
    app.db.close();
    rmSync(app.home, { recursive: true, force: true });
  }
}, 60_000);
