import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId, removeMember } from "../../../src/core/users.ts";
import { getAsk } from "../../../src/kernel/asks/asks.ts";
import { setVisibility, sourceVisible } from "../../../src/kernel/identity/visibility.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { openProposalAsk } from "../../../src/kernel/proposals/asks.ts";
import { readProposal } from "../../../src/kernel/proposals/repository.ts";
import { findProposalKind } from "../../../src/kernel/proposals/registry.ts";
import { decideProposal, listVisibleProposals, readProposalDetail, recordDiscovery, submitDraft, submitProposal } from "../../../src/kernel/proposals/service.ts";
import type { Proposal } from "../../../src/kernel/proposals/types.ts";
import { memoryPromotionProposalKind as kind } from "../../../src/context/memory/proposals/provider.ts";
import { checkMemory } from "../../../src/context/memory/quality.ts";
import { moveMemories } from "../../../src/context/memory/folders.ts";
import { addMemoryAsks, getMemory, remember, retract, supersede, updateMemoryText } from "../../../src/context/memory/store.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
beforeEach(async () => { await setImmediate(); });
afterEach(() => { vi.restoreAllMocks(); for (const app of apps.splice(0)) app.db.close(); });
const caller = (userId: string) => ({ userId, runId: null });
const shared = { kind: "agreement" as const, subject: "评审答复", content: "团队评审答复先写结论，再列依据。", sourceRefs: [] as string[] };
async function setup() {
  const app = await testApp(); apps.push(app);
  for (const [id, name] of [["writer", "小王"], ["lead", "小林"], ["reader", "小陈"], ["other", "小周"]]) await createUser(app, { id, name });
  await createSpace(app, { id: "project-a", name: "项目 A" });
  await createSpace(app, { id: "project-b", name: "项目 B" });
  await addMember(app, "project-a", "writer", "editor");
  await addMember(app, "project-a", "lead", "manager");
  await addMember(app, "project-a", "reader", "reader");
  await addMember(app, "project-b", "other", "manager");
  const source = await remember(app, { spaceId: personalSpaceId("writer"), kind: "preference", subject: "个人答复习惯",
    content: "私稿：我周末只看自己的安排。答复先写结论，再列依据。私稿：个人行程不公开。", userId: "writer", agent: "assistant", createdBy: "user" });
  const excerptText = "答复先写结论，再列依据。", start = source.content.indexOf(excerptText);
  const input = { source: `mem:${source.id}`, to: { level: "space" as const, spaceId: "project-a" },
    content: { ...shared, excerpt: { start, end: start + excerptText.length } } };
  const offer = () => submitProposal(app, caller("writer"), { kind: kind.id, input });
  return { app, source, input, offer, excerptText };
}
const adopt = (app: Awaited<ReturnType<typeof testApp>>, p: Proposal, userId = "lead") =>
  decideProposal(app, caller(userId), p.ref, { action: "adopt", version: p.version });
const undo = (app: Awaited<ReturnType<typeof testApp>>, p: Proposal) =>
  decideProposal(app, caller("lead"), p.ref, { action: "undo", version: p.version });
const memories = (app: Awaited<ReturnType<typeof testApp>>) => all(app.db, "select * from memories order by id");
function context(app: Awaited<ReturnType<typeof testApp>>, userId: string): ToolContext {
  return { app, userId, runId: null, spaceId: "project-a", spaces: null, actor: "agent",
    tools: new Set(["propose_promotion", "list_proposals", "read_proposal", "recall", "read_source"]) };
}

it("只登记个人到空间的记忆晋升，provider 使用内核存储与空间管理决定", async () => {
  const { app, offer } = await setup();
  expect(findProposalKind(kind.id)).toBe(kind);
  expect(kind.promotions).toEqual([{ from: "personal", to: "space" }, { from: "space", to: "library" }]);
  expect(kind.store).toBe("proposals");
  const p = await offer();
  expect(p.decision).toEqual({ action: "space.manage", spaceId: "project-a" });
  expect(await kind.decision(app, p)).toEqual(p.decision);
  expect((await kind.list(app, { limit: 10 }, caller("lead"))).entries.map(p => p.ref.id)).toEqual([p.ref.id]);
});

