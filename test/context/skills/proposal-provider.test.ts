import { afterEach, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, removeMember } from "../../../src/core/users.ts";
import { setAssist } from "../../../src/kernel/identity/member-assist.ts";
import { findSkill } from "../../../src/kernel/agent/prompt/specs.ts";
import { applyProposal, rejectProposal, expireProposals } from "../../../src/kernel/proposals/proposals.ts";
import { findProposalKind, registerProposalKind } from "../../../src/kernel/proposals/registry.ts";
import { decodeProposalCursor } from "../../../src/kernel/proposals/repository.ts";
import { skillShareProposalKind as sharing } from "../../../src/context/skills/proposals/provider.ts";
import { offeredVersion, shareSchema } from "../../../src/context/skills/share/schema.ts";
import { findPersonalSkill, savePersonalSkill } from "../../../src/context/skills/personal-skills.ts";
import { proposeShare } from "../../../src/context/skills/skill-share.ts";

const apps: ReturnType<typeof testApp>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
const caller = (userId: string) => ({ userId, runId: null });
const privateSkill = { name: "weekly", description: "整理周报", body: "私稿：只写自己的计划",
  files: { "references/steps.md": "主人确认公开的附件" } };
function setup() {
  const app = testApp(); apps.push(app);
  createUser(app, { id: "writer", name: "提议人", role: "member" });
  createUser(app, { id: "lead", name: "空间管理者", role: "member" });
  createUser(app, { id: "admin", name: "全库管理者", role: "admin" });
  createSpace(app, { id: "project-a", name: "项目 A" });
  addMember(app, "project-a", "writer", "editor");
  addMember(app, "project-a", "lead", "manager");
  setAssist(app, { defaults: { skills: true } });
  savePersonalSkill(app, "writer", privateSkill, "user");
  const offer = (to = "project-a", body = "团队版：先列进度，再列风险") =>
    proposeShare(app, "writer", { source: "weekly", to, body }, null).id!;
  return { app, offer };
}
const state = (app: ReturnType<typeof testApp>, id: string) => one<{ status: string }>(app.db, "select status from profile_proposals where id=?", id)!.status;

it("provider 只导出，由调用方登记", () => {
  expect(findProposalKind("skill.share")).toBeUndefined();
  registerProposalKind(null, sharing);
  expect(findProposalKind("skill.share")).toBe(sharing);
});

it("旧入口采纳后 provider 读到同一条 applied，provider 采纳后旧表也为 applied", async () => {
  const first = setup(), oldId = first.offer();
  applyProposal(first.app, oldId, "lead");
  expect((await sharing.read(first.app, oldId, caller("lead"))).proposal).toMatchObject({
    ref: { kind: "skill.share", id: oldId }, state: "applied", nativeState: "applied", decided: { by: "lead" }, resultRefs: ["skill:weekly"],
  });
  const second = setup(), id = second.offer();
  const detail = await sharing.read(second.app, id, caller("lead"));
  expect(detail.actions).toEqual(["adopt", "reject"]);
  const result = await sharing.adopt!(second.app, detail.proposal, caller("lead"));
  expect(result.state).toBe("applied");
  expect(state(second.app, id)).toBe("applied");
  expect(findSkill(second.app, "weekly")?.body).toBe("团队版：先列进度，再列风险");
  expect(findPersonalSkill(second.app, "writer", "weekly")).toBeNull();
  expect(all(second.app.db, "select * from proposals")).toEqual([]);
});

it("空间管理者只决定本空间，全库分享由 agents.manage 决定", async () => {
  const { app, offer } = setup(), id = offer();
  expect((await sharing.read(app, id, caller("writer"))).actions).toEqual([]);
  await expect(sharing.read(app, id, caller("admin"))).rejects.toMatchObject({ status: 403 });
  const global = setup(), full = global.offer("all");
  expect((await sharing.list(global.app, { limit: 10 }, caller("lead"))).entries).toEqual([]);
  await expect(sharing.read(global.app, full, caller("lead"))).rejects.toMatchObject({ status: 403 });
  const detail = await sharing.read(global.app, full, caller("admin"));
  expect(detail.proposal.decision).toEqual({ action: "agents.manage" });
  expect(sharing.decision(global.app, detail.proposal)).toEqual(detail.proposal.decision);
  await sharing.adopt!(global.app, detail.proposal, caller("admin"));
  expect(state(global.app, full)).toBe("applied");
});

