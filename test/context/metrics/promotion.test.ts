import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { enableDefinitions, testApp } from "../../helpers.ts";
import Fastify from "fastify";
import { all, run } from "../../../src/core/db.ts";
import { addMember, createUser, personalSpaceId, removeMember } from "../../../src/core/users.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { setVisibility, sourceVisible } from "../../../src/kernel/identity/visibility.ts";
import { getAsk } from "../../../src/kernel/asks/asks.ts";
import { openProposalAsk } from "../../../src/kernel/proposals/asks.ts";
import { readProposal } from "../../../src/kernel/proposals/repository.ts";
import { findProposalKind } from "../../../src/kernel/proposals/registry.ts";
import { decideProposal, readProposalDetail, submitDraft, submitProposal } from "../../../src/kernel/proposals/service.ts";
import type { Proposal } from "../../../src/kernel/proposals/types.ts";
import { metricPromotionProposalKind as kind } from "../../../src/context/metrics/proposals/provider.ts";
import { registerMetricRoutes } from "../../../src/context/metrics/module/routes.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { listDefinitions, matchingDefinitions, parseDefinition } from "../../../src/context/metrics/definitions.ts";
import { deleteSource, getSource, sourceText, upsertSource } from "../../../src/context/sources/store.ts";
import { replaceWorkFile, undoWorkFile, workBase, workGuard, writeWorkFile } from "../../../src/context/sources/work.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
beforeEach(async () => { await setImmediate(); });
afterEach(() => { vi.restoreAllMocks(); for (const app of apps.splice(0)) app.db.close(); });
const path = "数据/口径/示例系统/订单.md";
const body = "# 订单\n\n- 系统：示例系统\n- 种类：数据集\n- 别名：db.orders、下单\n- 最近确认：2026-12-13\n\n## 字段和取值\norder_id：订单号。\n\n## 怎么查\nis_test = 0。";
async function workSetup() {
  const app = await testApp(); apps.push(app);
  await createSpace(app, { id: "project-a", name: "项目 A" });
  await enableDefinitions(app, "project-a");
  return app;
}

it("查重边界按对象和别名归一化，一次返回全部撞名目标", async () => {
  const app = await workSetup();
  const a = await writeWorkFile(app, { spaceId: "project-a", path, text: body });
  const b = await writeWorkFile(app, { spaceId: "project-a", path: "数据/口径/示例系统/客户.md", text: "# 客户\n- 别名：users" });
  expect((await matchingDefinitions(app, "project-a", ["ORDERS", "schema.users"], "owner")).map(d => d.id)).toEqual(expect.arrayContaining([a.id, b.id]));
  expect((await matchingDefinitions(app, "project-a", ["下单"], "owner"))[0].id).toBe(a.id);
  expect((await matchingDefinitions(app, "project-a", ["db.ORDERS.md"], "owner")).map(d => d.id)).toEqual([a.id]);
  expect((await matchingDefinitions(app, "project-a", ["users.MD"], "owner")).map(d => d.id)).toEqual([b.id]);
});

it("口径的空字段不会挪用下一行，空别名不会让同一天确认的不同对象撞名", async () => {
  const app = await workSetup();
  const text = "# 订单\n- 系统：\n- 种类：数据集\n- 别名：\n- 最近确认：2026-12-13";
  expect(parseDefinition(path, text)).toMatchObject({ system: "示例系统", kind: "数据集", aliases: [], lastConfirmed: "2026-12-13" });
  await writeWorkFile(app, { spaceId: "project-a", path, text });
  await writeWorkFile(app, { spaceId: "project-a", path: "数据/口径/示例系统/客户.md", text: text.replace("订单", "客户") });
  expect(await listDefinitions(app, ["project-a"], "owner")).toHaveLength(2);
});