it("源保留、目标新 id、mem 来源链，个人偏好改写为无个人归属的团队约定", async () => {
  const { app, source, offer } = await setup(), before = await getMemory(app, source.id);
  const p = await offer();
  expect(await memories(app)).toHaveLength(1);
  const result = await adopt(app, p), id = result.resultRefs[0].slice(4), m = await getMemory(app, id);
  expect(id).not.toBe(source.id);
  expect(m).toMatchObject({ spaceId: "project-a", kind: "agreement", subject: shared.subject, content: shared.content,
    agent: null, status: "active", sourceRefs: [`mem:${source.id}`], supersedes: null });
  expect(await one(app.db, "select user_id,agent from memories where id=?", id)).toEqual({ user_id: null, agent: null });
  expect(await getMemory(app, source.id)).toEqual(before);
  expect(result).toMatchObject({ state: "applied", decided: { by: "lead" } });
});

it.each(["fact", "person"] as const)("提议时拒绝把个人偏好改成 %s，须改写成团队约定或经验", async targetKind => {
  const { app, input, source } = await setup();
  await expect(submitProposal(app, caller("writer"), { kind: kind.id,
    input: { ...input, content: { ...input.content, kind: targetKind } } })).rejects.toMatchObject({
    status: 422, message: expect.stringContaining("团队约定或经验"),
  });
  expect(await all(app.db, "select id from proposals")).toEqual([]);
  expect(await getMemory(app, source.id)).toEqual(source);
});

it("提议时拒绝把事实改成决定，非偏好记忆保持源种类", async () => {
  const { app, input, source } = await setup();
  const before = await updateMemoryText(app, source.id, { kind: "fact" });
  await expect(submitProposal(app, caller("writer"), { kind: kind.id,
    input: { ...input, content: { ...input.content, kind: "decision" } } })).rejects.toMatchObject({
    status: 422, message: expect.stringContaining("保持源记忆种类"),
  });
  expect(await all(app.db, "select id from proposals")).toEqual([]);
  expect(await getMemory(app, source.id)).toEqual(before);
});

it.each(["experience", "fact"] as const)("符合来源种类约束的 %s 团队版可以提议并采纳", async targetKind => {
  const { app, input, source } = await setup();
  if (targetKind === "fact") await updateMemoryText(app, source.id, { kind: "fact" });
  const before = await getMemory(app, source.id);
  const p = await submitProposal(app, caller("writer"), { kind: kind.id,
    input: { ...input, content: { ...input.content, kind: targetKind } } });
  const result = await adopt(app, p);
  expect((await getMemory(app, result.resultRefs[0].slice(4))).kind).toBe(targetKind);
  expect(await getMemory(app, source.id)).toEqual(before);
});

it("团队在 pending 只看确认版与逐字摘录，draft 只由主人查看且源直接读取权限不变", async () => {
  const { app, input, offer, excerptText, source } = await setup();
  const draft = await recordDiscovery(app, { kind: kind.id, input, ownerId: "writer" });
  expect((await listVisibleProposals(app, caller("lead"), { limit: 10, kind: kind.id })).entries).toEqual([]);
  await expect(readProposalDetail(app, caller("lead"), draft.ref)).rejects.toMatchObject({ status: 404 });
  expect(JSON.stringify(await readProposalDetail(app, caller("writer"), draft.ref))).not.toContain("私稿");
  const submitted = await submitDraft(app, caller("writer"), draft.ref, { version: draft.version });
  expect(submitted.ref).toEqual(draft.ref);
  const p = await offer(), detail = await kind.read(app, p.ref.id, caller("lead"));
  expect(JSON.stringify(detail)).not.toMatch(/私稿|个人行程|自己的安排/);
  expect(detail.proposal.evidence.published).toEqual([expect.objectContaining({ ref: `mem:${source.id}`, text: excerptText })]);
  expect(detail.diff).toEqual([{ label: "团队记忆", before: null, after: shared.content }]);
  expect((await callTool(context(app, "lead"), "read_source", { source: `mem:${source.id}` })).isError).toBe(true);
});

