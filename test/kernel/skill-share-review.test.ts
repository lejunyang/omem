import { afterEach, expect, it } from "vitest";
import { answerAsk, getAsk, listAsks } from "../../src/kernel/asks/asks.ts";
import { listEvolution } from "../../src/loops/improve/evolution.ts";
import { applyProposal, rejectProposal } from "../../src/context/profiles/proposals/apply.ts";
import { expireProposals } from "../../src/loops/improve/proposals/expiry.ts";
import { findSkill, skillsOutsideScope, spaceSkillNames } from "../../src/kernel/agent/prompt/specs.ts";
import { findPersonalSkill, savePersonalSkill } from "../../src/context/skills/personal-skills.ts";
import { proposeShare } from "../../src/context/skills/skill-share.ts";
import { all, one, run } from "../../src/core/db.ts";
import { setAssist } from "../../src/kernel/identity/member-assist.ts";
import { createSpace, getSpace } from "../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, personalSpaceId, removeMember } from "../../src/core/users.ts";
import { startServer } from "../../src/app/http/server.ts";
import { pendingProfileProposals, pendingView } from "../../src/context/items/pending.ts";
import { importText } from "../../src/context/sources/import.ts";
import { testApp } from "../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });

const skill = { name: "weekly", description: "整理周报", body: "只保留我的工作",
  files: { "references/steps.md": "按项目汇总", "references/z.md": "写明时间" } };
const share = { to: "shop", source: skill.name, body: "先列进度，再列风险。" };
async function setup() {
  const app = await testApp();
  apps.push(app);
  await createUser(app, { id: "editor", name: "提议人", role: "member" });
  await createUser(app, { id: "lead", name: "管理者", role: "member" });
  await createSpace(app, { id: "shop", name: "项目 A" });
  await addMember(app, "shop", "editor", "editor");
  await addMember(app, "shop", "lead", "manager");
  await setAssist(app, { defaults: { skills: true } });
  savePersonalSkill(app, "editor", skill, "user");
  const offer = async (body = share.body) => (await proposeShare(app, "editor", { ...share, body }, null)).id!;
  const card = async (userId = "lead") => (await listAsks(app, { userId, status: "pending" })).find(a => a.handler === "skill-share")!;
  const state = (id: string) => one(app.db, "select status,resolved_by from profile_proposals where id=?", id);
  return { app, offer, card, state };
}

it("进化操作也核对提议的原名单和当前权限，管理者拿不到主人的历史", async () => {
  const { app, offer, card, state } = await setup();
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const id = await offer();
    const ask = await card();
    const auth = async (user: string) => ({ authorization: "Bearer " + await createApiToken(app, user) });
    const url = "/api/evolution/proposal:" + id;
    const post = async (user: string, action = "adopt") => server.inject({
      method: "POST", url: url + "/" + action, headers: await auth(user), payload: { by: "lead", userId: "owner", to: "*" },
    });
    expect((await server.inject({ url, headers: await auth("lead") })).statusCode).toBe(403);
    expect((await post("editor")).statusCode).toBe(403);
    expect((await post("owner")).statusCode).toBe(403);
    expect((await post("lead", "undo")).statusCode).toBe(403);
    await removeMember(app, "shop", "lead");
    expect((await post("lead")).statusCode).toBe(403);
    await addMember(app, "shop", "editor", "manager");
    expect((await post("editor")).statusCode).toBe(403);
    expect(await state(id)).toMatchObject({ status: "pending" });
    await addMember(app, "shop", "lead", "manager");
    expect((await post("lead")).statusCode).toBe(200);
    expect(await state(id)).toEqual({ status: "applied", resolved_by: "lead" });
    expect((await getAsk(app, ask.id)).status).not.toBe("pending");
    expect(spaceSkillNames((await getSpace(app, "shop")).settings)).toContain(skill.name);
  } finally { await server.close(); }
});

