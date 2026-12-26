import { seqMap } from "../../../src/core/seq.ts";
import { execFileSync } from "node:child_process";
import { afterEach, expect, it } from "vitest";
import { profileProposalKind } from "../../../src/context/profiles/proposals/provider.ts";
import { findProposalKind } from "../../../src/kernel/proposals/registry.ts";
import { createUser, personalSpaceId } from "../../../src/core/users.ts";
import { pendingProfileProposals } from "../../../src/context/items/pending.ts";
import { skillCandidates } from "../../../src/loops/improve/replay-skills.ts";
import { applyProposal, rejectProposal } from "../../../src/context/profiles/proposals/apply.ts";
import { createProposal } from "../../../src/context/profiles/proposals/store.ts";
import { applyReviewSkill } from "../../../src/loops/improve/proposals/learning.ts";
import { expireProposals } from "../../../src/loops/improve/proposals/expiry.ts";
import { settleOldChanges, UNDO_DAYS } from "../../../src/loops/improve/behavior-changes.ts";
import { answerAsk, createAsk, getAsk } from "../../../src/kernel/asks/asks.ts";
import { findSkill, readAgentSpec, saveAgentSpec } from "../../../src/kernel/agent/prompt/specs.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { one, run } from "../../../src/core/db.ts";
import { testApp } from "../../helpers.ts";
import "../../../src/context/items/today.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
async function setup() { const app = await testApp(); apps.push(app); return app; }
const ago = (days: number) => new Date(Date.now() - days * 86400_000).toISOString();
const status = (app: Awaited<ReturnType<typeof testApp>>, id: string) => one(app.db, "select status,resolved_by from profile_proposals where id=?", id);

