import { afterEach, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace, getSpace, updateSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, removeMember } from "../../../src/core/users.ts";
import { setAssist } from "../../../src/kernel/identity/member-assist.ts";
import { findAgentSpec, findSkill, saveAgentSpec, saveSkill, saveSkillFile, skillsOutsideScope, spaceSkillNames, skillIndex } from "../../../src/kernel/agent/prompt/specs.ts";
import { applyProposal, rejectProposal } from "../../../src/context/profiles/proposals/apply.ts";
import { expireProposals } from "../../../src/loops/improve/proposals/expiry.ts";
import { findProposalKind, registerProposalKind } from "../../../src/kernel/proposals/registry.ts";
import { decodeProposalCursor, listMergedProposals } from "../../../src/kernel/proposals/repository.ts";
import { skillShareProposalKind as sharing } from "../../../src/context/skills/proposals/provider.ts";
import { skillPublishProposalKind as publishing } from "../../../src/context/skills/proposals/promotion.ts";
import { offeredVersion, shareSchema } from "../../../src/context/skills/share/schema.ts";
import { findPersonalSkill, savePersonalSkill } from "../../../src/context/skills/personal-skills.ts";
import { proposeShare } from "../../../src/context/skills/skill-share.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
const caller = (userId: string) => ({ userId, runId: null });
const privateSkill = { name: "weekly", description: "整理周报", body: "私稿：只写自己的计划",
  files: { "references/steps.md": "主人确认公开的附件" } };
async function setup() {
  const app = await testApp(); apps.push(app);
  await createUser(app, { id: "writer", name: "提议人", role: "member" });
  await createUser(app, { id: "lead", name: "空间管理者", role: "member" });
  await createUser(app, { id: "admin", name: "全库管理者", role: "admin" });
  await createSpace(app, { id: "project-a", name: "项目 A" });
  await addMember(app, "project-a", "writer", "editor");
  await addMember(app, "project-a", "lead", "manager");
  await setAssist(app, { defaults: { skills: true } });
  savePersonalSkill(app, "writer", privateSkill, "user");
  const offer = async (to = "project-a", body = "团队版：先列进度，再列风险") =>
    (await proposeShare(app, "writer", { source: "weekly", to, body }, null)).id!;
  return { app, offer };
}
const state = async (app: Awaited<ReturnType<typeof testApp>>, id: string) => (await one<{ status: string }>(app.db, "select status from profile_proposals where id=?", id))!.status;

it("provider 只导出，常驻种类由组装处登记一次", () => {
  // src/app/proposal-code.ts names the permanent kinds; a second registration of the same kind is refused.
  expect(findProposalKind("skill.share")).toBe(sharing);
  expect(findProposalKind("skill.publish")).toBe(publishing);
  expect(() => registerProposalKind(null, sharing)).toThrow(/登记了两次/);
  expect(() => registerProposalKind(null, publishing)).toThrow(/登记了两次/);
});

async function publishingSetup() {
  const { app, offer } = await setup(), shareId = await offer();
  await applyProposal(app, shareId, "lead");
  await createSpace(app, { id: "project-b", name: "项目 B" });
  await updateSpace(app, "project-b", { settings: { skills: ["weekly", "other-skill"], retained: "保留" } });
  saveAgentSpec(app, { name: "helper", description: "示例助手", prompt: "协助整理", skills: ["weekly"] }, "user");
  const proposal = await publishing.create!(app, { spaceId: "project-a", name: "weekly", reviewers: ["lead"] }, caller("writer"));
  return { app, shareId, proposal };
}

it("空间发布确认前范围不变，有 agents.manage 的人确认后所有原空间仍能用", async () => {
  const { app, shareId, proposal } = await publishingSetup();
  const before = findSkill(app, "weekly"), profile = findAgentSpec(app, "helper");
  expect(await state(app, shareId)).toBe("applied");
  expect(await skillsOutsideScope(app, [], [])).toContain("weekly");
  expect(await skillsOutsideScope(app, [], ["project-a"])).not.toContain("weekly");
  expect(await skillsOutsideScope(app, [], ["project-b"])).not.toContain("weekly");
  expect((await publishing.read(app, proposal.ref.id, caller("writer"))).actions).toEqual([]);
  await expect(publishing.adopt!(app, proposal, caller("lead"))).rejects.toMatchObject({ status: 403 });
  const review = await publishing.read(app, proposal.ref.id, caller("admin"));
  expect(review.actions).toEqual(["adopt", "reject"]);
  expect(review.proposal.decision).toEqual({ action: "agents.manage" });
  expect(publishing.summary(proposal).link).toBe("#/agents?tab=skills&name=weekly");
  expect(review.diff[0]).toMatchObject({ label: "技能使用范围", before: "project-a、project-b" });
  await publishing.validate(app, proposal, caller("admin"));
  const adopted = await publishing.adopt!(app, proposal, caller("admin"));
  expect(adopted).toMatchObject({ state: "applied", nativeState: "applied", decided: { by: "admin" }, resultRefs: ["skill:weekly"] });
  expect(adopted.version).not.toBe(proposal.version);
  for (const space of [[], ["project-a"], ["project-b"], ["elsewhere"]]) expect(await skillsOutsideScope(app, [], space)).not.toContain("weekly");
  expect(await skillIndex(app)).toContain("weekly");
  expect(spaceSkillNames((await getSpace(app, "project-a")).settings)).toEqual([]);
  expect((await getSpace(app, "project-b")).settings).toEqual({ skills: ["other-skill"], retained: "保留" });
  expect(findSkill(app, "weekly")).toEqual(before);
  expect(findAgentSpec(app, "helper")).toEqual(profile);
  expect((await sharing.read(app, shareId, caller("writer"))).proposal.state).toBe("applied");
});