it("公开摘录只收字符范围，拒绝伪造出处文字、版本与越界摘录", async () => {
  const { app, input } = await setup();
  for (const excerpt of [{ start: 0, end: 9999 }, { start: 5, end: 2 }, { start: 0, end: 2, text: "伪造公开原话" }])
    await expect(submitProposal(app, caller("writer"), { kind: kind.id, input: { ...input, content: { ...input.content, excerpt } } })).rejects.toThrow();
  for (const extra of [{ sourceVersion: "伪造" }, { published: [{ text: "伪造" }] }, { kind: "preference" }])
    await expect(submitProposal(app, caller("writer"), { kind: kind.id, input: { ...input, content: { ...input.content, ...extra } } })).rejects.toThrow();
  expect(await all(app.db, "select * from proposals")).toEqual([]);
});

it("团队正文复用原质量入口，源合格也不能放过不合格的团队版", async () => {
  const { app, input } = await setup();
  for (const content of ["本次排查发现测试失败。", "长".repeat(401)]) {
    expect(await checkMemory(app, { ...shared, spaceId: "project-a", content })).not.toEqual([]);
    await expect(submitProposal(app, caller("writer"), { kind: kind.id, input: { ...input, content: { ...input.content, content } } })).rejects.toMatchObject({ status: 422 });
  }
  expect(await memories(app)).toHaveLength(1);
});

it.each(["更正", "撤回", "原地编辑"])("源记忆%s后采纳返回 409，记忆和提问不发生新写入", async action => {
  const { app, source, offer } = await setup(), p = await offer();
  if (action === "更正") await supersede(app, source.id, { content: "新的个人习惯。" });
  else if (action === "撤回") await retract(app, source.id);
  else await updateMemoryText(app, source.id, { content: "新版本的个人习惯。" });
  const before = await memories(app), ask = (await openProposalAsk(app, p.ref))!;
  await expect(adopt(app, p)).rejects.toMatchObject({ status: 409 });
  expect(await memories(app)).toEqual(before);
  expect((await readProposal(app.db, p.ref))?.state).toBe("pending");
  expect((await getAsk(app, ask.id)).status).toBe("pending");
});

it.each(["更正", "撤回", "原地编辑", "新建同主题"])("目标记忆%s后采纳返回 409，原提议和目标保留", async action => {
  const { app, offer } = await setup();
  const old = action === "新建同主题" ? null : await remember(app, { ...shared, spaceId: "project-a", content: "团队评审答复直接列完整依据。", createdBy: "user" });
  const p = await offer();
  if (action === "更正") await supersede(app, old!.id, { content: "团队评审答复按新规范写。" });
  else if (action === "撤回") await retract(app, old!.id);
  else if (action === "原地编辑") await updateMemoryText(app, old!.id, { content: "团队评审答复按新规范写。" });
  else await remember(app, { ...shared, spaceId: "project-a", createdBy: "user" });
  const before = await memories(app);
  await expect(adopt(app, p)).rejects.toMatchObject({ status: 409 });
  expect(await memories(app)).toEqual(before);
  expect((await readProposal(app.db, p.ref))?.state).toBe("pending");
});

