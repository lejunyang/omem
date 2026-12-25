import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { seedBundledTaskRules } from "../../../src/context/skills/rule-packs.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { readSkill, seedBuiltinSkills } from "../../../src/kernel/agent/prompt/specs.ts";
import { ASSIGNED_SWEEP_RULE, assignedInput, notifyAssignedSweep, syncAssigned } from "../../../src/context/items/members/assigned-sweep.ts";
import { buildToday } from "../../../src/context/items/today.ts";
import { getItem, itemEvents, listItems } from "../../../src/context/items/store.ts";
import { listNotifications } from "../../../src/kernel/asks/notify.ts";
import { nextRuns } from "../../../src/kernel/runs/scheduler.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { deleteRule, findRule, getRule, saveRule } from "../../../src/loops/rules/store.ts";
import { testApp } from "../../helpers.ts";

const root = resolve(".");
async function enable(app: Awaited<ReturnType<typeof testApp>>) {
  const { temporary: _temporary, ...r } = await getRule(app, ASSIGNED_SWEEP_RULE);
  await saveRule(app, { ...r, enabled: true }, "user", "owner");
}

describe("指派清点", () => {
  it("关掉规则时跳过播种，重开后仍能补上", async () => {
    const app = await testApp();
    try {
      syncModules({ modules: { disabled: ["rules"] } });
      await seedBundledTaskRules(app, root);
      expect(await findRule(app, ASSIGNED_SWEEP_RULE)).toBeNull();
      syncModules({});
      await seedBundledTaskRules(app, root);
      expect((await getRule(app, ASSIGNED_SWEEP_RULE)).enabled).toBe(false);
    } finally { syncModules({}); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
  });

  it("在已有库播种技能和默认关闭的普通定时规则，不覆盖本人启停或删除", async () => {
    const app = await testApp();
    try {
      expect(seedBuiltinSkills(app, root)).toContain("assigned-sweep");
      expect(readSkill(app, "assigned-sweep").body).toContain("没有查这个平台的技能");
      expect(seedBuiltinSkills(app, root)).toEqual([]);
      await seedBundledTaskRules(app, root);
      expect(await getRule(app, ASSIGNED_SWEEP_RULE)).toMatchObject({ enabled: false, trigger: { event: "schedule", cron: "0 9 * * 1-5" }, actions: [{ type: "agent", spec: "assistant", reply: "none" }] });
      expect((await nextRuns(app))[`rule:${ASSIGNED_SWEEP_RULE}`]).toBeNull();
      await enable(app);
      await seedBundledTaskRules(app, root);
      expect((await getRule(app, ASSIGNED_SWEEP_RULE)).enabled).toBe(true);
      expect((await nextRuns(app))[`rule:${ASSIGNED_SWEEP_RULE}`]).not.toBeNull();
      await deleteRule(app, ASSIGNED_SWEEP_RULE);
      await seedBundledTaskRules(app, root);
      expect((await nextRuns(app))[`rule:${ASSIGNED_SWEEP_RULE}`]).toBeUndefined();
    } finally { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
  });

  it("只在已启用的规则运行写入，重查不重复建，改期和结束落在同一件", async () => {
    const app = await testApp();
    try {
      await seedBundledTaskRules(app, root);
      const job = await createRun(app, { userId: "owner", kind: "agent", title: "清点", input: { rule: { id: ASSIGNED_SWEEP_RULE }, spec: "assistant" } });
      const ctx = { spaceId: "personal", runId: job.id, userId: "owner", spaces: ["personal"] };
      const commit = (args: unknown) => syncAssigned(app, assignedInput.parse(args), ctx);
      const item = (n: number, days: number) => ({ action: "save", key: `example.org:${n}`, url: `https://example.org/work/${n}`, title: `项目 A 的工作 ${n}`, state: "open", due_at: new Date(Date.now() + days * 86_400_000).toISOString(), evidence: "查询结果显示指派给本人。" });
      const soon = item(1, 1);
      await expect(() => commit(soon)).rejects.toThrow("已启用");
      await enable(app);
      await expect(() => syncAssigned(app, assignedInput.parse(soon), { ...ctx, spaces: [] })).rejects.toThrow("范围");
      const made = await commit(soon);
      expect(made).toMatchObject({ result: "created", notify: true });
      const id = (made as { id: string }).id;
      expect(await getItem(app, id)).toMatchObject({ status: "open", dueAt: soon.due_at, detail: `原链接：${soon.url}`, sourceRefs: [expect.stringMatching(/^src:/)] });
      expect(await commit(soon)).toEqual({ result: "unchanged", id });
      expect(await itemEvents(app, id)).toHaveLength(1);
      expect(await commit(item(2, 2))).toMatchObject({ result: "created", notify: true });
      expect(await commit(item(3, 6))).toMatchObject({ result: "created", notify: false });
      await notifyAssignedSweep(app, job.id);
      await notifyAssignedSweep(app, job.id);
      expect(await listNotifications(app, "owner")).toHaveLength(1);
      expect((await listNotifications(app, "owner"))[0].title).toContain("新发现 2 件");
      expect((await listNotifications(app, "owner"))[0].body).not.toContain("工作 3");
      // The morning card names what is due within three days; the one further out is on the items page.
      expect((await buildToday(app, undefined, "owner"))?.question).toMatch(/\*\*快到期\*\*：.*项目 A 的工作 [12]/);
      expect((await buildToday(app, undefined, "owner"))?.question).not.toContain("项目 A 的工作 3");
      const changed = item(1, 8);
      expect(await commit(changed)).toMatchObject({ result: "updated", id });
      expect((await getItem(app, id)).dueAt).toBe(changed.due_at);
      expect(await commit({ ...changed, state: "done" })).toMatchObject({ result: "updated", id });
      expect((await getItem(app, id)).status).toBe("done");
      expect(await listItems(app, { status: "all" })).toHaveLength(3);
      expect(await commit({ action: "list" })).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ key: "example.org:3" })]) });
    } finally { await deleteRule(app, ASSIGNED_SWEEP_RULE); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
  });
});