it("三人团队只靠空间管理者采纳，提议只带确认过的版本，提议人单独收到结果", async () => {
  const { app, card, state } = await setup();
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const auth = async (user: string) => ({ authorization: "Bearer " + await createApiToken(app, user) });
    const post = async (user: string, url: string, payload: Record<string, unknown>) => server.inject({ method: "POST", url, headers: await auth(user), payload });
    const offered = await post("editor", "/api/my/skills/weekly/share", { to: "shop", body: share.body, userId: "owner" });
    expect(offered.statusCode, offered.body).toBe(200);
    const id = offered.json().id, a = await card();
    expect(a).toMatchObject({ userId: "lead", answerers: ["lead"], runId: null, conversationId: null });
    expect(a.question).toContain(share.body);
    expect(a.question).toContain("按项目汇总");
    expect(a.question).not.toContain(skill.body);
    expect(await card("owner")).toBeUndefined();
    expect((await listEvolution(app)).entries.find(e => e.id === `proposal:${id}`)?.actions).toEqual([]);
    expect(await all(app.db, "select user_id from notifications where link=?", `#/ui/${a.id}`)).toEqual([{ user_id: "lead" }]);
    const url = `/api/asks/${a.id}/answer`;
    expect((await post("editor", url, { by: "lead", choice: 0 })).statusCode).toBe(404);
    expect((await post("lead", `/api/asks/${a.id}/question`, { question: "替换显示文字" })).statusCode).toBe(409);
    expect((await getAsk(app, a.id)).question).toBe(a.question);
    expect((await post("owner", `/api/profile-proposals/${id}/apply`, { to: "*" })).statusCode).toBe(403);
    expect((await post("lead", `/api/profile-proposals/${id}/apply`, { to: "*" })).statusCode).toBe(403);
    expect((await post("lead", url, { text: "同意" })).statusCode).toBe(400);
    const accepted = await post("lead", url, { choice: 0, by: "owner", to: "*", body: "改成全库" });
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(await state(id)).toEqual({ status: "applied", resolved_by: "lead" });
    expect(await getAsk(app, a.id)).toMatchObject({ answeredBy: "lead", status: "answered" });
    expect(spaceSkillNames((await getSpace(app, "shop")).settings)).toContain(skill.name);
    expect(await skillsOutsideScope(app, [], [])).toContain(skill.name);
    expect(findSkill(app, skill.name)?.body).toContain(share.body);
    expect(findPersonalSkill(app, "editor", skill.name)).toBeNull();
    expect(await all(app.db, "select user_id from notifications where title like '%被采纳了%'")).toEqual([{ user_id: "editor" }]);
    expect((await post("lead", url, { choice: 1 })).statusCode).toBe(409);
  } finally { await server.close(); }
});

it("第二位管理者能打开通知里的详情。撤权、换人和抢答都不能复用旧卡", async () => {
  const { app, offer, card, state } = await setup();
  await createUser(app, { id: "second", name: "另一位管理者", role: "member" });
  await addMember(app, "shop", "second", "manager");
  const id = await offer(), a = await card();
  expect((await card("second")).id).toBe(a.id);
  expect((await pendingView(app, "second")).pending).toContainEqual(expect.objectContaining({ askId: a.id, label: "技能提议" }));
  expect(await pendingProfileProposals(app, "owner")).toEqual([]);
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const detail = async (user: string) => server.inject({ url: `/api/ui/${a.id}`, headers: { authorization: "Bearer " + await createApiToken(app, user) } });
    expect((await detail("second")).json().ask.question).toContain(share.body);
    await removeMember(app, "shop", "lead");
    expect((await pendingView(app, "lead")).asks).not.toContainEqual(expect.objectContaining({ id: a.id }));
    await run(app.db, "update profile_proposals set created_at=? where id=?", new Date(Date.now() - 13 * 86400_000).toISOString(), id);
    expect((await expireProposals(app)).noticed).toBe(1);
    expect(await all(app.db, "select user_id from notifications where title='技能提议即将到期'")).toEqual([{ user_id: "second" }]);
    expect((await detail("lead")).statusCode).toBe(404);
    await expect(answerAsk(app, a.id, { by: "lead", choice: 0 })).rejects.toMatchObject({ status: 403 });
    await expect(() => rejectProposal(app, id, "lead")).rejects.toThrow(/权限|授权|名单/);
    await addMember(app, "shop", "editor", "manager");
    expect((await detail("editor")).statusCode).toBe(404);
    await answerAsk(app, a.id, { by: "second", choice: 1 });
    expect(await state(id)).toEqual({ status: "rejected", resolved_by: "second" });
    expect(findPersonalSkill(app, "editor", skill.name)).not.toBeNull();
    expect(findSkill(app, skill.name)).toBeNull();
    await expect(() => offer()).rejects.toThrow(/不再提/);
    savePersonalSkill(app, "editor", { ...skill, body: "只调整了个人偏好" }, "user");
    await expect(() => offer()).rejects.toThrow(/不再提/);
    expect(await offer("团队版改为先说结论")).not.toBe(id);
  } finally { await server.close(); }
});