it("发布的错误版本、正文或附件变更返回 409，所有挂载与 pending 原样保留", async () => {
  const { app, proposal } = await publishingSetup();
  await expect(publishing.adopt!(app, { ...proposal, version: "wrong" }, caller("admin"))).rejects.toMatchObject({ status: 409 });
  await saveSkillFile(app, "weekly", "references/steps.md", "修改后的说明");
  await expect(publishing.adopt!(app, proposal, caller("admin"))).rejects.toMatchObject({ status: 409 });
  expect((await publishing.read(app, proposal.ref.id, caller("writer"))).proposal.state).toBe("pending");
  expect(spaceSkillNames((await getSpace(app, "project-a")).settings)).toContain("weekly");
  expect(spaceSkillNames((await getSpace(app, "project-b")).settings)).toContain("weekly");
  const next = await publishing.create!(app, { spaceId: "project-a", name: "weekly" }, caller("writer"));
  await saveSkill(app, { name: "weekly", description: "新版说明", body: "新的正文" }, "user");
  await expect(publishing.validate(app, next, caller("admin"))).rejects.toMatchObject({ status: 409 });
});

it("发布范围变更或过期也返回 409，拒绝仅更新新提议，不改变技能与旧 share", async () => {
  const { app, proposal, shareId } = await publishingSetup();
  await createSpace(app, { id: "project-c", name: "项目 C" });
  await updateSpace(app, "project-c", { settings: { skills: ["weekly"] } });
  await expect(publishing.adopt!(app, proposal, caller("admin"))).rejects.toMatchObject({ status: 409 });
  const expired = await publishing.create!(app, { spaceId: "project-a", name: "weekly" }, caller("writer"));
  await run(app.db, "update proposals set expires_at=? where id=?", "2020-01-01T00:00:00.000Z", expired.ref.id);
  expect((await publishing.read(app, expired.ref.id, caller("admin"))).actions).toEqual([]);
  await expect(publishing.adopt!(app, expired, caller("admin"))).rejects.toMatchObject({ status: 409 });
  await expect(publishing.reject!(app, expired, caller("admin"), "过期版本")).rejects.toMatchObject({ status: 409 });
  expect((await publishing.reject!(app, proposal, caller("admin"), "暂不扩大范围")).state).toBe("rejected");
  expect(await state(app, shareId)).toBe("applied");
  expect(await skillsOutsideScope(app, [], [])).toContain("weekly");
  await expect(publishing.adopt!(app, proposal, caller("admin"))).rejects.toMatchObject({ status: 409 });
});

it("发布只接受可读的空间技能，名单由宿主生成且失权或后来加入不能复用", async () => {
  const { app, proposal } = await publishingSetup();
  await expect(publishing.create!(app, { spaceId: "project-b", name: "weekly" }, caller("writer"))).rejects.toMatchObject({ status: 403 });
  await expect(publishing.create!(app, { spaceId: "project-a", name: "missing" }, caller("writer"))).rejects.toMatchObject({ status: 409 });
  const stored = proposal.change as { reviewers: string[] };
  expect(stored.reviewers).toContain("admin");
  expect(stored.reviewers).not.toContain("lead");
  await createUser(app, { id: "later-admin", name: "后来的管理者", role: "admin" });
  await expect(publishing.read(app, proposal.ref.id, caller("later-admin"))).rejects.toMatchObject({ status: 403 });
  await run(app.db, "update users set role='member' where id='admin'");
  await expect(publishing.adopt!(app, proposal, caller("admin"))).rejects.toMatchObject({ status: 403 });
  expect((await publishing.list(app, { limit: 10 }, caller("admin"))).entries).toEqual([]);
  expect((await publishing.list(app, { limit: 10 }, caller("writer"))).entries).toHaveLength(1);
});

