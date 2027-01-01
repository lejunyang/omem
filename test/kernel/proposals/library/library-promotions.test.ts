import { afterEach, expect, it } from "vitest";
import { enableDefinitions, testApp } from "../../../helpers.ts";
import { one } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { accessibleSpaces, addMember, createUser, personalSpaceId, setUserRole } from "../../../../src/core/users.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { can, saveRole } from "../../../../src/kernel/identity/permissions.ts";
import { setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import { decisionMakers } from "../../../../src/kernel/identity/decisions.ts";
import { grantLibraryReaders } from "../../../../src/kernel/proposals/library-target.ts";
import { openProposalAsk } from "../../../../src/kernel/proposals/asks.ts";
import { findProposalKind } from "../../../../src/kernel/proposals/registry.ts";
import { readProposal } from "../../../../src/kernel/proposals/repository.ts";
import { decideProposal, listVisibleProposals, readProposalDetail, submitProposal } from "../../../../src/kernel/proposals/service.ts";
import type { Proposal } from "../../../../src/kernel/proposals/types.ts";
import { getMemory, remember } from "../../../../src/context/memory/store.ts";
import { readPage, resolveSlug, writePage } from "../../../../src/context/wiki/store.ts";
import { listDefinitions } from "../../../../src/context/metrics/definitions.ts";
import { getSource, sourceText, upsertSource } from "../../../../src/context/sources/store.ts";
import { writeWorkFile } from "../../../../src/context/sources/work.ts";
import { readEntry, resolveEntry, revokeEntry } from "../../../../src/context/sources/shared/access.ts";
import { getEntry } from "../../../../src/context/sources/shared/entries.ts";
import "../../../../src/context/memory/proposals/provider.ts";
import "../../../../src/app/proposal-code.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
// Each case is synchronous database work; yield once so the worker stays responsive.
afterEach(() => new Promise<void>(r => setImmediate(r)));

type App = Awaited<ReturnType<typeof testApp>>;
const caller = (userId: string) => ({ userId, runId: null });
const LIB = "library";

/**
 * 示例商城 is a team space: 小王 writes there, 小林 manages it. 团队知识 is the library space once set:
 * 小周 manages that space only, 小赵 is an ordinary member who reads neither space, and 小孙 manages the
 * instance's settings without being in either space.
 */
async function setup(configured = true) {
  const app = await testApp(); apps.push(app);
  for (const [id, name] of [["wang", "小王"], ["lin", "小林"], ["zhou", "小周"], ["zhao", "小赵"], ["sun", "小孙"]]) await createUser(app, { id, name });
  await createSpace(app, { id: "mall", name: "示例商城" });
  await createSpace(app, { id: LIB, name: "团队知识" });
  await addMember(app, "mall", "wang", "editor");
  await addMember(app, "mall", "lin", "manager");
  await addMember(app, LIB, "zhou", "manager");
  await setUserRole(app, "sun", (await saveRole(app, { id: "settings-admin", name: "设置管理", scope: "global", permissions: ["settings.manage"] })).id);
  if (configured) await configure(app);
  return app;
}
async function configure(app: App) {
  app.config.members.librarySpace = LIB;
  await grantLibraryReaders(app);
}
const status = async (work: Promise<unknown>) => {
  try { await work; return 200; } catch (error) { return (error as { status?: number }).status ?? -1; }
};
const adopt = (app: App, p: Proposal, userId: string) => decideProposal(app, caller(userId), p.ref, { action: "adopt", version: p.version });

/** The common rule: 409 without a library, deciders are the settings managers, the library space's own manager is not one of them. */
async function routed(app: App, p: Proposal) {
  expect(p).toMatchObject({ state: "pending", from: { level: "space", spaceId: "mall" }, to: { level: "library" }, decision: { action: "settings.manage" } });
  expect(findProposalKind(p.ref.kind)!.promotions).toContainEqual({ from: "space", to: "library" });
  const recipients = (await openProposalAsk(app, p.ref))!.policy.users;
  expect(recipients).toEqual(expect.arrayContaining(["owner", "sun"]));
  expect(recipients).not.toContain("zhou");
  expect(await decisionMakers(app, p.decision!)).not.toContain("zhou");
  // The library space's manager alone cannot adopt (nor see the pending record).
  expect(await status(adopt(app, p, "zhou"))).toBe(404);
  // The source space's manager neither: hidden, or refused when it is their own proposal (materials).
  expect(await status(adopt(app, p, "lin"))).toBe(p.origin.userId === "lin" ? 403 : 404);
  expect(await status(adopt(app, p, p.origin.userId!))).toBe(403);
  expect((await readProposal(app.db, p.ref))!.state).toBe("pending");
  const done = await adopt(app, p, "sun");
  expect(done).toMatchObject({ state: "applied", decided: { by: "sun" } });
  // Every active member reads the result through the library space, and sees the adopted record.
  expect(await accessibleSpaces(app, "zhao")).toContain(LIB);
  expect(await accessibleSpaces(app, "zhao")).not.toContain("mall");
  expect((await listVisibleProposals(app, caller("zhao"), { limit: 20 })).entries.map(x => x.ref.id)).toContain(p.ref.id);
  expect((await readProposalDetail(app, caller("zhao"), p.ref)).actions).toEqual([]);
  return done;
}

it("记忆：团队空间到全库，没配全库 409；只有能管理设置的人能采纳，写进全库空间，全体成员能读", async () => {
  const app = await setup(false);
  const content = "退款先核对订单状态，再走原路退回。";
  const source = await remember(app, { spaceId: "mall", kind: "agreement", subject: "退款流程", content, createdBy: "user" });
  const input = { source: `mem:${source.id}`, to: { level: "library" as const },
    content: { kind: "agreement" as const, subject: "退款流程", content: "团队退款先核对订单状态，再原路退回。", sourceRefs: [], excerpt: { start: 0, end: 10 } } };
  const offer = () => submitProposal(app, caller("wang"), { kind: "memory.promote", input });
  expect(await status(offer())).toBe(409);
  await configure(app);
  // Personal → library is not a route: the personal memory goes to a team space first.
  const own = await remember(app, { spaceId: personalSpaceId("wang"), kind: "agreement", subject: "我的习惯", content: "先写结论，再列依据。", createdBy: "user" });
  expect(await status(submitProposal(app, caller("wang"), { kind: "memory.promote",
    input: { ...input, source: `mem:${own.id}` } }))).toBe(403);
  // Someone who cannot read the source space cannot propose it.
  expect(await status(submitProposal(app, caller("zhao"), { kind: "memory.promote", input }))).toBe(403);
  const p = await offer();
  expect(p.title).toContain("全库");
  const done = await routed(app, p);
  const result = await getMemory(app, done.resultRefs[0].slice(4));
  expect(result).toMatchObject({ spaceId: LIB, subject: "退款流程", status: "active", sourceRefs: [`mem:${source.id}`] });
  expect(await one(app.db, "select user_id,agent from memories where id=?", result.id)).toEqual({ user_id: null, agent: null });
  expect(await can(app, "zhao", "memories.view", LIB)).toBe(true);
  expect(await getMemory(app, source.id)).toMatchObject({ spaceId: "mall", status: "active", content });
});

it("记忆：全库换了空间后，旧的待决定提议采纳返回 409", async () => {
  const app = await setup();
  await createSpace(app, { id: "kb2", name: "知识库二" });
  const source = await remember(app, { spaceId: "mall", kind: "fact", subject: "发货时间", content: "普通订单两天内发货。", createdBy: "user" });
  const p = await submitProposal(app, caller("wang"), { kind: "memory.promote", input: { source: `mem:${source.id}`, to: { level: "library" },
    content: { kind: "fact", subject: "发货时间", content: "普通订单两天内发货。", sourceRefs: [], excerpt: { start: 0, end: 4 } } } });
  app.config.members.librarySpace = "kb2";
  expect(await status(adopt(app, p, "sun"))).toBe(409);
  expect((await readProposal(app.db, p.ref))!.state).toBe("pending");
});

it("Wiki 页：团队空间到全库，没配全库 409；只有能管理设置的人能采纳，页写进全库空间，全体成员能读", async () => {
  const app = await setup(false);
  const page = await writePage(app, "mall", "guide/refund", { meta: { title: "退款", kind: "guide" }, body: "退款先核对订单状态。\n" }, { actor: "user" });
  const input = { source: `page:${page.id}`, to: { level: "library" as const },
    content: { slug: "guide/refund", meta: { title: "退款", kind: "guide" }, body: "团队退款先核对订单状态。\n", excerpt: { start: 0, end: 9 } } };
  const offer = () => submitProposal(app, caller("wang"), { kind: "wiki.promote", input });
  expect(await status(offer())).toBe(409);
  await configure(app);
  const own = await writePage(app, personalSpaceId("wang"), "guide/mine", { meta: { title: "个人", kind: "guide" }, body: "个人习惯。\n" }, { actor: "user" });
  expect(await status(submitProposal(app, caller("wang"), { kind: "wiki.promote", input: { ...input, source: `page:${own.id}` } }))).toBe(403);
  const done = await routed(app, await offer());
  expect(done.resultRefs).toEqual([`page:${LIB}/guide/refund`]);
  expect(await resolveSlug(app, LIB, "guide/refund")).toBe("guide/refund");
  expect((await readPage(app, LIB, "guide/refund")).body).toBe("团队退款先核对订单状态。\n");
  expect(await can(app, "zhao", "wiki.view", LIB)).toBe(true);
  expect((await readPage(app, "mall", "guide/refund")).body).toBe("退款先核对订单状态。\n");
});

it("口径：团队空间到全库，没配全库 409；受限的源不能提；只有能管理设置的人能采纳，新口径在全库空间", async () => {
  const app = await setup(false);
  await enableDefinitions(app, "mall", LIB);
  const path = "数据/口径/示例系统/订单.md";
  const body = "# 订单\n\n- 系统：示例系统\n- 种类：表\n- 完整表名：sales.orders\n- 别名：orders\n- 最近确认：2026-12-13\n\n## 字段和取值\norder_id：订单号。";
  const source = await writeWorkFile(app, { spaceId: "mall", path, text: body });
  const input = { source: `src:${source.id}`, to: { level: "library" as const },
    content: { path, text: body, sourceRefs: [], excerpt: { start: 0, end: 4 } } };
  const offer = () => submitProposal(app, caller("wang"), { kind: "metric.promote", input });
  expect(await status(offer())).toBe(409);
  await configure(app);
  // A restricted definition stays in its space: its library copy would be open to every member.
  await setVisibility(app, source.id, "restricted");
  expect(await status(submitProposal(app, caller("lin"), { kind: "metric.promote", input }))).toBe(422);
  await setVisibility(app, source.id, "space");
  const done = await routed(app, await offer());
  const result = await getSource(app, done.resultRefs[0].slice(4));
  expect(result).toMatchObject({ spaceId: LIB, kind: "work", deletedAt: null });
  expect(result.id).not.toBe(source.id);
  expect(await sourceText(app, result.id)).toBe(body);
  expect((await listDefinitions(app, [LIB], "owner")).map(d => d.id)).toContain(result.id);
  expect(await getSource(app, source.id)).toMatchObject({ spaceId: "mall", deletedAt: null });
});

it("材料：条目再分享到全库要原主人给过 reshare: library；只有能管理设置的人能采纳，全体成员经全库条目读", async () => {
  const app = await setup(false);
  const share = async (reshare: "space" | "library") => {
    const original = await upsertSource(app, { spaceId: personalSpaceId("wang"), kind: "chat", uri: `chat:plan-${reshare}`, title: `排期讨论 ${reshare}`, text: "第一行：先定范围\n第二行：再排人" });
    const p = await submitProposal(app, caller("wang"), { kind: "source.share",
      input: { source: `src:${original.id}`, to: { level: "space", spaceId: "mall" }, content: { continuous: true, reshare } } });
    return { original, entry: (await adopt(app, p, "lin")).resultRefs[0].slice(4) };
  };
  const narrow = await share("space"), wide = await share("library");
  const input = (entry: string) => ({ source: `src:${entry}`, to: { level: "library" as const }, content: { continuous: true as const } });
  const offer = (entry: string, userId = "lin") => submitProposal(app, caller(userId), { kind: "source.share", input: input(entry) });
  expect(await status(offer(wide.entry))).toBe(409);
  await configure(app);
  // The owner allowed only the space: a manager there cannot widen it.
  expect(await status(offer(narrow.entry))).toBe(403);
  // Only the entry's space manager proposes; an editor there cannot.
  expect(await status(offer(wide.entry, "wang"))).toBe(403);
  // A personal original cannot go straight to the library.
  expect(await status(submitProposal(app, caller("wang"), { kind: "source.share", input: input(wide.original.id) }))).toBe(404);
  const done = await routed(app, await offer(wide.entry));
  const entry = (await getEntry(app, done.resultRefs[0].slice(4)))!;
  expect(entry).toMatchObject({ spaceId: LIB, sourceId: wide.original.id, createdBy: "wang", revokedAt: null });
  expect(await one(app.db, "select count(*) n from sources where title=?", "排期讨论 library")).toEqual({ n: 1 });
  expect(await resolveEntry(app, "zhao", entry.id)).toMatchObject({ state: "active", originalId: wide.original.id });
  expect((await readEntry(app, "zhao", entry.id)).text).toContain("先定范围");
  // A second library share of the same original is refused; the owner still takes it back on the entry.
  expect(await status(offer(wide.entry))).toBe(409);
  await revokeEntry(app, "wang", entry.id, "");
  expect((await resolveEntry(app, "zhao", entry.id)).state).toBe("revoked");
  expect((await getEntry(app, wide.entry))!.revokedAt).toBeNull();
});

it("工具：限定空间的任务只能把它在做的空间里的内容提到全库", async () => {
  const app = await setup();
  await createSpace(app, { id: "other", name: "项目 B" });
  await addMember(app, "other", "wang", "editor");
  const memory = (spaceId: string) => remember(app, { spaceId, kind: "fact", subject: `发货时间 ${spaceId}`, content: "普通订单两天内发货。", createdBy: "user" });
  const args = (id: string, spaceId: string) => ({ kind: "memory.promote", source: `mem:${id}`, to: { level: "library" },
    content: { kind: "fact", subject: `发货时间 ${spaceId}`, content: "普通订单两天内发货。", sourceRefs: [], excerpt: { start: 0, end: 4 } } });
  const ctx: ToolContext = { app, userId: "wang", runId: null, spaceId: "mall", spaces: ["mall", "other"], writable: ["mall"], actor: "agent",
    tools: new Set(["propose_promotion"]) };
  const outside = await memory("other"), inside = await memory("mall");
  const refused = await callTool(ctx, "propose_promotion", args(outside.id, "other"));
  expect(refused).toMatchObject({ isError: true, text: expect.stringContaining("不能把这个空间的内容提到全库") });
  expect(await one(app.db, "select count(*) n from proposals")).toEqual({ n: 0 });
  const made = await callTool(ctx, "propose_promotion", args(inside.id, "mall"));
  expect(made.isError).toBe(false);
  expect(JSON.parse(made.text)).toMatchObject({ state: "pending", from: { level: "space", spaceId: "mall" }, to: { level: "library" } });
});