it("带守卫替换只写确认版本，目标改动或新占路径返回 409", async () => {
  const app = await workSetup();
  const result = await replaceWorkFile(app, { spaceId: "project-a", path, text: body, expected: null });
  const expected = await workGuard(app, result.id);
  await expect(() => replaceWorkFile(app, { spaceId: "project-a", path, text: body, expected: null })).rejects.toThrow(/已变化/);
  await writeWorkFile(app, { base: await workBase(app, "project-a", path), spaceId: "project-a", path, text: `${body}\n新字段。` });
  await expect(() => replaceWorkFile(app, { spaceId: "project-a", path, text: body, expected })).rejects.toThrow(/正文已变化/);
  expect(await sourceText(app, result.id)).toContain("新字段");
});

it("受限撤销恢复合入前全文或删除新文件，重写回相同正文也拒绝撤销", async () => {
  const app = await workSetup();
  const result = await writeWorkFile(app, { spaceId: "project-a", path, text: body });
  const before = { title: (await getSource(app, result.id)).title, text: body };
  await replaceWorkFile(app, { spaceId: "project-a", path, text: `${body}\n新字段。`, expected: await workGuard(app, result.id) });
  await undoWorkFile(app, { spaceId: "project-a", path, before, expected: await workGuard(app, result.id) });
  expect(await sourceText(app, result.id)).toBe(body);
  const expected = await workGuard(app, result.id);
  await writeWorkFile(app, { base: await workBase(app, "project-a", path), spaceId: "project-a", path, text: `${body}\n别人改动。` });
  await writeWorkFile(app, { base: await workBase(app, "project-a", path), spaceId: "project-a", path, text: body });
  await expect(() => undoWorkFile(app, { spaceId: "project-a", path, before: null, expected })).rejects.toThrow(/已被修改/);
  await undoWorkFile(app, { spaceId: "project-a", path, before: null, expected: await workGuard(app, result.id) });
  expect((await getSource(app, result.id)).deletedAt).not.toBeNull();
});

const caller = (userId: string) => ({ userId, runId: null });
async function setup(content = body) {
  const app = await workSetup();
  for (const [id, name] of [["writer", "小王"], ["lead", "小林"], ["reader", "小陈"], ["other", "小周"]]) await createUser(app, { id, name });
  await addMember(app, "project-a", "writer", "reader");
  await addMember(app, "project-a", "lead", "manager");
  await addMember(app, "project-a", "reader", "reader");
  await enableDefinitions(app, personalSpaceId("writer"));
  const source = await writeWorkFile(app, { spaceId: personalSpaceId("writer"), path, text: `${content}\n\n## 私人查询过程\n私稿：个人安排和私有事项。`,
    expires: "30d", links: { item: "private-item", rule: "private-rule" }, runId: "private-run" });
  const input = { source: `src:${source.id}`, to: { level: "space" as const, spaceId: "project-a" },
    content: { path, text: content, sourceRefs: [] as string[], excerpt: { start: 0, end: content.length } } };
  const offer = () => submitProposal(app, caller("writer"), { kind: kind.id, input });
  return { app, source, input, offer };
}
const adopt = (app: Awaited<ReturnType<typeof testApp>>, p: Proposal, userId = "lead") =>
  decideProposal(app, caller(userId), p.ref, { action: "adopt", version: p.version });
const undo = (app: Awaited<ReturnType<typeof testApp>>, p: Proposal) =>
  decideProposal(app, caller("lead"), p.ref, { action: "undo", version: p.version });
function context(app: Awaited<ReturnType<typeof testApp>>, userId: string): ToolContext {
  return { app, userId, runId: null, spaceId: "project-a", spaces: null, actor: "agent",
    tools: new Set(["propose_promotion", "read_proposal", "read_source"]) };
}
const sources = (app: Awaited<ReturnType<typeof testApp>>) => all(app.db, "select * from sources order by id");

