import { afterEach, expect, it } from "vitest";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { listVisibleProposals, readProposalDetail, submitDraft } from "../../../../src/kernel/proposals/service.ts";
import { notePersonalSkillRead, promoteTick } from "../../../../src/context/skills/skill-promote.ts";
import { savePersonalSkill } from "../../../../src/context/skills/personal-skills.ts";
import { testApp } from "../../../helpers.ts";

type TestApp = Awaited<ReturnType<typeof testApp>>;
const apps: TestApp[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
const caller = (userId: string) => ({ userId, runId: null });
const skill = { name: "weekly", description: "整理周报", body: "先按项目分段，再写风险", files: { "references/check.md": "交之前核对日期" } };

async function submitted() {
  const app = await testApp(); apps.push(app);
  for (const [id, name] of [["wang", "小王"], ["lin", "小林"], ["chen", "小陈"]]) await createUser(app, { id, name });
  await createSpace(app, { id: "project-a", name: "项目 A" });
  await addMember(app, "project-a", "wang", "editor");
  await addMember(app, "project-a", "lin", "manager");
  await addMember(app, "project-a", "chen", "editor");
  app.config.members.assist.defaults.skills = true;
  savePersonalSkill(app, "wang", skill, "user");
  for (let i = 0; i < 5; i++) await notePersonalSkillRead(app, "wang", "weekly", `run-${i}`);
  await promoteTick(app);
  const [draft] = (await listVisibleProposals(app, caller("wang"), { kind: "skill.hint", limit: 10 })).entries;
  return { app, draft };
}
const submit = (app: TestApp, draft: Awaited<ReturnType<typeof submitted>>["draft"]) =>
  submitDraft(app, caller("wang"), draft.ref, { version: draft.version, to: { level: "space", spaceId: "project-a" } });

it("提交后决定人看到描述、正文和附带文件", async () => {
  const { app, draft } = await submitted();
  const pending = await submit(app, draft);
  const detail = await readProposalDetail(app, caller("lin"), pending.ref);
  expect(detail.actions).toContain("adopt");
  expect(detail.diff).toEqual([
    { label: "描述", before: null, after: skill.description },
    { label: "技能正文", before: null, after: skill.body },
    { label: "references/check.md", before: null, after: "交之前核对日期" },
  ]);
  expect((await readProposalDetail(app, caller("wang"), pending.ref)).diff).toEqual(detail.diff);
});

it("提交后个人技能又改了，决定人只看到技能名和“内容已变化”", async () => {
  const { app, draft } = await submitted();
  const pending = await submit(app, draft);
  savePersonalSkill(app, "wang", { ...skill, body: "私下改过的新正文", files: { "references/check.md": "私下的新附件" } }, "user");
  const detail = await readProposalDetail(app, caller("lin"), pending.ref);
  expect(detail.diff).toEqual([
    { label: "候选技能", before: null, after: "weekly" },
    { label: "提示", before: null, after: "内容已变化，需提议人重新确认" },
  ]);
  expect(JSON.stringify(detail)).not.toMatch(/私下|先按项目分段/);
});

it("草稿只给主人看，diff 仍只有技能名；不是决定人的成员读不到提交后的记录", async () => {
  const { app, draft } = await submitted();
  expect((await readProposalDetail(app, caller("wang"), draft.ref)).diff).toEqual([{ label: "候选技能", before: null, after: "weekly" }]);
  for (const userId of ["lin", "chen"]) await expect(readProposalDetail(app, caller(userId), draft.ref)).rejects.toMatchObject({ status: 404 });
  const pending = await submit(app, draft);
  await expect(readProposalDetail(app, caller("chen"), pending.ref)).rejects.toMatchObject({ status: 404 });
});