it.each(["补提问", "改标签", "挪目录"])("pending 期间源和目标只%s，管理者仍可采纳", async action => {
  const { app, source, offer } = await setup();
  const old = await remember(app, { ...shared, spaceId: "project-a", content: "团队评审答复直接列完整依据。", createdBy: "user" });
  const p = await offer();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 60_000);
  try {
    for (const m of [source, old]) {
      if (action === "补提问") expect((await addMemoryAsks(app, m.id, ["评审答复应该先写什么？"])).asks).toContain("评审答复应该先写什么？");
      else if (action === "改标签") expect((await updateMemoryText(app, m.id, { tags: ["答复规范"] })).tags).toEqual(["答复规范"]);
      else {
        expect(await moveMemories(app, m.spaceId, [m.id], "答复规范", { userId: "writer", actor: "user" })).toBe(1);
        expect((await getMemory(app, m.id)).folder).toBe("答复规范");
      }
      expect((await getMemory(app, m.id)).updatedAt).not.toBe(m.updatedAt);
      expect((await getMemory(app, m.id)).content).toBe(m.content);
    }
  } finally { vi.useRealTimers(); }
  const before = await getMemory(app, source.id);
  const result = await adopt(app, p), id = result.resultRefs[0].slice(4);
  expect(result.state).toBe("applied");
  expect(await getMemory(app, source.id)).toEqual(before);
  expect(await getMemory(app, old.id)).toMatchObject({ status: "superseded", supersededBy: id });
  expect(await getMemory(app, id)).toMatchObject({ content: shared.content, supersedes: old.id, sourceRefs: [`mem:${source.id}`] });
});

it("目标同主题采纳在目标内 supersede，撤销只撤新成果并保留全部旧版本", async () => {
  const { app, source, offer } = await setup(), old = await remember(app, { ...shared, spaceId: "project-a", content: "团队评审答复先列依据。", createdBy: "user" });
  const p = await offer(), result = await adopt(app, p), id = result.resultRefs[0].slice(4);
  expect(await getMemory(app, old.id)).toMatchObject({ status: "superseded", supersededBy: id });
  expect(await getMemory(app, id)).toMatchObject({ supersedes: old.id, spaceId: "project-a", sourceRefs: [`mem:${source.id}`] });
  await undo(app, result);
  expect((await getMemory(app, id)).status).toBe("retracted");
  expect((await getMemory(app, old.id)).status).toBe("superseded");
  expect(await getMemory(app, source.id)).toEqual(source);
});

it("新成果被别人更正过时拒绝撤销并说明原因", async () => {
  const { app, offer } = await setup(), result = await adopt(app, await offer()), id = result.resultRefs[0].slice(4);
  const next = await supersede(app, id, { content: "团队评审答复先给出可执行建议。", createdBy: "user" });
  const before = await memories(app);
  await expect(undo(app, result)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("已被更正") });
  expect(await memories(app)).toEqual(before);
  expect((await getMemory(app, next.id)).status).toBe("active");
  expect((await readProposal(app.db, result.ref))?.state).toBe("applied");
});

it("拒绝、撤回只结算提议，不影响源和目标；只有目标管理者能决定和撤销", async () => {
  const { app, offer } = await setup(), p = await offer(), before = await memories(app);
  await expect(adopt(app, p, "writer")).rejects.toMatchObject({ status: 403 });
  await expect(adopt(app, p, "other")).rejects.toMatchObject({ status: 404 });
  const rejected = await decideProposal(app, caller("lead"), p.ref, { action: "reject", version: p.version, note: "暂不采纳" });
  expect(rejected.state).toBe("rejected");
  const next = await offer();
  expect((await decideProposal(app, caller("writer"), next.ref, { action: "withdraw", version: next.version })).state).toBe("withdrawn");
  expect(await memories(app)).toEqual(before);
  const third = await offer();
  await removeMember(app, "project-a", "lead");
  await expect(adopt(app, third)).rejects.toMatchObject({ status: 404 });
});

