import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import "../../../src/kernel/agent/jobs.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { __testHandlers, createRun, listRuns, type Run } from "../../../src/kernel/agent/run/runs.ts";
import { queueSkillOrganize, scheduleSkillOrganize } from "../../../src/context/skills/agent-skills.ts";
import { createUser, personalSpaceId } from "../../../src/core/users.ts";
import { one } from "../../../src/core/db.ts";
import { testApp } from "../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) app.db.close();
});

async function setup() {
  const app = await testApp();
  apps.push(app);
  const handle = (job: Run) => __testHandlers.get(job.kind)!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
  return { app, handle };
}

it("成员即使持有管理权限也不能让本机的技能整理任务以自己的身份执行", async () => {
  const { app, handle } = await setup();
  const user = await createUser(app, { name: "管理员", role: "admin" });
  await expect(queueSkillOrganize(app, user.id)).rejects.toMatchObject({ status: 403 });
  const role = vi.spyOn(runner, "runRole");
  for (const [userId, spaceId] of [[user.id, "personal"], ["owner", personalSpaceId(user.id)]]) {
    const job = await createRun(app, { kind: "skill-organize", userId, spaceId, title: "技能分组" });
    await expect(handle(job)).rejects.toMatchObject({ status: 403 });
  }
  expect(role).not.toHaveBeenCalled();
});

it.each(["手动", "定时"])("%s整理本机技能，超过一批后仍记录同一用户和个人空间", async how => {
  const { app, handle } = await setup();
  for (let i = 0; i < 62; ++i) {
    const name = `sample-${i}`;
    const dir = join(app.libraryDir, "_skills", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: 整理项目样例 ${i}\n---\n\n核对事项。\n`);
  }
  app.config.agentSkills.autoOrganize = true;
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5 * 60_000);
  const job = how === "手动" ? await queueSkillOrganize(app, "owner") : await scheduleSkillOrganize(app);
  clock.mockRestore();
  expect(job).toBeTruthy();
  const role = vi.spyOn(runner, "runRole").mockResolvedValue({ profileId: "test", text: "已整理" } as Awaited<ReturnType<typeof runner.runRole>>);
  await handle(job!);
  expect(role.mock.calls[0][1]).toMatchObject({ spaces: ["personal"], readScope: ["personal"] });
  const jobs = await listRuns(app, { kind: "skill-organize" });
  expect(jobs).toHaveLength(2);
  expect(jobs.find(r => r.id !== job!.id)!.input.round).toBe(2);
  for (const r of jobs) {
    expect(r.spaceId).toBe("personal");
    expect(await one(app.db, "select user_id,beneficiary_id,identity_id from runs where id=?", r.id))
      .toEqual({ user_id: "owner", beneficiary_id: "owner", identity_id: "owner" });
  }
});
