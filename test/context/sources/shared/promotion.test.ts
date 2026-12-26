import { afterEach, expect, it } from "vitest";
import { testApp } from "../../../helpers.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { HttpError } from "../../../../src/core/util.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { findProposalKind } from "../../../../src/kernel/proposals/registry.ts";
import { readProposal } from "../../../../src/kernel/proposals/repository.ts";
import { decideProposal, readProposalDetail, submitProposal } from "../../../../src/kernel/proposals/service.ts";
import type { Proposal } from "../../../../src/kernel/proposals/types.ts";
import { appendToSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { moveSource } from "../../../../src/context/sources/intake/archive.ts";
import { checkReshare, readEntry, revokeEntry } from "../../../../src/context/sources/shared/access.ts";
import { getEntry } from "../../../../src/context/sources/shared/entries.ts";
import { sourceShareProposalKind as kind } from "../../../../src/context/sources/shared/provider.ts";
import "../../../../src/app/proposal-code.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
// Each case is synchronous database work; yield once so the worker stays responsive.
afterEach(() => new Promise<void>(r => setImmediate(r)));

type App = Awaited<ReturnType<typeof testApp>>;
const caller = (userId: string) => ({ userId, runId: null });
async function setup() {
  const app = await testApp(); apps.push(app);
  for (const [id, name] of [["writer", "小王"], ["lead", "小林"], ["reader", "小陈"], ["outsider", "小周"]]) await createUser(app, { id, name });
  await createSpace(app, { id: "project-a", name: "项目 A" });
  await createSpace(app, { id: "project-b", name: "项目 B" });
  await addMember(app, "project-a", "writer", "editor");
  await addMember(app, "project-a", "lead", "manager");
  await addMember(app, "project-a", "reader", "reader");
  await addMember(app, "project-b", "outsider", "manager");
  const own = personalSpaceId("writer");
  const original = await upsertSource(app, { spaceId: own, kind: "chat", uri: "chat:plan", title: "排期讨论", text: "第一行：先定范围" });
  const input = (content: Record<string, unknown> = { continuous: true }) =>
    ({ source: `src:${original.id}`, to: { level: "space" as const, spaceId: "project-a" }, content });
  const offer = (content?: Record<string, unknown>, userId = "writer") => submitProposal(app, caller(userId), { kind: kind.id, input: input(content) });
  return { app, own, original, input, offer };
}
const adopt = (app: App, p: Proposal, userId = "lead") => decideProposal(app, caller(userId), p.ref, { action: "adopt", version: p.version });
const undo = (app: App, p: Proposal, userId = "lead") => decideProposal(app, caller(userId), p.ref, { action: "undo", version: p.version });
const statusOf = async (p: Promise<unknown>) => { try { await p; } catch (error) { return error instanceof HttpError ? error.status : (error as Error).message; } return 200; };
const entryOf = (p: Proposal) => p.resultRefs[0].slice(4);

it("登记为个人到空间的内核表种类，决定权是目标空间的管理", async () => {
  const { app, offer } = await setup();
  expect(findProposalKind("source.share")).toBe(kind);
  expect(kind).toMatchObject({ store: "proposals", promotions: [{ from: "personal", to: "space" }, { from: "space", to: "library" }] });
  const p = await offer();
  expect(p).toMatchObject({ state: "pending", decision: { action: "space.manage", spaceId: "project-a" } });
  expect((await readProposalDetail(app, caller("lead"), p.ref)).diff[0].after).toContain("持续共享整份原件");
});

it.each([[undefined], [{}], [{ continuous: false }]])("不带“持续共享”的确认就拒绝，并说清这意味着什么（%j）", async content => {
  const { app, input } = await setup();
  const request = { kind: kind.id, input: content === undefined ? { source: input().source, to: input().to } : input(content) };
  await expect(submitProposal(app, caller("writer"), request)).rejects.toThrow(/持续共享整份原件.*原件之后追加或改动的内容也会跟着对目标空间可见/s);
  expect(await all(app.db, "select id from proposals")).toEqual([]);
});

it("只有原件的主人能提：别人、团队空间的材料、按读者采集的原件都拒绝；目标须为团队空间", async () => {
  const { app, own, offer: propose, input } = await setup();
  const offer = Object.assign(propose, { source: input().source });
  expect(await statusOf(offer(undefined, "reader"))).toBe(403);
  const team = await upsertSource(app, { spaceId: "project-a", kind: "note", uri: "note:team", title: "团队笔记", text: "x" });
  expect(await statusOf(submitProposal(app, caller("writer"), { kind: kind.id,
    input: { source: `src:${team.id}`, to: { level: "space", spaceId: "project-b" }, content: { continuous: true } } }))).toBe(403);
  const copy = await upsertSource(app, { spaceId: own, kind: "doc", uri: "https://tenant.larkoffice.com/docx/doc_embeds", title: "带嵌入",
    text: "x", meta: { documentId: "doc_embeds", perReader: true, capturedBy: "writer" } });
  expect(await statusOf(submitProposal(app, caller("writer"), { kind: kind.id,
    input: { source: `src:${copy.id}`, to: { level: "space", spaceId: "project-a" }, content: { continuous: true } } }))).toBe(422);
  // The target must be a team space the proposer can read.
  const to = (spaceId: string) => submitProposal(app, caller("writer"), { kind: kind.id,
    input: { source: offer.source, to: { level: "space", spaceId }, content: { continuous: true } } });
  expect(await statusOf(to(personalSpaceId("reader")))).toBe(400);
  expect(await statusOf(to("project-b"))).toBe(403);
  expect(await all(app.db, "select id from proposals")).toEqual([]);
});

it("成员端到端：提出、管理者采纳只加一行条目，目标成员读到正文，空间外读不到，主人收回后也读不到", async () => {
  const { app, own, original, offer } = await setup();
  const sources = (await all(app.db, "select id from sources")).length;
  const p = await offer();
  expect(await all(app.db, "select id from source_entries")).toEqual([]);
  // A reader of the target space does not decide (nor see the pending record).
  expect(await statusOf(adopt(app, p, "reader"))).toBe(404);
  const done = await adopt(app, p);
  expect(done).toMatchObject({ state: "applied", decided: { by: "lead" } });
  const entry = (await getEntry(app, entryOf(done)))!;
  expect(entry).toMatchObject({ spaceId: "project-a", sourceId: original.id, proposalId: p.ref.id, createdBy: "writer", revokedAt: null });
  expect(await all(app.db, "select id from source_entries")).toHaveLength(1);
  expect(await all(app.db, "select id from sources")).toHaveLength(sources);
  expect((await readEntry(app, "reader", entry.id)).text).toBe("第一行：先定范围");
  expect(await statusOf(readEntry(app, "outsider", entry.id))).toBe(404);
  await appendToSource(app, { spaceId: own, kind: "chat", uri: "chat:plan", title: "排期讨论", lines: ["第二行：周五评审"] });
  expect((await readEntry(app, "reader", entry.id)).text).toContain("第二行：周五评审");
  await revokeEntry(app, "writer", entry.id, "");
  expect(await readEntry(app, "reader", entry.id)).toMatchObject({ state: "revoked", text: null });
});

it("经 Agent 工具提出时来源人取本轮身份，同样要确认字段", async () => {
  const { app, input } = await setup();
  const ctx: ToolContext = { app, userId: "writer", runId: null, spaceId: "project-a", spaces: null, actor: "agent", tools: new Set(["propose_promotion"]) };
  const refused = await callTool(ctx, "propose_promotion", { kind: kind.id, source: input().source, to: input().to, content: {} });
  expect(refused.text).toMatch(/持续共享整份原件/);
  await callTool(ctx, "propose_promotion", { kind: kind.id, source: input().source, to: input().to, content: { continuous: true } });
  expect((await all<{ origin: string }>(app.db, "select origin from proposals")).map(r => JSON.parse(r.origin).userId)).toEqual(["writer"]);
});

it("同一原件已分享到该空间时不能再提；采纳时若已有有效条目就返回它", async () => {
  const { app, offer } = await setup();
  const first = await offer(), second = await offer();
  const done = await adopt(app, first);
  expect(await statusOf(offer())).toBe(409);
  const again = await adopt(app, second);
  expect(entryOf(again)).toBe(entryOf(done));
  expect(await all(app.db, "select id from source_entries")).toHaveLength(1);
  // That entry was not made by the second adoption: undoing it leaves the entry alone.
  expect(await statusOf(undo(app, again))).toBe(409);
  expect((await getEntry(app, entryOf(done)))!.revokedAt).toBeNull();
});

it("原件挪出个人空间后采纳返回 409，不建条目", async () => {
  const { app, original, offer } = await setup();
  const p = await offer();
  await moveSource(app, original.id, "project-b", "整理");
  expect(await statusOf(adopt(app, p))).toBe(409);
  expect(await all(app.db, "select id from source_entries")).toEqual([]);
  expect((await readProposal(app.db, p.ref))!.state).toBe("pending");
});

it("撤销窗口只约束撤销这次采纳：七天内管理者可撤销，过期后撤销被拒，主人仍能随时收回", async () => {
  const { app, original, offer } = await setup();
  const done = await adopt(app, await offer());
  const undone = await undo(app, done);
  expect(undone.state).toBe("withdrawn");
  expect(await getEntry(app, entryOf(done))).toMatchObject({ revokedBy: "lead", revokeReason: "撤销了这次采纳" });
  // A second share after the first was undone, past its window.
  const later = await adopt(app, await submitProposal(app, caller("writer"), { kind: kind.id,
    input: { source: `src:${original.id}`, to: { level: "space", spaceId: "project-a" }, content: { continuous: true } } }));
  await run(app.db, "update proposals set undo_until=? where id=?", new Date(Date.now() - 1000).toISOString(), later.ref.id);
  const expired = (await readProposal(app.db, later.ref))!;
  expect(await statusOf(undo(app, expired))).toBe(409);
  expect((await revokeEntry(app, "writer", entryOf(later), "")).state).toBe("revoked");
});

it("主人已收回的条目，撤销采纳返回 409", async () => {
  const { app, offer } = await setup();
  const done = await adopt(app, await offer());
  await revokeEntry(app, "writer", entryOf(done), "");
  expect(await statusOf(undo(app, done))).toBe(409);
  expect((await readProposal(app.db, done.ref))!.state).toBe("applied");
});

it("空间到全库的再分享：原主人许可了全库、调用者管理条目空间才通过", async () => {
  const { app, offer } = await setup();
  const narrow = await adopt(app, await offer());
  await expect(() => checkReshare(app, "lead", entryOf(narrow), { level: "library" })).rejects.toThrow(/没有允许把它再分享到全库/);
  await revokeEntry(app, "writer", entryOf(narrow), "");
  const wide = await adopt(app, await offer({ continuous: true, reshare: "library" }));
  const id = entryOf(wide);
  expect(await checkReshare(app, "lead", id, { level: "library" })).toMatchObject({ entry: { id } });
  await expect(() => checkReshare(app, "reader", id, { level: "library" })).rejects.toThrow(/管理者/);
  await expect(() => checkReshare(app, "outsider", id, { level: "library" })).rejects.toThrow(/条目不存在/);
  await expect(() => checkReshare(app, "lead", id, { level: "space", spaceId: "project-b" })).rejects.toThrow(/只能再分享到全库/);
  await revokeEntry(app, "lead", id, "");
  await expect(() => checkReshare(app, "lead", id, { level: "library" })).rejects.toThrow(/已撤销/);
  expect(await one(app.db, "select count(*) n from source_entries where revoked_at is null")).toEqual({ n: 0 });
});