it("引用只放目标公开证据，私有材料、私有记忆和正文中的私有引用被拒绝", async () => {
  const { app, input, source } = await setup();
  const publicSource = await upsertSource(app, { spaceId: "project-a", kind: "note", uri: "note:team", title: "团队答复约定", text: "团队答复先结论后依据。" });
  const privateSource = await upsertSource(app, { spaceId: personalSpaceId("writer"), kind: "note", uri: "note:private", title: "私稿", text: "私人内容。" });
  const hidden = await upsertSource(app, { spaceId: "project-a", kind: "note", uri: "note:hidden", title: "受限", text: "受限内容。" });
  await run(app.db, "update sources set visibility='restricted' where id=?", hidden.id);
  for (const ref of [`src:${privateSource.id}`, `src:${hidden.id}`, `mem:${source.id}`, "msg:private"]) {
    await expect(submitProposal(app, caller("writer"), { kind: kind.id, input: { ...input, content: { ...input.content, sourceRefs: [ref] } } })).rejects.toMatchObject({ status: 422 });
  }
  await expect(submitProposal(app, caller("writer"), { kind: kind.id, input: { ...input, content: { ...input.content, content: `团队答复依据 src:${privateSource.id}` } } })).rejects.toMatchObject({ status: 422 });
  const p = await submitProposal(app, caller("writer"), { kind: kind.id, input: { ...input, content: { ...input.content, sourceRefs: [`src:${publicSource.id}#L1-L1`] } } });
  const result = await adopt(app, p);
  expect((await getMemory(app, result.resultRefs[0].slice(4))).sourceRefs).toContain(`src:${publicSource.id}#L1-L1`);
});

it.each(["Word", "PDF"])("按来源权限过滤的空间允许本地导入的 %s 作为团队公开依据", async format => {
  const { app, input } = await setup();
  await updateSpace(app, "project-a", { settings: { larkAccess: true } });
  const source = await upsertSource(app, { spaceId: "project-a", kind: "doc", uri: `import:team.${format.toLowerCase()}`,
    title: "团队答复约定", text: "团队答复先结论后依据。", meta: { original: `team.${format.toLowerCase()}` } });
  expect(await sourceVisible(app, "reader", source.id)).toBe(true);
  const p = await submitProposal(app, caller("writer"), { kind: kind.id,
    input: { ...input, content: { ...input.content, sourceRefs: [`src:${source.id}`] } } });
  const result = await adopt(app, p);
  expect((await getMemory(app, result.resultRefs[0].slice(4))).sourceRefs).toContain(`src:${source.id}`);
});

it.each(["restricted", "lark-access", "按来源权限过滤"])("%s 材料即使提出者或管理者可读，也不能成为团队公开依据", async access => {
  const { app, input } = await setup();
  if (access === "按来源权限过滤") await updateSpace(app, "project-a", { settings: { larkAccess: true } });
  const source = await upsertSource(app, { spaceId: "project-a", kind: "doc", uri: "https://tenant.larkoffice.com/docx/team-evidence",
    title: "受限答复约定", text: "团队答复先结论后依据。", meta: { documentId: "team-evidence" } });
  if (access === "restricted") await setVisibility(app, source.id, "restricted", ["writer"]);
  else {
    if (access === "lark-access") await setVisibility(app, source.id, "lark-access");
    for (const userId of ["writer", "lead"])
      await run(app.db, "insert into source_access(source_id,user_id,allowed,checked_at) values(?,?,1,?)", source.id, userId, new Date().toISOString());
  }
  expect(await sourceVisible(app, "writer", source.id)).toBe(true);
  expect(await sourceVisible(app, "lead", source.id)).toBe(true);
  expect(await sourceVisible(app, "reader", source.id)).not.toBe(true);
  await expect(submitProposal(app, caller("writer"), { kind: kind.id,
    input: { ...input, content: { ...input.content, sourceRefs: [`src:${source.id}`] } } })).rejects.toMatchObject({ status: 422 });
  expect(await all(app.db, "select id from proposals")).toEqual([]);
});