it("新提议分页按原仓库游标，过滤调用者、空间、状态、种类且不混入旧 share", async () => {
  const { app, proposal } = await publishingSetup();
  const another = await publishing.create!(app, { spaceId: "project-a", name: "weekly" }, caller("writer"));
  await run(app.db, "update proposals set created_at=? where id=?", "2026-12-01T00:00:00.000Z", proposal.ref.id);
  await run(app.db, "update proposals set created_at=? where id=?", "2026-12-02T00:00:00.000Z", another.ref.id);
  const first = await publishing.list(app, { limit: 1, space: "project-a" }, caller("admin"));
  expect(first.entries.map(p => p.ref.id)).toEqual([another.ref.id]);
  const second = await publishing.list(app, { limit: 1, space: "project-a", cursor: first.next! }, caller("admin"));
  expect(second.entries.map(p => p.ref.id)).toEqual([proposal.ref.id]);
  expect(second.next).toBeNull();
  expect((await publishing.list(app, { limit: 10, kind: "skill.share" }, caller("admin"))).entries).toEqual([]);
  expect((await publishing.list(app, { limit: 10, space: "project-b" }, caller("admin"))).entries).toEqual([]);
  await publishing.reject!(app, another, caller("admin"), "暂缓");
  expect((await publishing.list(app, { limit: 10, state: "pending" }, caller("admin"))).entries.map(p => p.ref.id)).toEqual([proposal.ref.id]);
});

it("旧入口采纳后 provider 读到同一条 applied，provider 采纳后旧表也为 applied", async () => {
  const first = await setup(), oldId = await first.offer();
  await applyProposal(first.app, oldId, "lead");
  expect((await sharing.read(first.app, oldId, caller("lead"))).proposal).toMatchObject({
    ref: { kind: "skill.share", id: oldId }, state: "applied", nativeState: "applied", decided: { by: "lead" }, resultRefs: ["skill:weekly"],
  });
  const second = await setup(), id = await second.offer();
  const detail = await sharing.read(second.app, id, caller("lead"));
  expect(detail.actions).toEqual(["adopt", "reject"]);
  const result = await sharing.adopt!(second.app, detail.proposal, caller("lead"));
  expect(result.state).toBe("applied");
  expect(await state(second.app, id)).toBe("applied");
  expect(findSkill(second.app, "weekly")?.body).toBe("团队版：先列进度，再列风险");
  expect(findPersonalSkill(second.app, "writer", "weekly")).toBeNull();
  expect(await all(second.app.db, "select * from proposals")).toEqual([]);
});

it("空间管理者只决定本空间，全库分享由 agents.manage 决定", async () => {
  const { app, offer } = await setup(), id = await offer();
  expect((await sharing.read(app, id, caller("writer"))).actions).toEqual([]);
  await expect(sharing.read(app, id, caller("admin"))).rejects.toMatchObject({ status: 403 });
  const global = await setup(), full = await global.offer("all");
  expect((await sharing.list(global.app, { limit: 10 }, caller("lead"))).entries).toEqual([]);
  await expect(sharing.read(global.app, full, caller("lead"))).rejects.toMatchObject({ status: 403 });
  const detail = await sharing.read(global.app, full, caller("admin"));
  expect(detail.proposal.decision).toEqual({ action: "agents.manage" });
  expect(await sharing.decision(global.app, detail.proposal)).toEqual(detail.proposal.decision);
  await sharing.adopt!(global.app, detail.proposal, caller("admin"));
  expect(await state(global.app, full)).toBe("applied");
});

it("决定者只读公开版，不带个人原稿、原附件的新内容和私人运行", async () => {
  const { app, offer } = await setup(), id = await offer();
  await run(app.db, "update profile_proposals set run_id=? where id=?", "private-run", id);
  savePersonalSkill(app, "writer", { ...privateSkill, files: { "references/steps.md": "原附件私下的新内容" } }, "user");
  const detail = await sharing.read(app, id, caller("lead"));
  expect(detail.proposal.origin.runId).toBeNull();
  expect(detail.proposal.change).not.toHaveProperty("sourceVersion");
  expect(JSON.stringify(detail)).not.toMatch(/私稿|私下的新内容|private-run/);
  expect(JSON.stringify(detail)).toContain("主人确认公开的附件");
  expect(detail.diff).toEqual([{ label: "技能正文", before: null, after: "团队版：先列进度，再列风险" }]);
  const own = await sharing.read(app, id, caller("writer"));
  expect(own.proposal.origin.runId).toBe("private-run");
  expect(own.proposal.version).toBe(offeredVersion(shareSchema.parse(JSON.parse((await one<{ body: string }>(app.db, "select body from profile_proposals where id=?", id))!.body))));
  await expect(sharing.adopt!(app, detail.proposal, caller("lead"))).rejects.toMatchObject({ status: 409 });
  expect(await state(app, id)).toBe("pending");
});