it.each([
  "src/context/profiles/proposals/provider.ts",
  "src/context/profiles/proposals/store.ts",
  "src/context/profiles/proposals/apply.ts",
  "src/loops/improve/proposals/learning.ts",
  "src/loops/improve/proposals/expiry.ts",
])("%s 能作为原生入口独立加载", entry => {
  expect(execFileSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify("./" + entry)}); console.log('loaded')`],
    { encoding: "utf8", windowsHide: true }).trim()).toBe("loaded");
});

it("冷加载组装就登记旧 skill-share 卡的回答动作", () => {
  const code = `await import('./src/app/module-code.ts');
    const { askActions } = await import('./src/kernel/asks/handlers.ts');
    if (!askActions.has('skill-share')) throw new Error('旧卡回答动作未登记');
    console.log('registered');`;
  expect(execFileSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", windowsHide: true }).trim()).toBe("registered");
});

it("旧今天卡的档案提议选择仍从回答入口采纳并生效", async () => {
  const app = await setup();
  saveAgentSpec(app, { name: "checks", description: "核对", prompt: "原来的步骤" }, "user");
  const id = await createProposal(app, { target: "checks", kind: "prompt", title: "先核对材料", reason: "复盘", content: { prompt: "先核对材料，再给结论。" }, runId: null });
  const ask = await createAsk(app, { userId: "owner", runId: null, conversationId: null, question: "档案改进建议", options: [], allowText: false,
    ui: { fields: [{ id: `a_${id}`, type: "choice", label: "先核对材料", required: false, options: ["采纳", "不要"] }] }, context: { handler: "today", profiles: [id] } });
  await answerAsk(app, ask.id, { by: "owner", value: { [`a_${id}`]: "采纳" } });
  expect(await status(app, id)).toEqual({ status: "applied", resolved_by: "owner" });
  expect(readAgentSpec(app, "checks").prompt).toBe("先核对材料，再给结论。");
  expect(await getAsk(app, ask.id)).toMatchObject({ status: "answered", consumed: true, result: "已处理：采纳改动 1" });
});

it.each([2, 0])("复盘已有一次获益的待定技能继续延期（采纳阈值 %s）", async threshold => {
  const app = await setup();
  app.config.replay.skills.adoptAfter = threshold;
  const id = await createProposal(app, { target: "assistant", kind: "skill", title: "核对步骤", reason: "复盘", content: { name: "checks", description: "核对", body: "先查材料" }, runId: null });
  await run(app.db, "update profile_proposals set created_at=?,expiry_notice_at=? where id=?", ago(16), ago(3), id);
  await run(app.db, "insert into replay_effects(id,replay_id,target_kind,target_id,effect,status,at) values(?,?,'skill',?,'helped','applied',?)", "win-a", "replay-a", `proposal:${id}`, ago(1));
  expect(await expireProposals(app)).toEqual({ expired: 0, noticed: 0 });
  expect(await status(app, id)).toEqual({ status: "pending", resolved_by: null });
});

it("复盘技能在七天内撤回时恢复正文、卸载并拒绝原提议，七天后保留", async () => {
  const app = await setup();
  saveAgentSpec(app, { name: "checks", description: "核对", prompt: "核对材料" }, "user");
  const runId = (await createRun(app, { userId: "owner", kind: "profile-review", title: "复盘", spaceId: "personal", input: {} })).id;
  const apply = (name: string) => applyReviewSkill({ app, runId, actor: "agent" }, { target: "checks", title: name, reason: "反复使用", content: { name, description: "核对", body: "先查材料" } });
  const first = await apply("check-a");
  expect(UNDO_DAYS).toBe(7);
  await run(app.db, "update asks set created_at=? where id=?", ago(6), first.askId!);
  const card = await getAsk(app, first.askId!);
  await answerAsk(app, card.id, { by: "owner", choice: card.options.findIndex(option => option.label === "撤回") });
  expect(findSkill(app, "check-a")).toBeNull();
  expect(readAgentSpec(app, "checks").skills).not.toContain("check-a");
  expect(await status(app, first.id)).toEqual({ status: "rejected", resolved_by: "undo" });
  await expect(() => apply("check-a")).rejects.toThrow(/不再做|撤回/);
  const second = await apply("check-b");
  await run(app.db, "update asks set created_at=? where id=?", ago(8), second.askId!);
  expect(await settleOldChanges(app)).toBe(1);
  expect(await getAsk(app, second.askId!)).toMatchObject({ status: "cancelled", lapsedAs: "已保留" });
  await expect(answerAsk(app, second.askId!, { by: "owner", choice: 0 })).rejects.toMatchObject({ status: 409 });
  expect(findSkill(app, "check-b")).toMatchObject({ status: "active" });
  expect(readAgentSpec(app, "checks").skills).toContain("check-b");
  expect(await status(app, second.id)).toEqual({ status: "applied", resolved_by: "review" });
});

const caller = (userId: string) => ({ userId, runId: null });
it("关掉查看成员个人空间后，档案提议按原运行的全部范围复核，旧详情也不能代办", async () => {
  const app = await setup();
  const member = await createUser(app, { id: "editor", name: "成员" });
  const original = await createRun(app, { kind: "profile-review", userId: "owner", spaceId: "personal", title: "历史复盘",
    input: { spaces: ["personal", personalSpaceId(member.id)] } });
  const visible = await createProposal(app, { target: "assistant", kind: "prompt", title: "公开说明", reason: "核对", content: { prompt: "先查材料" }, runId: null });
  await run(app.db, "update profile_proposals set created_at=? where id=?", ago(1), visible);
  const hidden = await createProposal(app, { target: "assistant", kind: "skill", title: "私有复盘", reason: "个人练习",
    content: { name: "private-checks", description: "核对", body: "只供本轮复盘", attach: false }, runId: original.id });
  const me = caller("owner");
  const saved = await profileProposalKind.read(app, hidden, me);
  expect((await skillCandidates(app)).map(s => s.id)).toContain("proposal:" + hidden);
  expect((await pendingProfileProposals(app, "owner")).map(p => p.id)).toContain(hidden);
  app.config.members.ownerSeesPersonal = false;
  const page = await profileProposalKind.list(app, { limit: 1 }, me);
  expect(page.entries.map(entry => entry.ref.id)).toEqual([visible]);
  expect(page.next).toBeNull();
  await expect(profileProposalKind.read(app, hidden, me)).rejects.toMatchObject({ status: 404 });
  await expect(profileProposalKind.adopt!(app, saved.proposal, me)).rejects.toMatchObject({ status: 404 });
  await expect(() => applyProposal(app, hidden, me.userId)).rejects.toThrow(/不存在/);
  await expect(() => rejectProposal(app, hidden, me.userId)).rejects.toThrow(/不存在/);
  expect((await skillCandidates(app)).map(s => s.id)).not.toContain("proposal:" + hidden);
  expect((await pendingProfileProposals(app, "owner")).map(p => p.id)).not.toContain(hidden);
  await run(app.db, "update profile_proposals set created_at=? where id=?", ago(13), hidden);
  expect((await expireProposals(app)).noticed).toBe(0);
  expect(await status(app, hidden)).toEqual({ status: "pending", resolved_by: null });
  app.config.members.ownerSeesPersonal = true;
  expect((await expireProposals(app)).noticed).toBe(1);
  expect((await profileProposalKind.read(app, hidden, me)).proposal.ref.id).toBe(hidden);
});

it("provider 只导出，登记由组装负责；成员仅看自己提的团队技能改动", async () => {
  const app = await setup();
  await createUser(app, { id: "editor", name: "小王", role: "member" });
  await createUser(app, { id: "other", name: "小林", role: "member" });
  await createUser(app, { id: "manager", name: "管理员", role: "admin" });
  const make = (from: string) => createProposal(app, { target: "assistant", kind: "skill", title: from, reason: "调整团队步骤", content: { name: "checks", description: "核对", body: "先看材料", from, attach: false }, runId: null });
  const own = await make("editor"), other = await make("other");
  const privateId = await createProposal(app, { target: "assistant", kind: "prompt", title: "私有档案提议", reason: "私有复盘", content: { prompt: "私有正文" }, runId: null });
  await run(app.db, "insert into profile_proposals(id,target,kind,title,body,reason,status,created_at) values(?,'assistant','share',?,?,'','pending',?)", "share-a", "另一种提供方的技能分享", JSON.stringify({ from: "editor" }), new Date().toISOString());
  expect(findProposalKind("profile.change")).toBe(profileProposalKind);
  const page = await profileProposalKind.list(app, { limit: 20 }, caller("editor"));
  expect(page.entries.map(entry => entry.ref.id)).toEqual([own]);
  expect(page.entries[0]).toMatchObject({ ref: { kind: "profile.change", id: own }, origin: { userId: "editor", type: "human", runId: null } });
  expect((await profileProposalKind.read(app, own, caller("editor"))).actions).toEqual([]);
  expect((await profileProposalKind.read(app, own, caller("editor"))).diff).toEqual([]);
  await expect(profileProposalKind.read(app, other, caller("editor"))).rejects.toMatchObject({ status: 404 });
  await expect(profileProposalKind.read(app, privateId, caller("editor"))).rejects.toMatchObject({ status: 404 });
  // Agent management alone does not grant decisions over global prompt and settings changes.
  expect((await profileProposalKind.list(app, { limit: 20 }, caller("manager"))).entries.map(entry => entry.ref.id)).toEqual([]);
  expect((await profileProposalKind.list(app, { limit: 20 }, caller("owner"))).entries.map(entry => entry.ref.id).sort()).toEqual([own, other, privateId].sort());
  await expect(profileProposalKind.read(app, "share-a", caller("owner"))).rejects.toMatchObject({ status: 404 });
});

it("provider 沿用原状态、保留新版替代说明，分页不越过可见边界", async () => {
  const app = await setup();
  const ids = await seqMap(["pending", "applied", "rejected", "expired"], async state => {
    const id = await createProposal(app, { target: "assistant", kind: "settings", title: state, reason: "复盘", content: { add_tools: ["scan"] }, runId: null });
    await run(app.db, "update profile_proposals set status=?,created_at=?,resolved_by=? where id=?", state, "2026-12-01T00:00:00.000Z", state === "expired" ? "superseded" : null, id);
    return id;
  });
  const all = await profileProposalKind.list(app, { limit: 20 }, caller("owner"));
  expect(all.entries.map(entry => [entry.state, entry.nativeState]).sort()).toEqual(["pending", "applied", "rejected", "expired"].map(state => [state, state]).sort());
  expect((await profileProposalKind.read(app, ids[3], caller("owner"))).originView).toMatchObject({ resolution: "superseded" });
  const first = await profileProposalKind.list(app, { limit: 1 }, caller("owner"));
  const second = await profileProposalKind.list(app, { limit: 20, cursor: first.next! }, caller("owner"));
  expect([...first.entries, ...second.entries].map(entry => entry.ref.id)).toEqual(all.entries.map(entry => entry.ref.id));
  expect((await profileProposalKind.list(app, { limit: 20, state: "applied" }, caller("owner"))).entries.map(entry => entry.ref.id)).toEqual([ids[1]]);
  expect((await profileProposalKind.list(app, { limit: 20, kind: "skill.share" }, caller("owner"))).entries).toEqual([]);
  expect((await profileProposalKind.list(app, { limit: 20, space: "personal" }, caller("owner"))).entries).toEqual([]);
});

it("provider 的采纳与拒绝走原函数，修订后旧快照失效", async () => {
  const app = await setup();
  saveAgentSpec(app, { name: "checks", description: "核对", prompt: "旧正文" }, "user");
  const input = { target: "checks", kind: "prompt" as const, title: "核对顺序", reason: "复盘", content: { prompt: "先查材料" }, runId: null };
  const id = await createProposal(app, input);
  const original = await profileProposalKind.read(app, id, caller("owner"));
  expect(original.diff).toEqual([{ label: "提示词", before: "旧正文", after: "先查材料" }]);
  expect(original.actions).toEqual(["adopt", "reject"]);
  await createProposal(app, { ...input, content: { prompt: "先查材料，再给结论" } });
  await expect(profileProposalKind.adopt!(app, original.proposal, caller("owner"))).rejects.toMatchObject({ statusCode: 409 });
  const updated = await profileProposalKind.read(app, id, caller("owner"));
  const applied = await profileProposalKind.adopt!(app, updated.proposal, caller("owner"));
  expect(applied).toMatchObject({ state: "applied", nativeState: "applied", decided: { by: "owner" }, resultRefs: ["agent:checks"] });
  expect(readAgentSpec(app, "checks").prompt).toBe("先查材料，再给结论");
  await expect(profileProposalKind.adopt!(app, applied, caller("owner"))).rejects.toMatchObject({ status: 409 });
  const rejectedId = await createProposal(app, { ...input, title: "另一种顺序" });
  const rejected = await profileProposalKind.read(app, rejectedId, caller("owner"));
  expect(await profileProposalKind.reject!(app, rejected.proposal, caller("owner"), "保留现状")).toMatchObject({ state: "rejected", nativeState: "rejected" });
  expect(readAgentSpec(app, "checks").prompt).toBe("先查材料，再给结论");
});