it("事务内重验阻止校验后目标变化，两个管理者并发采纳只写一份成果", async () => {
  const { app, offer } = await setup(), p = await offer(), validate = kind.validate;
  vi.spyOn(kind, "validate").mockImplementationOnce(async (...args) => {
    await validate(...args);
    await remember(app, { ...shared, spaceId: "project-a", createdBy: "user" });
  });
  await expect(adopt(app, p)).rejects.toMatchObject({ status: 409 });
  expect(await memories(app)).toHaveLength(2);
  expect((await readProposal(app.db, p.ref))?.state).toBe("pending");
  await addMember(app, "project-a", "reader", "manager");
  const next = await offer();
  const results = await Promise.allSettled([adopt(app, next), adopt(app, next, "reader")]);
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(results.filter(r => r.status === "rejected")).toHaveLength(1);
  expect(await memories(app)).toHaveLength(3);
});

it("成员端到端：个人空间工具提议、统一列表、管理者采纳、目标召回和另一成员的源隔离", async () => {
  const { app, input, source } = await setup(), writer = context(app, "writer"), lead = context(app, "lead"), reader = context(app, "reader");
  writer.spaceId = source.spaceId;
  expect((await callTool(writer, "recall", { space: "project-a", query: "评审答复" })).text).toBe("没有相关记忆。");
  const offered = await callTool(writer, "propose_promotion", { kind: kind.id, ...input });
  expect(offered.isError).toBe(false);
  const p = JSON.parse(offered.text) as Proposal;
  const listed = await callTool(lead, "list_proposals", { kind: kind.id, state: "pending", space: "project-a" });
  expect(listed.isError).toBe(false);
  expect(JSON.parse(listed.text).entries.map((p: Proposal) => p.ref.id)).toEqual([p.ref.id]);
  const detail = await callTool(lead, "read_proposal", p.ref);
  expect(detail.isError).toBe(false);
  expect(JSON.parse(detail.text).actions).toContain("adopt");
  expect(detail.text).not.toContain("私稿");
  const result = await decideProposal(app, caller("lead"), p.ref, { action: "adopt", version: p.version, askId: JSON.parse(detail.text).review.askId });
  const recalled = await callTool(writer, "recall", { space: "project-a", query: "评审答复" });
  expect(recalled.isError).toBe(false);
  expect(recalled.text).toContain(result.resultRefs[0].slice(4));
  expect(recalled.text).toContain(shared.content);
  expect(recalled.text).not.toContain("私稿");
  const denied = await callTool(reader, "read_source", { source: `mem:${source.id}` });
  expect(denied.isError).toBe(true);
  expect(denied.text).not.toContain("私稿");
  const publicDetail = await callTool(reader, "read_proposal", p.ref);
  expect(publicDetail.isError).toBe(false);
  expect(JSON.parse(publicDetail.text).proposal.resultRefs).toEqual(result.resultRefs);
  expect(publicDetail.text).not.toContain("私稿");
  const own = await callTool(writer, "read_source", { source: `mem:${source.id}` });
  expect(own.isError).toBe(false);
  expect(own.text).toContain("私稿");
});

it("提议不能借用他人或团队源，目标必须可读且不是个人空间或全库", async () => {
  const { app, input, source } = await setup();
  await expect(submitProposal(app, caller("other"), { kind: kind.id, input })).rejects.toMatchObject({ status: 403 });
  const teamSource = await remember(app, { ...shared, spaceId: "project-a", createdBy: "user" });
  await expect(submitProposal(app, caller("writer"), { kind: kind.id, input: { ...input, source: `mem:${teamSource.id}` } })).rejects.toMatchObject({ status: 403 });
  await expect(submitProposal(app, caller("writer"), { kind: kind.id, input: { ...input, to: { level: "space", spaceId: "project-b" } } })).rejects.toMatchObject({ status: 403 });
  await expect(submitProposal(app, caller("writer"), { kind: kind.id, input: { ...input, to: { level: "space", spaceId: source.spaceId } } })).rejects.toMatchObject({ status: 400 });
  await expect(submitProposal(app, caller("writer"), { kind: kind.id, input: { ...input, to: { level: "library" } } })).rejects.toThrow();
  expect(await all(app.db, "select * from proposals")).toEqual([]);
});