it("改过的个人附件不会随旧版本一起删除，更新后的提议只能按新卡决定", async () => {
  const { app, offer, card, state } = await setup();
  const id = await offer(), old = await card();
  savePersonalSkill(app, "editor", { ...skill, files: { "references/steps.md": "新版说明" } }, "user");
  await expect(answerAsk(app, old.id, { by: "lead", choice: 0 })).rejects.toMatchObject({ status: 409 });
  expect(await state(id)).toMatchObject({ status: "pending" });
  expect((await getAsk(app, old.id)).status).toBe("pending");
  expect(findPersonalSkill(app, "editor", skill.name)).not.toBeNull();
  expect(findSkill(app, skill.name)).toBeNull();
  expect(await offer("新做法")).toBe(id);
  expect((await getAsk(app, old.id)).status).toBe("cancelled");
  expect((await card()).question).toContain("新版说明");
  await expect(answerAsk(app, old.id, { by: "lead", choice: 0 })).rejects.toMatchObject({ status: 409 });
  await answerAsk(app, (await card()).id, { by: "lead", choice: 0 });
  expect(findSkill(app, skill.name)?.body).toContain("新做法");
});

it("采纳前复查目标、提议人的读取权和编辑后的引用，失败不覆盖提议", async () => {
  const { app, offer, card, state } = await setup();
  const privateDoc = await importText(app, personalSpaceId("editor"), { title: "我的计划", text: "下周工作" });
  const ref = `src:${privateDoc.id}#L1-L1`;
  await expect(() => proposeShare(app, "editor", { ...share, description: ref }, null)).rejects.toThrow(/读不到/);
  const id = await offer(), a = await card();
  await expect(() => applyProposal(app, id, "lead", { to: "*" })).rejects.toThrow(/不能决定/);
  await expect(() => applyProposal(app, id, "lead", { body: ref })).rejects.toThrow(/读不到/);
  expect(await state(id)).toMatchObject({ status: "pending" });
  await removeMember(app, "shop", "editor");
  await expect(answerAsk(app, a.id, { choice: 0, by: "lead" })).rejects.toThrow(/团队空间/);
  expect(findSkill(app, skill.name)).toBeNull();
  await addMember(app, "shop", "editor", "editor");
  await answerAsk(app, a.id, { choice: 0, by: "lead" });
  expect(findSkill(app, skill.name)?.body).toContain(share.body);
});

it("提给全库仍要有 Agent 管理权。直接在进化页处理和提议到期都会收起原卡", async () => {
  const { app, offer, card, state } = await setup();
  const full = (await proposeShare(app, "editor", { ...share, to: "all" }, null)).id!;
  const global = await card("owner");
  expect(await card()).toBeUndefined();
  await expect(() => applyProposal(app, full, "lead")).rejects.toThrow(/名单|授权/);
  await rejectProposal(app, full, "owner");
  expect((await getAsk(app, global.id)).status).toBe("cancelled");
  const id = await offer(), a = await card();
  const old = new Date(Date.now() - 20 * 86400_000).toISOString();
  await run(app.db, "update profile_proposals set created_at=?,expiry_notice_at=? where id=?", old, old, id);
  await expireProposals(app);
  expect(await state(id)).toMatchObject({ status: "expired" });
  expect((await getAsk(app, a.id)).status).toBe("cancelled");
});