it("决定者只读公开版，不带个人原稿、原附件的新内容和私人运行", async () => {
  const { app, offer } = setup(), id = offer();
  run(app.db, "update profile_proposals set run_id=? where id=?", "private-run", id);
  savePersonalSkill(app, "writer", { ...privateSkill, files: { "references/steps.md": "原附件私下的新内容" } }, "user");
  const detail = await sharing.read(app, id, caller("lead"));
  expect(detail.proposal.origin.runId).toBeNull();
  expect(detail.proposal.change).not.toHaveProperty("sourceVersion");
  expect(JSON.stringify(detail)).not.toMatch(/私稿|私下的新内容|private-run/);
  expect(JSON.stringify(detail)).toContain("主人确认公开的附件");
  expect(detail.diff).toEqual([{ label: "技能正文", before: null, after: "团队版：先列进度，再列风险" }]);
  const own = await sharing.read(app, id, caller("writer"));
  expect(own.proposal.origin.runId).toBe("private-run");
  expect(own.proposal.version).toBe(offeredVersion(shareSchema.parse(JSON.parse(one<{ body: string }>(app.db, "select body from profile_proposals where id=?", id)!.body))));
  await expect(sharing.adopt!(app, detail.proposal, caller("lead"))).rejects.toMatchObject({ status: 409 });
  expect(state(app, id)).toBe("pending");
});

it("名单撤权、换人、重提旧版本和过期都保留原写入闸门", async () => {
  const { app, offer } = setup(), id = offer();
  const old = (await sharing.read(app, id, caller("lead"))).proposal;
  await expect(sharing.adopt!(app, { ...old, version: "wrong" }, caller("lead"))).rejects.toMatchObject({ status: 409 });
  expect(offer("project-a", "团队版更新")).toBe(id);
  await expect(sharing.reject!(app, old, caller("lead"), "旧版本")).rejects.toMatchObject({ status: 409 });
  const latest = (await sharing.read(app, id, caller("lead"))).proposal;
  addMember(app, "project-a", "writer", "manager");
  expect((await sharing.read(app, id, caller("writer"))).actions).toEqual([]);
  await expect(sharing.adopt!(app, latest, caller("writer"))).rejects.toMatchObject({ status: 403 });
  removeMember(app, "project-a", "lead");
  expect((await sharing.list(app, { limit: 10 }, caller("lead"))).entries).toEqual([]);
  await expect(sharing.adopt!(app, latest, caller("lead"))).rejects.toMatchObject({ status: 403 });
  run(app.db, "update profile_proposals set created_at=?,expiry_notice_at=? where id=?", "2020-01-01T00:00:00.000Z", "2020-01-01T00:00:00.000Z", id);
  await expireProposals(app);
  expect((await sharing.read(app, id, caller("writer"))).proposal.state).toBe("expired");
  await expect(sharing.adopt!(app, latest, caller("writer"))).rejects.toMatchObject({ status: 409 });
});

it("provider 拒绝和旧入口拒绝都保留个人副本与相同状态", async () => {
  const first = setup(), id = first.offer();
  const proposal = (await sharing.read(first.app, id, caller("lead"))).proposal;
  expect((await sharing.reject!(first.app, proposal, caller("lead"), "暂不发布")).state).toBe("rejected");
  expect(state(first.app, id)).toBe("rejected");
  expect(findPersonalSkill(first.app, "writer", "weekly")).not.toBeNull();
  const second = setup(), oldId = second.offer();
  rejectProposal(second.app, oldId, "lead");
  expect((await sharing.read(second.app, oldId, caller("writer"))).proposal.state).toBe("rejected");
});

it("分页先过滤可见性，跨批次和同时间游标不丢条目，状态与空间筛选一致", async () => {
  const { app, offer } = setup(), visible = offer();
  const body = JSON.parse(one<{ body: string }>(app.db, "select body from profile_proposals where id=?", visible)!.body);
  run(app.db, "update profile_proposals set created_at=? where id=?", "2026-12-01T00:00:00.000Z", visible);
  for (let i = 0; i < 205; i++) run(app.db,
    "insert into profile_proposals(id,target,kind,title,body,reason,status,created_at) values(?,'assistant','share',?,?,?,'pending',?)",
    `hidden-${i}`, "别的空间", JSON.stringify({ ...body, from: "other", to: "elsewhere" }), "", "2026-12-02T00:00:00.000Z");
  run(app.db, "insert into profile_proposals(id,target,kind,title,body,reason,status,created_at) values(?,'assistant','share',?,?,?,'rejected',?)",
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
});