it("同主题多条共享目标先整理，个人和档案专属目标不被晋升更正", async () => {
  const { app, offer } = await setup();
  const personal = await remember(app, { ...shared, content: "我习惯晚上读消息。", spaceId: "project-a", userId: "writer", createdBy: "user" });
  const procedural = await remember(app, { ...shared, content: "助手输出使用短句。", spaceId: "project-a", agent: "assistant", createdBy: "user" });
  const result = await adopt(app, await offer());
  expect(await getMemory(app, personal.id)).toEqual(personal);
  expect(await getMemory(app, procedural.id)).toEqual(procedural);
  expect(await getMemory(app, result.resultRefs[0].slice(4))).toMatchObject({ agent: null, supersedes: null });
  await remember(app, { ...shared, spaceId: "project-a", content: "另一份同主题共享记忆。", createdBy: "user" });
  await expect(offer()).rejects.toMatchObject({ status: 409, message: expect.stringContaining("多条同主题") });
});

it("新成果原地更正拒绝撤销，源在采纳后更正仍只撤这次的新条", async () => {
  const { app, source, offer } = await setup(), first = await adopt(app, await offer());
  await updateMemoryText(app, first.resultRefs[0].slice(4), { content: "团队的新答复约定。" });
  await expect(undo(app, first)).rejects.toMatchObject({ status: 409 });
  const next = await adopt(app, await offer());
  await supersede(app, source.id, { content: "个人的新习惯。", createdBy: "user" });
  const before = await getMemory(app, source.id);
  expect((await undo(app, next)).state).toBe("withdrawn");
  expect(await getMemory(app, source.id)).toEqual(before);
  expect((await getMemory(app, next.resultRefs[0].slice(4))).status).toBe("retracted");
});

it("提议旧版本或存储摘录被改时返回 409，保留源、目标和 pending", async () => {
  const { app, offer } = await setup(), p = await offer(), before = await memories(app);
  await expect(adopt(app, { ...p, version: "old-version" })).rejects.toMatchObject({ statusCode: 409 });
  await run(app.db, "update proposals set evidence=? where id=?", JSON.stringify({ ...p.evidence, published: [{ ...p.evidence.published![0], text: "伪造摘录" }] }), p.ref.id);
  await expect(adopt(app, p)).rejects.toMatchObject({ status: 409 });
  expect(await memories(app)).toEqual(before);
  expect((await readProposal(app.db, p.ref))?.state).toBe("pending");
});

it("正文中的消息与 Wiki 私人链接也被拒绝，公开历史记忆可作为目标依据", async () => {
  const { app, input } = await setup();
  for (const link of ["msg:private", "[[private:notes]]"]) {
    await expect(submitProposal(app, caller("writer"), { kind: kind.id, input: { ...input, content: { ...input.content, content: `团队答复参考 ${link}` } } })).rejects.toMatchObject({ status: 422 });
  }
  const old = await remember(app, { spaceId: "project-a", kind: "fact", subject: "历史依据", content: "团队原先按日期排序。", createdBy: "user" });
  await supersede(app, old.id, { content: "团队现在按优先级排序。", createdBy: "user" });
  const p = await submitProposal(app, caller("writer"), { kind: kind.id, input: { ...input, content: { ...input.content, sourceRefs: [`mem:${old.id}`] } } });
  const result = await adopt(app, p);
  expect((await getMemory(app, result.resultRefs[0].slice(4))).sourceRefs).toContain(`mem:${old.id}`);
});