it("名单撤权、换人、重提旧版本和过期都保留原写入闸门", async () => {
  const { app, offer } = await setup(), id = await offer();
  const old = (await sharing.read(app, id, caller("lead"))).proposal;
  await expect(sharing.adopt!(app, { ...old, version: "wrong" }, caller("lead"))).rejects.toMatchObject({ status: 409 });
  expect(await offer("project-a", "团队版更新")).toBe(id);
  await expect(sharing.reject!(app, old, caller("lead"), "旧版本")).rejects.toMatchObject({ status: 409 });
  const latest = (await sharing.read(app, id, caller("lead"))).proposal;
  await addMember(app, "project-a", "writer", "manager");
  expect((await sharing.read(app, id, caller("writer"))).actions).toEqual([]);
  await expect(sharing.adopt!(app, latest, caller("writer"))).rejects.toMatchObject({ status: 403 });
  await removeMember(app, "project-a", "lead");
  expect((await sharing.list(app, { limit: 10 }, caller("lead"))).entries).toEqual([]);
  await expect(sharing.adopt!(app, latest, caller("lead"))).rejects.toMatchObject({ status: 403 });
  await run(app.db, "update profile_proposals set created_at=?,expiry_notice_at=? where id=?", "2020-01-01T00:00:00.000Z", "2020-01-01T00:00:00.000Z", id);
  await expireProposals(app);
  expect((await sharing.read(app, id, caller("writer"))).proposal.state).toBe("expired");
  await expect(sharing.adopt!(app, latest, caller("writer"))).rejects.toMatchObject({ status: 409 });
});

it("provider 拒绝和旧入口拒绝都保留个人副本与相同状态", async () => {
  const first = await setup(), id = await first.offer();
  const proposal = (await sharing.read(first.app, id, caller("lead"))).proposal;
  expect((await sharing.reject!(first.app, proposal, caller("lead"), "暂不发布")).state).toBe("rejected");
  expect(await state(first.app, id)).toBe("rejected");
  expect(findPersonalSkill(first.app, "writer", "weekly")).not.toBeNull();
  const second = await setup(), oldId = await second.offer();
  await rejectProposal(second.app, oldId, "lead");
  expect((await sharing.read(second.app, oldId, caller("writer"))).proposal.state).toBe("rejected");
});

it("分页先过滤可见性，跨批次和同时间游标不丢条目，状态与空间筛选一致", async () => {
  const { app, offer } = await setup(), visible = await offer();
  const body = JSON.parse((await one<{ body: string }>(app.db, "select body from profile_proposals where id=?", visible))!.body);
  await run(app.db, "update profile_proposals set created_at=? where id=?", "2026-12-01T00:00:00.000Z", visible);
  for (let i = 0; i < 205; i++) await run(app.db,
    "insert into profile_proposals(id,target,kind,title,body,reason,status,created_at) values(?,'assistant','share',?,?,?,'pending',?)",
    `hidden-${i}`, "别的空间", JSON.stringify({ ...body, from: "other", to: "elsewhere" }), "", "2026-12-02T00:00:00.000Z");
  await run(app.db, "insert into profile_proposals(id,target,kind,title,body,reason,status,created_at) values(?,'helper','share',?,?,?,'rejected',?)",
    "z-visible", "已处理", JSON.stringify(body), "", "2026-12-01T00:00:00.000Z");
  const first = await sharing.list(app, { limit: 1 }, caller("lead"));
  expect(first.entries.map(p => p.ref.id)).toEqual([visible]);
  expect(decodeProposalCursor(first.next!).kind).toBe("skill.share");
  const second = await sharing.list(app, { limit: 1, cursor: first.next! }, caller("lead"));
  expect(second.entries.map(p => p.ref.id)).toEqual(["z-visible"]);
  expect(second.next).toBeNull();
  expect((await sharing.list(app, { limit: 10, state: "rejected", space: "project-a" }, caller("lead"))).entries.map(p => p.ref.id)).toEqual(["z-visible"]);
  expect((await sharing.list(app, { limit: 10, space: "elsewhere" }, caller("lead"))).entries).toEqual([]);
  expect((await sharing.list(app, { limit: 10, kind: "skill.publish" }, caller("lead"))).entries).toEqual([]);
  await expect(sharing.list(app, { limit: 0 }, caller("lead"))).rejects.toMatchObject({ status: 400 });
  expect(sharing.summary(first.entries[0]).link).toBe(`#/evolution?entry=${encodeURIComponent(`proposal:${visible}`)}`);
  expect((await listMergedProposals(app, [sharing], { limit: 200 }, caller("lead"))).entries.map(p => p.ref.id)).toEqual([visible, "z-visible"]);
  const listed = (await sharing.list(app, { limit: 10 }, caller("lead"))).entries;
  expect(JSON.stringify(listed)).not.toContain(privateSkill.body);
});