it("成员从工具提出、管理者采纳、数据页列出新口径，源原样留存且团队读不到私人源", async () => {
  const { app, source, input } = await setup(), before = await getSource(app, source.id), original = await sourceText(app, source.id);
  expect(findProposalKind(kind.id)).toBe(kind);
  expect(kind.commit).toBeUndefined();
  expect(kind.promotions).toEqual([{ from: "personal", to: "space" }, { from: "space", to: "library" }]);
  expect(await listDefinitions(app, ["project-a"], "owner")).toEqual([]);
  const offered = await callTool(context(app, "writer"), "propose_promotion", { kind: kind.id, ...input });
  expect(offered.isError).toBe(false);
  const p = JSON.parse(offered.text) as Proposal;
  expect(p.decision).toEqual({ action: "space.manage", spaceId: "project-a" });
  const detail = await callTool(context(app, "lead"), "read_proposal", p.ref);
  expect(detail.isError).toBe(false);
  expect(detail.text).not.toMatch(/私稿|私人查询过程|private-item|private-rule|private-run/);
  const result = await adopt(app, p), id = result.resultRefs[0].slice(4);
  expect(result.state).toBe("applied");
  expect(id).not.toBe(source.id);
  expect(await listDefinitions(app, ["project-a"], "owner")).toEqual([expect.objectContaining({ id, object: "订单", system: "示例系统", lastConfirmed: "2026-12-13" })]);
  const server = Fastify();
  registerMetricRoutes(server, app, () => "reader");
  try {
    const response = await server.inject({ method: "GET", url: "/api/metrics/files" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([expect.objectContaining({ id, kind: "definition", spaceId: "project-a" })]);
  } finally { await server.close(); }
  expect(await sourceText(app, id)).toBe(body);
  expect((await getSource(app, id)).meta).toMatchObject({ expiresAt: null, links: {}, runId: null, process: false });
  expect(await getSource(app, source.id)).toEqual(before);
  expect(await sourceText(app, source.id)).toBe(original);
  expect(await sourceVisible(app, "reader", source.id)).toBe(false);
  expect(await sourceVisible(app, "reader", id)).toBe(true);
  expect((await callTool(context(app, "reader"), "read_source", { source: `src:${source.id}` })).isError).toBe(true);
  expect((await callTool(context(app, "reader"), "read_source", { source: `src:${id}` })).text).toContain("is_test = 0");
  expect((await callTool(context(app, "writer"), "read_source", { source: `src:${source.id}` })).text).toContain("私稿");
  expect(result.evidence.published).toEqual([{ ref: `src:${source.id}`, version: expect.any(String), text: body }]);
});

it.each(["对象", "别名", "文件名"])("目标按%s撞名时只合入现有一份，误提新路径被拒绝", async match => {
  const { app, source, input } = await setup();
  const targetPath = match === "文件名" ? "数据/口径/示例系统/orders.md" : "数据/口径/示例系统/团队订单.md";
  const oldText = match === "对象" ? "# 订单\n- 系统：示例系统\n旧字段。" : "# 团队订单\n- 别名：schema.ORDERS\n旧字段。";
  const old = await writeWorkFile(app, { spaceId: "project-a", path: targetPath, text: oldText });
  const original = await sourceText(app, source.id);
  await expect(submitProposal(app, caller("writer"), { kind: kind.id, input })).rejects.toMatchObject({ status: 409 });
  const p = await submitProposal(app, caller("writer"), { kind: kind.id, input: { ...input, content: { ...input.content, path: targetPath } } });
  expect((await kind.preview(app, p))[0].before).toBe(oldText);
  const result = await adopt(app, p);
  expect(result.resultRefs).toEqual([`src:${old.id}`]);
  expect(await listDefinitions(app, ["project-a"], "owner")).toHaveLength(1);
  expect(await sourceText(app, old.id)).toBe(body);
  await undo(app, result);
  expect(await sourceText(app, old.id)).toBe(oldText);
  expect(await sourceText(app, source.id)).toBe(original);
});

it("多个对象别名撞上不同目标时要求先整理，不任选一份覆盖", async () => {
  const { app, input } = await setup();
  await writeWorkFile(app, { spaceId: "project-a", path: "数据/口径/示例系统/orders.md", text: "# 订单\n- 别名：orders" });
  await writeWorkFile(app, { spaceId: "project-a", path: "数据/口径/示例系统/customers.md", text: "# 客户\n- 别名：customers" });
  await expect(submitProposal(app, caller("writer"), { kind: kind.id,
    input: { ...input, content: { ...input.content, text: body.replace("db.orders、下单", "db.orders、customers") } } })).rejects.toMatchObject({ status: 409 });
  expect(await all(app.db, "select id from proposals")).toEqual([]);
});

it("目标已有相同正文仍可采纳和撤销，沿用工作文件不重复写入的行为", async () => {
  const { app, offer } = await setup();
  const old = await writeWorkFile(app, { spaceId: "project-a", path, title: "团队确认的统计口径", text: body });
  const guard = await workGuard(app, old.id);
  const result = await adopt(app, await offer());
  expect(result.resultRefs).toEqual([`src:${old.id}`]);
  expect((await getSource(app, old.id)).title).toBe("团队确认的统计口径");
  expect(await workGuard(app, old.id)).toEqual(guard);
  expect((await undo(app, result)).state).toBe("withdrawn");
  expect(await sourceText(app, old.id)).toBe(body);
});

it("受限的目标同对象口径不放进提议公开预览", async () => {
  const { app, offer } = await setup();
  const old = await writeWorkFile(app, { spaceId: "project-a", path, text: body });
  await setVisibility(app, old.id, "restricted", ["lead"]);
  await expect(offer()).rejects.toMatchObject({ status: 422 });
  expect(await all(app.db, "select id from proposals")).toEqual([]);
});

it.each(["改正文", "删除"])("源%s后采纳返回 409，源目标提议与提问都不写", async action => {
  const { app, source, offer } = await setup(), p = await offer(), ask = (await openProposalAsk(app, p.ref))!;
  if (action === "删除") await deleteSource(app, source.id);
  else await writeWorkFile(app, { base: await workBase(app, personalSpaceId("writer"), path), spaceId: personalSpaceId("writer"), path, text: `${body}\n源新版本。` });
  const before = await sources(app), record = await readProposal(app.db, p.ref);
  await expect(adopt(app, p)).rejects.toMatchObject({ status: 409 });
  expect(await sources(app)).toEqual(before);
  expect(await readProposal(app.db, p.ref)).toEqual(record);
  expect((await getAsk(app, ask.id)).status).toBe("pending");
});

it.each([false, true])("提出后修改源正文再恢复原文，采纳返回 409，目标和待决定记录不变（合入=%s）", async merge => {
  const { app, source, offer } = await setup(), original = await sourceText(app, source.id), guard = await workGuard(app, source.id);
  if (merge) await writeWorkFile(app, { spaceId: "project-a", path, text: `${body}\n旧字段。` });
  const p = await offer(), ask = (await openProposalAsk(app, p.ref))!;
  await writeWorkFile(app, { base: await workBase(app, personalSpaceId("writer"), path), spaceId: personalSpaceId("writer"), path, text: `${original}\n源新版本。` });
  await writeWorkFile(app, { base: await workBase(app, personalSpaceId("writer"), path), spaceId: personalSpaceId("writer"), path, text: original });
  expect(await workGuard(app, source.id)).toEqual({ ...guard, writes: guard.writes + 2 });
  const before = await sources(app), record = await readProposal(app.db, p.ref), pending = await getAsk(app, ask.id);
  await expect(adopt(app, p)).rejects.toMatchObject({ status: 409 });
  expect(await sources(app)).toEqual(before);
  expect(await readProposal(app.db, p.ref)).toEqual(record);
  expect(await getAsk(app, ask.id)).toEqual(pending);
});

it.each(["改正文", "改后恢复原文", "删除", "采纳前新建同对象"])("目标%s后采纳返回 409，目标和待决定记录保留", async action => {
  const { app, offer } = await setup();
  const old = action === "采纳前新建同对象" ? null : await writeWorkFile(app, { spaceId: "project-a", path, text: body });
  const p = await offer(), ask = (await openProposalAsk(app, p.ref))!;
  if (action === "删除") await deleteSource(app, old!.id);
  else await writeWorkFile(app, { base: await workBase(app, "project-a", path), spaceId: "project-a", path, text: `${body}\n目标新版本。` });
  if (action === "改后恢复原文") await writeWorkFile(app, { base: await workBase(app, "project-a", path), spaceId: "project-a", path, text: body });
  const before = await sources(app), record = await readProposal(app.db, p.ref);
  await expect(adopt(app, p)).rejects.toMatchObject({ status: 409 });
  expect(await sources(app)).toEqual(before);
  expect(await readProposal(app.db, p.ref)).toEqual(record);
  expect((await getAsk(app, ask.id)).status).toBe("pending");
});

it.each([false, true])("新建或合入后撤销只影响目标，采纳后被修改则拒绝（合入=%s）", async merge => {
  const { app, source, offer } = await setup(), original = await sourceText(app, source.id);
  if (merge) await writeWorkFile(app, { spaceId: "project-a", path, text: `${body}\n旧字段。` });
  const result = await adopt(app, await offer()), id = result.resultRefs[0].slice(4);
  await writeWorkFile(app, { base: await workBase(app, "project-a", path), spaceId: "project-a", path, text: `${body}\n后来新增字段。` });
  const before = await sources(app);
  await expect(undo(app, result)).rejects.toMatchObject({ status: 409 });
  expect(await sources(app)).toEqual(before);
  expect(await sourceText(app, source.id)).toBe(original);
  expect((await readProposal(app.db, result.ref))?.state).toBe("applied");
});

it("口径晋升复用已删除路径后可撤销，不能把旧写入当成这次晋升", async () => {
  const { app, offer } = await setup();
  const old = await writeWorkFile(app, { spaceId: "project-a", path, text: body });
  await deleteSource(app, old.id);
  const result = await adopt(app, await offer());
  expect(await workBase(app, "project-a", path)).not.toBe(old.revision);
  expect((await undo(app, result)).state).toBe("withdrawn");
  expect((await getSource(app, old.id)).deletedAt).not.toBeNull();
});

it("撤销新建成果删除目标口径，源后续改动保留", async () => {
  const { app, source, offer } = await setup(), result = await adopt(app, await offer()), id = result.resultRefs[0].slice(4);
  await writeWorkFile(app, { base: await workBase(app, personalSpaceId("writer"), path), spaceId: personalSpaceId("writer"), path, text: `${body}\n新的私人内容。` });
  const before = await getSource(app, source.id), text = await sourceText(app, source.id);
  expect((await undo(app, result)).state).toBe("withdrawn");
  expect(await listDefinitions(app, ["project-a"], "owner")).toEqual([]);
  expect((await getSource(app, id)).deletedAt).not.toBeNull();
  expect(await getSource(app, source.id)).toEqual(before);
  expect(await sourceText(app, source.id)).toBe(text);
});

it("公开摘录由提供方逐字抽取，拒绝越界和伪造；草稿先只给来源主人", async () => {
  const { app, source, input } = await setup();
  for (const excerpt of [{ start: 0, end: 99999 }, { start: 5, end: 2 }, { start: 0, end: 5, text: "伪造" }])
    await expect(submitProposal(app, caller("writer"), { kind: kind.id, input: { ...input, content: { ...input.content, excerpt } } })).rejects.toThrow();
  for (const extra of [{ sourceVersion: "伪造" }, { published: [{ text: "伪造" }] }, { expires: "30d" }, { links: { item: "private-item" } }])
    await expect(submitProposal(app, caller("writer"), { kind: kind.id, input: { ...input, content: { ...input.content, ...extra } } })).rejects.toThrow();
  const draft = await submitProposal(app, caller("writer"), { kind: kind.id, input: { ...input, content: { ...input.content, draft: true } } });
  expect((await kind.list(app, { limit: 10 }, caller("lead"))).entries).toEqual([]);
  await expect(readProposalDetail(app, caller("lead"), draft.ref)).rejects.toMatchObject({ status: 404 });
  expect(JSON.stringify(await readProposalDetail(app, caller("writer"), draft.ref))).not.toContain("私稿");
  const p = await submitDraft(app, caller("writer"), draft.ref, { version: draft.version });
  expect(p.evidence.published?.[0].text).toBe((await sourceText(app, source.id)).slice(0, body.length));
  expect((await kind.read(app, p.ref.id, caller("lead"))).diff).toEqual([{ label: "团队口径", before: null, after: body }]);
});

it("公开摘录被篡改时采纳返回 409，目标保持空", async () => {
  const { app, offer } = await setup(), p = await offer();
  await run(app.db, "update proposals set evidence=? where id=?", JSON.stringify({ refs: [], published: [{ ref: "src:fake", version: "fake", text: "伪造" }] }), p.ref.id);
  await expect(adopt(app, p)).rejects.toMatchObject({ status: 409 });
  expect(await listDefinitions(app, ["project-a"], "owner")).toEqual([]);
});

it("引用只放目标公开 src 和共享 mem，私人及受限依据和正文引用被拒绝", async () => {
  const { app, input, source } = await setup();
  const publicSource = await upsertSource(app, { spaceId: "project-a", kind: "note", uri: "note:public", title: "公开依据", text: "订单口径。" });
  const publicMemory = await remember(app, { spaceId: "project-a", kind: "agreement", subject: "订单口径", content: "团队订单排除测试账号。", createdBy: "user" });
  const privateMemory = await remember(app, { spaceId: "project-a", kind: "fact", subject: "私稿", content: "个人安排。", userId: "writer", createdBy: "user" });
  const restricted = await upsertSource(app, { spaceId: "project-a", kind: "note", uri: "note:restricted", title: "受限", text: "受限口径。" });
  await setVisibility(app, restricted.id, "restricted", ["writer"]);
  for (const ref of [`src:${source.id}`, `src:${restricted.id}`, `mem:${privateMemory.id}`, "msg:private", "[[private:page]]"])
    for (const inline of [false, true])
      await expect(submitProposal(app, caller("writer"), { kind: kind.id, input: { ...input, content: {
        ...input.content, text: inline ? `${body}\n依据：${ref}` : body, sourceRefs: inline ? [] : [ref] } } })).rejects.toMatchObject({ status: 422 });
  const refs = [`src:${publicSource.id}#L1-L1`, `mem:${publicMemory.id}`];
  const p = await submitProposal(app, caller("writer"), { kind: kind.id, input: { ...input, content: {
    ...input.content, sourceRefs: refs, text: `${body}\n依据：${refs.join("、")}` } } });
  expect((await adopt(app, p)).evidence.refs).toEqual(refs);
});

it("公开依据在待决定期间变为受限时再次校验并拒绝采纳", async () => {
  const { app, input } = await setup();
  const evidence = await upsertSource(app, { spaceId: "project-a", kind: "note", uri: "note:public", title: "口径依据", text: "公开口径。" });
  const p = await submitProposal(app, caller("writer"), { kind: kind.id, input: { ...input, content: { ...input.content, sourceRefs: [`src:${evidence.id}`] } } });
  await setVisibility(app, evidence.id, "restricted", ["writer"]);
  await expect(adopt(app, p)).rejects.toMatchObject({ status: 422 });
  expect(await listDefinitions(app, ["project-a"], "owner")).toEqual([]);
});

it.each(["lark-access", "按来源权限过滤"])("%s 依据即使提出者可读，也不扩大团队读取权", async access => {
  const { app, input } = await setup();
  if (access === "按来源权限过滤") await updateSpace(app, "project-a", { settings: { larkAccess: true } });
  const evidence = await upsertSource(app, { spaceId: "project-a", kind: "doc", uri: "https://tenant.larkoffice.com/docx/definition-evidence",
    title: "口径依据", text: "订单口径。", meta: { documentId: "definition-evidence" } });
  if (access === "lark-access") await setVisibility(app, evidence.id, "lark-access");
  await run(app.db, "insert into source_access(source_id,user_id,allowed,checked_at) values(?,?,1,?)", evidence.id, "writer", new Date().toISOString());
  expect(await sourceVisible(app, "writer", evidence.id)).toBe(true);
  await expect(submitProposal(app, caller("writer"), { kind: kind.id,
    input: { ...input, content: { ...input.content, sourceRefs: [`src:${evidence.id}`] } } })).rejects.toMatchObject({ status: 422 });
});

it("按来源权限过滤的空间仍可用本地导入的公开材料作为依据", async () => {
  const { app, input } = await setup();
  await updateSpace(app, "project-a", { settings: { larkAccess: true } });
  const evidence = await upsertSource(app, { spaceId: "project-a", kind: "doc", uri: "import:definition.pdf", title: "口径依据",
    text: "订单口径。", meta: { original: "definition.pdf" } });
  const p = await submitProposal(app, caller("writer"), { kind: kind.id,
    input: { ...input, content: { ...input.content, sourceRefs: [`src:${evidence.id}`] } } });
  expect((await adopt(app, p)).evidence.refs).toEqual([`src:${evidence.id}`]);
});

it("只有目标管理者能决定，拒绝和撤回不写源目标，失权后拒绝采纳和撤销", async () => {
  const { app, offer } = await setup(), p = await offer(), before = await sources(app);
  await expect(adopt(app, p, "writer")).rejects.toMatchObject({ status: 403 });
  await expect(adopt(app, p, "reader")).rejects.toMatchObject({ status: 404 });
  expect((await decideProposal(app, caller("lead"), p.ref, { action: "reject", version: p.version })).state).toBe("rejected");
  const second = await offer();
  expect((await decideProposal(app, caller("writer"), second.ref, { action: "withdraw", version: second.version })).state).toBe("withdrawn");
  expect(await sources(app)).toEqual(before);
  const result = await adopt(app, await offer());
  await expect(decideProposal(app, caller("writer"), result.ref, { action: "undo", version: result.version })).rejects.toMatchObject({ status: 403 });
  await removeMember(app, "project-a", "lead");
  await expect(undo(app, result)).rejects.toMatchObject({ status: 403 });
  const pending = await offer();
  await expect(adopt(app, pending)).rejects.toMatchObject({ status: 404 });
});

it("只接受本人的个人口径到可读团队空间，不接受其他源或全库目标", async () => {
  const { app, input, source } = await setup();
  await expect(submitProposal(app, caller("other"), { kind: kind.id, input })).rejects.toMatchObject({ status: 403 });
  const team = await writeWorkFile(app, { spaceId: "project-a", path, text: body });
  const ordinary = await writeWorkFile(app, { spaceId: personalSpaceId("writer"), path: "报告/订单.md", text: body });
  for (const id of [team.id, ordinary.id]) await expect(submitProposal(app, caller("writer"), { kind: kind.id,
    input: { ...input, source: `src:${id}` } })).rejects.toThrow();
  await expect(submitProposal(app, caller("writer"), { kind: kind.id, input: { ...input, to: { level: "space", spaceId: (await getSource(app, source.id)).spaceId } } })).rejects.toMatchObject({ status: 400 });
  await createSpace(app, { id: "project-b", name: "项目 B" });
  await expect(submitProposal(app, caller("writer"), { kind: kind.id, input: { ...input, to: { level: "space", spaceId: "project-b" } } })).rejects.toMatchObject({ status: 403 });
  await expect(submitProposal(app, caller("writer"), { kind: kind.id, input: { ...input, to: { level: "library" } } })).rejects.toThrow();
  expect(await all(app.db, "select id from proposals")).toEqual([]);
});

it("表口径晋升只合入完整表名相同的条目，共用别名的另一张表保留原样", async () => {
  const text = body.replace("种类：数据集", "种类：表\n- 完整表名：sales.orders");
  const { app, input } = await setup(text);
  const official = "数据/口径/数仓/现行订单.md", historical = "数据/口径/数仓/归档订单.md";
  const old = await writeWorkFile(app, { spaceId: "project-a", path: historical, text: text.replace("sales.orders", "archive.orders") });
  const same = await writeWorkFile(app, { spaceId: "project-a", path: official, text: text.replace("sales.orders", "SALES.ORDERS") });
  const proposed = (path: string, draft = text) => submitProposal(app, caller("writer"), {
    kind: kind.id, input: { ...input, content: { ...input.content, path, text: draft } },
  });
  await expect(proposed(historical)).rejects.toMatchObject({ status: 409 });
  await expect(proposed(historical, text.replace("sales.orders", "archive.orders"))).rejects.toThrow("完整表名");
  const result = await adopt(app, await proposed(official));
  expect(result.resultRefs).toEqual(["src:" + same.id]);
  expect(await sourceText(app, old.id)).toContain("archive.orders");
  await undo(app, result);
  expect(await sourceText(app, same.id)).toContain("SALES.ORDERS");
});
