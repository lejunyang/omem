import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId, removeMember } from "../../../src/core/users.ts";
import { HttpError } from "../../../src/core/util.ts";
import { addAskSink, answerAsk, getAsk } from "../../../src/kernel/asks/asks.ts";
import { modules, runModuleSync } from "../../../src/kernel/modules/sync.ts";
import type { ModuleManifest } from "../../../src/kernel/modules/manifest.ts";
import { askDeciders, openProposalAsk } from "../../../src/kernel/proposals/asks.ts";
import { registerProposalKind } from "../../../src/kernel/proposals/registry.ts";
import { insertProposal, ProposalConflictError, readProposal, updateProposalState } from "../../../src/kernel/proposals/repository.ts";
import { decideProposal, listVisibleProposals, readProposalDetail, recordDiscovery, submitDraft, submitProposal,
  sweepProposals } from "../../../src/kernel/proposals/service.ts";
import type { Proposal, ProposalKind } from "../../../src/kernel/proposals/types.ts";
import { testApp } from "../../helpers.ts";

// 测试自己登记的种类：笔记从个人空间提到团队空间，采纳时在 kv 里留一条成果（DB 型，和状态同一事务）；
// 正文带“可撤销”的，七天内可以撤销，撤销删掉这条成果。
const KIND = "fixture.note";
const fixture = { id: "proposal-fixture", label: "提议样例" } as ModuleManifest;
const blocked = new Set<string>();
const failUndo = new Set<string>(); // 撤销删掉成果后领域校验失败
const changeOnUndo = new Set<string>(); // 撤销删掉成果后记录被别人改了，状态更新对不上版本
const schema = z.object({ text: z.string(), to: z.string().nullable() });
const note: ProposalKind = {
  id: KIND, label: "笔记", store: "proposals", schema,
  create: async (_app, input, caller) => {
    const { text, to } = schema.parse(input);
    // 提供方写错了来源也没关系：服务按调用者覆盖。
    return { ref: { kind: KIND, id: randomUUID() }, from: { level: "personal", userId: caller.userId, spaceId: personalSpaceId(caller.userId) },
      to: to === null ? null : { level: "space", spaceId: to }, title: to === null ? "笔记草稿" : `把笔记提到 ${to}`, change: { text },
      origin: { type: "host", userId: "intruder", runId: null }, evidence: { refs: [] }, state: "pending", nativeState: "pending",
      version: "", decision: null, decided: null, expiresAt: null, undoUntil: null, resultRefs: [], createdAt: "" };
  },
  list: async () => ({ entries: [], next: null }),
  read: async () => { throw new Error("新表种类由服务读取"); },
  decision: (_app, p) => p.to?.level === "space" ? { action: "space.manage", spaceId: p.to.spaceId } : null,
  validate: async (_app, p) => { if (blocked.has(p.ref.id)) throw new HttpError(409, "目标已经变了"); },
  preview: async (_app, p) => [{ label: "正文", before: null, after: (p.change as { text: string }).text }],
  commit: async (app, p, _caller, action) => {
    const key = `fixture-result:${p.ref.id}`;
    if (action === "adopt") {
      await run(app.db, "insert into kv(key,value) values(?,?)", key, "1");
      const undoable = (p.change as { text: string }).text.includes("可撤销");
      return { resultRefs: [`note:${p.ref.id}`], undoUntil: undoable ? new Date(Date.now() + 7 * 86400_000).toISOString() : null };
    }
    if (action !== "undo") return;
    await run(app.db, "delete from kv where key=?", key);
    if (failUndo.has(p.ref.id)) throw new HttpError(409, "成果已被别人改过");
    if (changeOnUndo.has(p.ref.id)) await updateProposalState(app.db, p.ref, p.version, { state: "applied" });
    return { resultRefs: [], undoUntil: null };
  },
  summary: p => ({ text: p.title, link: null }),
};
registerProposalKind(fixture.id, note);

// 原表种类：记录和提问都归它自己，详情给出它那张提问的凭据；小陈不在它那张提问的名单里。
const LEGACY = "fixture.legacy";
const legacyRows = new Map<string, Proposal>();
const legacyDone: { action: string; by: string }[] = [];
const legacyAsk = (id: string) => `legacy-ask:${id}`;
const settleLegacy = (p: Proposal, state: "applied" | "rejected", by: string) => {
  legacyDone.push({ action: state, by });
  const next = { ...p, state, nativeState: state, version: randomUUID(), decided: { by, at: new Date().toISOString() } };
  legacyRows.set(p.ref.id, next);
  return next;
};
const legacy: ProposalKind = {
  id: LEGACY, label: "旧笔记",
  list: async () => ({ entries: [], next: null }),
  read: async (_app, id, caller) => {
    const p = legacyRows.get(id);
    if (!p) throw new HttpError(404, "提议不存在");
    return { proposal: p, diff: [], actions: p.state === "pending" && caller.userId !== "carol" ? ["adopt", "reject"] : [],
      originView: null, ...(p.state === "pending" && { review: { askId: legacyAsk(id), version: p.version } }) };
  },
  decision: (_app, p) => p.to?.level === "space" ? { action: "space.manage", spaceId: p.to.spaceId } : null,
  validate: async () => {},
  preview: async () => [],
  adopt: async (_app, p, caller) => settleLegacy(p, "applied", caller.userId),
  reject: async (_app, p, caller) => settleLegacy(p, "rejected", caller.userId),
  summary: p => ({ text: p.title, link: null }),
};
registerProposalKind(fixture.id, legacy);

let known: readonly ModuleManifest[] = [];
const apps: Awaited<ReturnType<typeof testApp>>[] = [];
beforeEach(() => { blocked.clear(); failUndo.clear(); changeOnUndo.clear(); legacyRows.clear(); legacyDone.length = 0; });
afterEach(() => {
  runModuleSync(known, known);
  for (const app of apps.splice(0)) app.db.close();
});

async function setup() {
  const app = await testApp();
  apps.push(app);
  known = modules().filter(m => m.id !== fixture.id);
  runModuleSync([...known, fixture], [...known, fixture]);
  for (const [id, name] of [["alice", "小王"], ["bob", "小林"], ["carol", "小陈"], ["dave", "小周"], ["reader", "小李"]]) await createUser(app, { id, name });
  await createSpace(app, { id: "proj-a", name: "项目 A" });
  await createSpace(app, { id: "proj-b", name: "项目 B" });
  await addMember(app, "proj-a", "alice", "editor");
  await addMember(app, "proj-a", "bob", "manager");
  await addMember(app, "proj-a", "carol", "manager");
  await addMember(app, "proj-b", "dave", "manager");
  await addMember(app, "proj-a", "reader", "reader");
  return app;
}

const human = (userId: string) => ({ userId, runId: null });
const results = async (app: Awaited<ReturnType<typeof testApp>>, p: Proposal) => (await all(app.db, "select key from kv where key=?", `fixture-result:${p.ref.id}`)).length;
const notices = (app: Awaited<ReturnType<typeof testApp>>, userId: string) =>
  all<{ title: string; ask: string | null }>(app.db, "select title, json_extract(context,'$.askId') ask from notifications where user_id=? order by at", userId);

it("来源伪造：请求里的 userId / approvers / by 被忽略，人提和 Agent 提的身份都来自调用者", async () => {
  const app = await setup();
  const p = await submitProposal(app, human("alice"), { kind: KIND, input: { text: "退款口径", to: "proj-a", userId: "bob", approvers: ["dave"], by: "dave" } });
  expect(p).toMatchObject({ state: "pending", origin: { type: "human", userId: "alice", runId: null }, change: { text: "退款口径" },
    decision: { action: "space.manage", spaceId: "proj-a" } });
  expect(await readProposal(app.db, p.ref)).toMatchObject({ origin: { type: "human", userId: "alice", runId: null } });
  const ask = (await openProposalAsk(app, p.ref))!;
  expect(ask.policy.users.slice().sort()).toEqual(["bob", "carol"]);
  expect(await notices(app, "dave")).toEqual([]);
  expect(await notices(app, "bob")).toEqual([expect.objectContaining({ ask: ask.id })]);

  const byAgent = await submitProposal(app, { userId: "alice", runId: "run-fixture" }, { kind: KIND, input: { text: "发票口径", to: "proj-a", userId: "bob" } });
  expect(byAgent.origin).toEqual({ type: "agent", userId: "alice", runId: "run-fixture" });
  // dave 不在原名单里，传什么都不能决定。
  await expect(decideProposal(app, human("dave"), p.ref, { action: "adopt", version: p.version })).rejects.toMatchObject({ status: 404 });
});

it("跨空间列表：只能读项目 A 的人只看到 A 的成果，游标翻页不漏不重，也看不到别人待决定的提议", async () => {
  const app = await setup();
  const applied = (id: string, spaceId: string, at: string) => insertProposal(app.db, { ref: { kind: KIND, id },
    from: { level: "personal", userId: "alice", spaceId: personalSpaceId("alice") }, to: { level: "space", spaceId }, title: id,
    change: {}, origin: { type: "human", userId: "alice", runId: null }, evidence: { refs: [] }, state: "applied", nativeState: "applied",
    version: "v1", decision: { action: "space.manage", spaceId }, decided: { by: "bob", at }, expiresAt: null, undoUntil: null,
    resultRefs: [], createdAt: at });
  for (const [i, at] of ["2026-12-01T10:00:00.000Z", "2026-12-01T10:00:00.000Z", "2026-11-30T10:00:00.000Z"].entries()) {
    await applied(`a${i}`, "proj-a", at);
    await applied(`b${i}`, "proj-b", at);
  }
  await submitProposal(app, human("alice"), { kind: KIND, input: { text: "待定", to: "proj-a" } });
  const seen: string[] = [];
  const sizes: number[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 5; i++) {
    const page = await listVisibleProposals(app, human("reader"), { limit: 2, cursor });
    seen.push(...page.entries.map(p => p.ref.id));
    sizes.push(page.entries.length);
    if (!page.next) break;
    cursor = page.next;
  }
  expect(seen).toEqual(["a0", "a1", "a2"]);
  expect(sizes).toEqual([2, 1]);
  expect((await listVisibleProposals(app, human("dave"), { limit: 10 })).entries.map(p => p.ref.id)).toEqual(["b0", "b1", "b2"]);
  // 提议人看得到自己的全部，包括待决定的。
  expect((await listVisibleProposals(app, human("alice"), { limit: 10, state: "pending" })).entries).toHaveLength(1);
  await expect(readProposalDetail(app, human("reader"), { kind: KIND, id: "b0" })).rejects.toMatchObject({ status: 404 });
});

it("权限撤销和重新路由：失权的人答卡被拒，全部失权后同一条记录换版本、旧提问失效、新管理者收到新提问", async () => {
  const app = await setup();
  const p = await submitProposal(app, human("alice"), { kind: KIND, input: { text: "口径", to: "proj-a" } });
  const first = (await openProposalAsk(app, p.ref))!;
  await removeMember(app, "proj-a", "bob");
  await expect(answerAsk(app, first.id, { choice: 0, by: "bob" })).rejects.toMatchObject({ status: 403 });
  await expect(decideProposal(app, human("bob"), p.ref, { action: "adopt", version: p.version })).rejects.toMatchObject({ status: 404 });
  expect((await getAsk(app, first.id)).status).toBe("pending");
  // 还有 carol 在原名单里且有权：不重新路由。
  expect(await sweepProposals(app)).toMatchObject({ rerouted: 0 });

  await removeMember(app, "proj-a", "carol");
  await createUser(app, { id: "erin", name: "小吴" });
  await addMember(app, "proj-a", "erin", "manager");
  // 新管理者不会被偷偷加进旧卡。
  await expect(answerAsk(app, first.id, { choice: 0, by: "erin" })).rejects.toMatchObject({ status: 403 });
  expect(await sweepProposals(app)).toMatchObject({ rerouted: 1 });
  expect(await getAsk(app, first.id)).toMatchObject({ status: "cancelled" });
  const moved = (await readProposal(app.db, p.ref))!;
  expect(moved.state).toBe("pending");
  expect(moved.version).not.toBe(p.version);
  const second = (await openProposalAsk(app, p.ref))!;
  expect(second.id).not.toBe(first.id);
  expect(second.policy.users).toEqual(["erin"]);
  await expect(decideProposal(app, human("erin"), p.ref, { action: "adopt", version: p.version })).rejects.toBeInstanceOf(ProposalConflictError);
  const done = await decideProposal(app, human("erin"), p.ref, { action: "adopt", version: moved.version });
  expect(done).toMatchObject({ state: "applied", decided: { by: "erin" }, resultRefs: [`note:${p.ref.id}`] });
  expect(await getAsk(app, second.id)).toMatchObject({ status: "answered", answeredBy: "erin" });
  expect((await notices(app, "alice")).map(n => n.title)).toContain("你的提议已采纳：把笔记提到 proj-a");
});

it("版本 409：记录变了以后用旧 version 决定被拒，网页和卡片都一样，状态、内容和成果都不变", async () => {
  const app = await setup();
  const p = await submitProposal(app, human("alice"), { kind: KIND, input: { text: "口径", to: "proj-a" } });
  const ask = (await openProposalAsk(app, p.ref))!;
  await updateProposalState(app.db, p.ref, p.version, { state: "pending", to: { level: "space", spaceId: "proj-a" } });
  const before = await readProposal(app.db, p.ref);
  const stale = decideProposal(app, human("bob"), p.ref, { action: "adopt", version: p.version });
  await expect(stale).rejects.toBeInstanceOf(ProposalConflictError);
  await expect(stale).rejects.toMatchObject({ statusCode: 409 });
  await expect(answerAsk(app, ask.id, { choice: 0, by: "bob" })).rejects.toBeInstanceOf(ProposalConflictError);
  expect((await getAsk(app, ask.id)).status).toBe("pending");
  expect(await readProposal(app.db, p.ref)).toEqual(before);
  expect(await results(app, p)).toBe(0);
});

it("领域校验没过：网页和卡片同样被拒，原提问、版本和名单都留着，卡片不关、不重新路由；目标恢复后原卡照常采纳", async () => {
  const app = await setup();
  const closed: string[] = [];
  const off = addAskSink({ show: async () => false, closed: async (_app, a) => void closed.push(a.id) });
  try {
    const p = await submitProposal(app, human("alice"), { kind: KIND, input: { text: "口径", to: "proj-a" } });
    const ask = (await openProposalAsk(app, p.ref))!;
    // 来源或目标变了，记录本身的 version 没变。
    blocked.add(p.ref.id);
    await expect(decideProposal(app, human("bob"), p.ref, { action: "adopt", version: p.version })).rejects.toThrow(/目标已经变了/);
    await expect(answerAsk(app, ask.id, { choice: 0, by: "bob", deferEffects: true })).rejects.toThrow(/目标已经变了/);
    await new Promise(r => setTimeout(r, 100));
    expect(await getAsk(app, ask.id)).toMatchObject({ status: "pending", answeredBy: null });
    expect(closed).not.toContain(ask.id);
    expect(await openProposalAsk(app, p.ref)).toEqual(ask);
    expect(await readProposal(app.db, p.ref)).toEqual(p);
    expect(await results(app, p)).toBe(0);
    expect(await sweepProposals(app)).toMatchObject({ rerouted: 0 });
    expect(await openProposalAsk(app, p.ref)).toEqual(ask);

    blocked.delete(p.ref.id);
    await answerAsk(app, ask.id, { choice: 0, by: "carol" });
    expect(await readProposal(app.db, p.ref)).toMatchObject({ state: "applied", decided: { by: "carol" } });
    expect(await getAsk(app, ask.id)).toMatchObject({ status: "answered", result: "已采纳，已通知提议人" });
    expect(closed).toContain(ask.id);
    expect(await results(app, p)).toBe(1);
  } finally { off(); }
});

it("放弃草稿仅限主人和当前版本，未选目标的收掉，已有目标的保留撤回记录", async () => {
  const app = await setup();
  const draft = await recordDiscovery(app, { kind: KIND, input: { text: "还没选目标", to: null }, ownerId: "alice" });
  const kept = await recordDiscovery(app, { kind: KIND, input: { text: "有目标的草稿", to: "proj-a" }, ownerId: "alice" });
  const withdraw = (p: Proposal, userId = "alice", version = p.version) =>
    decideProposal(app, human(userId), p.ref, { action: "withdraw", version });
  expect((await readProposalDetail(app, human("alice"), draft.ref)).actions).toEqual(["withdraw"]);
  await expect(withdraw(draft, "bob")).rejects.toMatchObject({ status: 404 });
  await expect(withdraw(draft, "alice", "old")).rejects.toBeInstanceOf(ProposalConflictError);
  expect(await readProposal(app.db, draft.ref)).toEqual(draft);
  expect(await withdraw(draft)).toMatchObject({ ref: draft.ref, state: "withdrawn", to: null, expiresAt: null });
  expect(await readProposal(app.db, draft.ref)).toBeUndefined();
  await expect(withdraw(draft)).rejects.toMatchObject({ status: 404 });
  const withdrawn = await withdraw(kept);
  expect(withdrawn).toMatchObject({ state: "withdrawn", to: kept.to });
  expect(await readProposal(app.db, kept.ref)).toEqual(withdrawn);
  expect(await notices(app, "bob")).toEqual([]);
});

it("没选目标的草稿到期：记录收掉，不报错；主人的列表里不再有它，别的记录不受影响", async () => {
  const app = await setup();
  const kept = await recordDiscovery(app, { kind: KIND, input: { text: "有目标的草稿", to: "proj-a" }, ownerId: "alice" });
  const bare = await recordDiscovery(app, { kind: KIND, input: { text: "还没选目标", to: null }, ownerId: "alice" });
  expect(await readProposal(app.db, bare.ref)).toMatchObject({ state: "draft", to: null });
  expect(await sweepProposals(app, Date.now() + 30 * 86400_000)).toMatchObject({ folded: 2 });
  expect(await readProposal(app.db, bare.ref)).toBeUndefined();
  expect((await readProposal(app.db, kept.ref))!.state).toBe("expired");
  expect((await listVisibleProposals(app, human("alice"), { limit: 10, state: "draft" })).entries).toEqual([]);
  // 再清扫一遍没有东西可收。
  expect(await sweepProposals(app, Date.now() + 31 * 86400_000)).toMatchObject({ folded: 0 });
});

it("两人抢答：只有一个生效，另一个得到“已经处理过了”", async () => {
  const app = await setup();
  const p = await submitProposal(app, human("alice"), { kind: KIND, input: { text: "口径", to: "proj-a" } });
  const outcomes = await Promise.allSettled([
    decideProposal(app, human("bob"), p.ref, { action: "adopt", version: p.version }),
    decideProposal(app, human("carol"), p.ref, { action: "reject", version: p.version, note: "再看看" }),
  ]);
  expect(outcomes.filter(o => o.status === "fulfilled")).toHaveLength(1);
  const lost = outcomes.find(o => o.status === "rejected") as PromiseRejectedResult;
  expect(lost.reason).toMatchObject({ status: 409, message: "这条提议已经处理过了" });
  const after = (await readProposal(app.db, p.ref))!;
  expect(["applied", "rejected"]).toContain(after.state);
  expect(await results(app, p)).toBe(after.state === "applied" ? 1 : 0);
  await expect(decideProposal(app, human("carol"), p.ref, { action: "reject", version: after.version })).rejects.toMatchObject({ status: 409 });
});

it("停用种类：列表里没有它的记录，决定和答卡都返回已停用；重新启用后原记录恢复可见、可决定", async () => {
  const app = await setup();
  const p = await submitProposal(app, human("alice"), { kind: KIND, input: { text: "口径", to: "proj-a" } });
  const ask = (await openProposalAsk(app, p.ref))!;
  runModuleSync([...known, fixture], known);
  expect((await listVisibleProposals(app, human("alice"), { limit: 10 })).entries).toEqual([]);
  await expect(decideProposal(app, human("bob"), p.ref, { action: "adopt", version: p.version })).rejects.toThrow(/已停用/);
  await expect(answerAsk(app, ask.id, { choice: 0, by: "bob" })).rejects.toThrow(/已停用/);
  expect((await getAsk(app, ask.id)).status).toBe("pending");
  // 停用期间不过期、不重新路由。
  expect(await sweepProposals(app, Date.now() + 30 * 86400_000)).toEqual({ rerouted: 0, reminded: 0, expired: 0, folded: 0 });

  runModuleSync([...known, fixture], [...known, fixture]);
  expect((await listVisibleProposals(app, human("alice"), { limit: 10 })).entries.map(e => e.ref.id)).toEqual([p.ref.id]);
  const detail = await readProposalDetail(app, human("bob"), p.ref);
  expect(detail).toMatchObject({ diff: [{ label: "正文", after: "口径" }], actions: ["adopt", "reject"], review: { askId: ask.id, version: p.version } });
  await answerAsk(app, ask.id, { choice: 0, by: "bob" });
  expect(await readProposal(app.db, p.ref)).toMatchObject({ state: "applied", decided: { by: "bob" } });
  expect((await getAsk(app, ask.id)).result).toBe("已采纳，已通知提议人");
});

it("draft：宿主发现的只给资源主人看，主人提交后目标管理者才收到提问；没有管理者时留在草稿并告诉主人", async () => {
  const app = await setup();
  const draft = await recordDiscovery(app, { kind: KIND, input: { text: "常用做法", to: "proj-a" }, ownerId: "alice" });
  expect(draft).toMatchObject({ state: "draft", origin: { type: "host", userId: "alice" }, decision: null });
  expect((await listVisibleProposals(app, human("bob"), { limit: 10 })).entries).toEqual([]);
  await expect(readProposalDetail(app, human("bob"), draft.ref)).rejects.toMatchObject({ status: 404 });
  await expect(submitDraft(app, human("bob"), draft.ref, { version: draft.version })).rejects.toMatchObject({ status: 404 });
  expect(await openProposalAsk(app, draft.ref)).toBeUndefined();
  expect(await notices(app, "bob")).toEqual([]);
  expect((await listVisibleProposals(app, human("alice"), { limit: 10 })).entries.map(e => e.state)).toEqual(["draft"]);

  // 目标空间不存在，找不到决定人：仍是草稿，提议人得到说明。
  const stuck = await submitDraft(app, human("alice"), draft.ref, { version: draft.version, to: { level: "space", spaceId: "ghost" } });
  expect(stuck.state).toBe("draft");
  expect((await notices(app, "alice")).map(n => n.title)).toContain("目标暂时没有管理者，提议先留在草稿里");

  const pending = await submitDraft(app, human("alice"), draft.ref, { version: draft.version });
  expect(pending).toMatchObject({ state: "pending", decision: { action: "space.manage", spaceId: "proj-a" } });
  const ask = (await openProposalAsk(app, draft.ref))!;
  expect(ask.policy.users.slice().sort()).toEqual(["bob", "carol"]);
  expect(await notices(app, "bob")).toEqual([expect.objectContaining({ ask: ask.id })]);

  // 提议人撤回：旧提问失效。
  const withdrawn = await decideProposal(app, human("alice"), draft.ref, { action: "withdraw", version: pending.version });
  expect(withdrawn.state).toBe("withdrawn");
  expect((await getAsk(app, ask.id)).status).toBe("cancelled");
});

it("过期：两天前提醒决定人，提醒后至少再留两天才过期；草稿到期只收起", async () => {
  const app = await setup();
  const p = await submitProposal(app, human("alice"), { kind: KIND, input: { text: "口径", to: "proj-a" } });
  const draft = await recordDiscovery(app, { kind: KIND, input: { text: "常用做法", to: "proj-a" }, ownerId: "alice" });
  const day = 86400_000, start = Date.now();
  expect(await sweepProposals(app, start + day)).toEqual({ rerouted: 0, reminded: 0, expired: 0, folded: 0 });
  // 离线很久才回来：已过期限也先提醒，不立刻过期。
  expect(await sweepProposals(app, start + 20 * day)).toMatchObject({ reminded: 1, expired: 0, folded: 1 });
  expect((await notices(app, "bob")).map(n => n.title)).toContain("笔记提议两天内过期");
  expect(await sweepProposals(app, start + 21 * day)).toMatchObject({ reminded: 0, expired: 0 });
  expect(await sweepProposals(app, start + 22.1 * day)).toMatchObject({ expired: 1 });
  expect((await readProposal(app.db, p.ref))!.state).toBe("expired");
  expect((await readProposal(app.db, draft.ref))!.state).toBe("expired");
  expect(await one(app.db, "select 1 from kv where key like 'proposals.reminded:%'")).toBeUndefined();
  expect((await notices(app, "alice")).map(n => n.title)).toContain("你的提议已过期：把笔记提到 proj-a");
});

it("DB 型撤销：成果和状态在同一事务里，撤销中途失败或记录被改了，两边一起回滚", async () => {
  const app = await setup();
  const p = await submitProposal(app, human("alice"), { kind: KIND, input: { text: "可撤销的口径", to: "proj-a" } });
  const adopted = await decideProposal(app, human("bob"), p.ref, { action: "adopt", version: p.version });
  expect(adopted).toMatchObject({ state: "applied", resultRefs: [`note:${p.ref.id}`], undoUntil: expect.any(String) });
  expect(await results(app, p)).toBe(1);

  failUndo.add(p.ref.id);
  await expect(decideProposal(app, human("bob"), p.ref, { action: "undo", version: adopted.version })).rejects.toThrow(/成果已被别人改过/);
  expect(await readProposal(app.db, p.ref)).toEqual(adopted);
  expect(await results(app, p)).toBe(1);

  failUndo.clear();
  changeOnUndo.add(p.ref.id);
  await expect(decideProposal(app, human("bob"), p.ref, { action: "undo", version: adopted.version })).rejects.toBeInstanceOf(ProposalConflictError);
  expect(await readProposal(app.db, p.ref)).toEqual(adopted);
  expect(await results(app, p)).toBe(1);

  changeOnUndo.clear();
  const undone = await decideProposal(app, human("bob"), p.ref, { action: "undo", version: adopted.version });
  expect(undone).toMatchObject({ state: "withdrawn", decided: { by: "bob" }, resultRefs: [], undoUntil: null });
  expect(await readProposal(app.db, p.ref)).toMatchObject({ state: "withdrawn", resultRefs: [] });
  expect(await results(app, p)).toBe(0);
  expect((await notices(app, "alice")).map(n => n.title)).toContain("你的提议已撤销：把笔记提到 proj-a");
});

it("撤销也按原名单：采纳后新加的管理者看不到撤销、调用被拒，原名单里仍有权的人可以在期限内撤销", async () => {
  const app = await setup();
  const p = await submitProposal(app, human("alice"), { kind: KIND, input: { text: "可撤销的口径", to: "proj-a" } });
  const adopted = await decideProposal(app, human("bob"), p.ref, { action: "adopt", version: p.version });
  await createUser(app, { id: "erin", name: "小吴" });
  await addMember(app, "proj-a", "erin", "manager");
  expect((await readProposalDetail(app, human("erin"), p.ref)).actions).toEqual([]);
  await expect(decideProposal(app, human("erin"), p.ref, { action: "undo", version: adopted.version })).rejects.toMatchObject({ status: 403 });
  // 原名单里已经失权的人也不行。
  await removeMember(app, "proj-a", "bob");
  expect((await readProposalDetail(app, human("bob"), p.ref)).actions).toEqual([]);
  await expect(decideProposal(app, human("bob"), p.ref, { action: "undo", version: adopted.version })).rejects.toMatchObject({ status: 403 });
  expect(await results(app, p)).toBe(1);

  expect((await readProposalDetail(app, human("carol"), p.ref)).actions).toEqual(["undo"]);
  const undone = await decideProposal(app, human("carol"), p.ref, { action: "undo", version: adopted.version });
  expect(undone).toMatchObject({ state: "withdrawn", decided: { by: "carol" } });
  expect(await results(app, p)).toBe(0);
  // 过了期限谁都不能撤销：409。
  const late = await submitProposal(app, human("alice"), { kind: KIND, input: { text: "可撤销的另一条", to: "proj-a" } });
  const lateAdopted = await decideProposal(app, human("carol"), late.ref, { action: "adopt", version: late.version });
  await updateProposalState(app.db, late.ref, lateAdopted.version, { state: "applied", undoUntil: new Date(Date.now() - 1000).toISOString() });
  const expired = (await readProposal(app.db, late.ref))!;
  await expect(decideProposal(app, human("carol"), late.ref, { action: "undo", version: expired.version })).rejects.toMatchObject({ status: 409 });
});

/** 直接写一条待决定的记录和它的提问（绕开逐条通知，造大量数据用）。 */
async function pendingNote(app: Awaited<ReturnType<typeof testApp>>, id: string, spaceId: string, createdAt: string, expiresAt: string | null = null, origin: Proposal["origin"] & { userId: string } = { type: "human", userId: "alice", runId: null }) {
  const decision = { action: "space.manage" as const, spaceId };
  const p = await insertProposal(app.db, { ref: { kind: KIND, id }, from: { level: "personal", userId: "alice", spaceId: personalSpaceId("alice") },
    to: { level: "space", spaceId }, title: id, change: { text: id }, origin,
    evidence: { refs: [] }, state: "pending", nativeState: "pending", version: randomUUID(), decision, decided: null,
    expiresAt, undoUntil: null, resultRefs: [], createdAt });
  await askDeciders(app, note, p, decision);
  return p;
}

it("待决定很多时翻页不漏：超过一批的候选里夹着已失权的，逐页读到全部仍有权的记录", async () => {
  const app = await setup();
  await createSpace(app, { id: "proj-c", name: "项目 C" });
  await addMember(app, "proj-c", "bob", "manager");
  await addMember(app, "proj-c", "carol", "manager");
  const start = Date.parse("2026-12-01T00:00:00.000Z");
  const expected: string[] = [];
  for (let i = 0; i < 668; i++) {
    const spaceId = i % 4 === 3 ? "proj-c" : "proj-a";
    const id = `n${String(i).padStart(4, "0")}`;
    await pendingNote(app, id, spaceId, new Date(start - i * 1000).toISOString());
    if (spaceId === "proj-a") expected.push(id);
  }
  // bob 在项目 C 失权：那些提问仍在他名下，但列表里不该有。
  await removeMember(app, "proj-c", "bob");
  const seen: string[] = [];
  let cursor: string | undefined, pages = 0;
  do {
    const page = await listVisibleProposals(app, human("bob"), { limit: 100, cursor });
    seen.push(...page.entries.map(p => p.ref.id));
    pages++;
    cursor = page.next ?? undefined;
  } while (cursor);
  expect(expected).toHaveLength(501);
  expect(seen).toEqual(expected);
  expect(pages).toBe(6);
  expect((await listVisibleProposals(app, human("carol"), { limit: 200, space: "proj-c" })).entries).toHaveLength(167);
});

it("攒了一批的第一次维护：每人只收一条提醒，一条都不当场过期；到期后提议人也只收一条，宿主提的和自己就能决定的不另说", async () => {
  const app = await setup();
  const day = 86400_000, at = Date.now();
  const old = (id: string, origin?: Proposal["origin"] & { userId: string }) => pendingNote(app, id, "proj-a", new Date(at - 40 * day).toISOString(), new Date(at - 26 * day).toISOString(), origin);
  for (let i = 0; i < 14; i++) await old(`旧提议 ${i}`);
  await old("管理者自己提的", { type: "human", userId: "bob", runId: null });
  await old("宿主提的", { type: "host", userId: "dave", runId: null });
  const told = (userId: string) => all<{ title: string; body: string; link: string }>(app.db, "select title,body,link from notifications where user_id=? order by at,id", userId);
  expect(await sweepProposals(app, at)).toEqual({ rerouted: 0, reminded: 16, expired: 0, folded: 0 });
  for (const id of ["bob", "carol"]) {
    expect(await told(id)).toEqual([expect.objectContaining({ title: "16 条提议两天内过期", link: "#/evolution" })]);
    expect((await told(id))[0].body).toContain("- 另有 4 条");
    expect((await told(id))[0].body.match(/^- 笔记：/gm)).toHaveLength(12);
  }
  // 提醒以后的两天里，原来的提问照常能答。
  const first = (await readProposal(app.db, { kind: KIND, id: "旧提议 0" }))!;
  expect(await sweepProposals(app, at + day)).toMatchObject({ reminded: 0, expired: 0 });
  expect((await decideProposal(app, human("bob"), first.ref, { action: "adopt", version: first.version })).state).toBe("applied");
  expect(await sweepProposals(app, at + 2.1 * day)).toMatchObject({ reminded: 0, expired: 15 });
  expect((await told("alice")).map(n => n.title)).toEqual(["你的提议已采纳：旧提议 0", "你有 13 条提议已过期"]);
  expect(await told("bob")).toHaveLength(1);
  expect(await told("dave")).toEqual([]);
});

it("不通知就提的种类，到期也不提醒，照样留两天再过期", async () => {
  const app = await setup();
  const day = 86400_000, at = Date.now();
  note.quiet = true;
  try {
    await pendingNote(app, "安静的", "proj-a", new Date(at - 13 * day).toISOString(), new Date(at + day).toISOString());
    expect(await sweepProposals(app, at)).toMatchObject({ reminded: 1, expired: 0 });
    expect(await notices(app, "bob")).toEqual([]);
    expect(await sweepProposals(app, at + 1.5 * day)).toMatchObject({ expired: 0 });
    expect(await sweepProposals(app, at + 2.1 * day)).toMatchObject({ expired: 1 });
  } finally { delete note.quiet; }
});

it("维护分批续扫：同一种类超过一批的待决定记录，连续几次维护后每一条都提醒到", async () => {
  const app = await setup();
  const day = 86400_000, at = Date.now();
  const ids: string[] = [];
  for (let i = 0; i < 201; i++) {
    const id = `s${String(i).padStart(4, "0")}`;
    await pendingNote(app, id, "proj-a", new Date(at - day - i * 1000).toISOString(), new Date(at + day).toISOString());
    ids.push(id);
  }
  const reminded = async () => (await all<{ key: string }>(app.db, "select key from kv where key like 'proposals.reminded:%'")).length;
  expect(await sweepProposals(app, at)).toMatchObject({ reminded: 200 });
  expect(await one(app.db, "select 1 from kv where key=?", `proposals.reminded:${KIND}/${ids[200]}`)).toBeUndefined();
  // 第二次接着上一批往后，最旧的一条也提醒到；一轮扫完从头开始。
  expect(await sweepProposals(app, at)).toMatchObject({ reminded: 1 });
  expect(await reminded()).toBe(201);
  expect(await one(app.db, "select 1 from kv where key like 'proposals.sweep:%'")).toBeUndefined();
  expect(await sweepProposals(app, at)).toMatchObject({ reminded: 0, expired: 0 });
  // 两天后两次维护把它们全部收起。
  const later = at + 2.1 * day;
  expect((await sweepProposals(app, later)).expired + (await sweepProposals(app, later)).expired).toBe(201);
  expect(await all(app.db, "select id from proposals where state='expired'")).toHaveLength(201);
});

it("原表种类：详情给出的提问凭据交给通用决定入口照样有效，名单和通知仍归它自己的执行器", async () => {
  const app = await setup();
  const p: Proposal = { ref: { kind: LEGACY, id: "old-1" }, from: { level: "personal", userId: "alice", spaceId: personalSpaceId("alice") },
    to: { level: "space", spaceId: "proj-a" }, title: "旧的笔记提议", change: {}, origin: { type: "human", userId: "alice", runId: null },
    evidence: { refs: [] }, state: "pending", nativeState: "pending", version: "v1", decision: { action: "space.manage", spaceId: "proj-a" }, decided: null,
    expiresAt: null, undoUntil: null, resultRefs: [], createdAt: "2026-12-01T10:00:00.000Z" };
  legacyRows.set("old-1", p);
  const detail = await readProposalDetail(app, human("bob"), p.ref);
  expect(detail).toMatchObject({ actions: ["adopt", "reject"], review: { askId: legacyAsk("old-1"), version: "v1" } });
  // 它自己的名单里没有小陈；小周不是项目 A 的管理者，种类给出的决定权把他挡掉。
  expect((await readProposalDetail(app, human("carol"), p.ref)).actions).toEqual([]);
  expect((await readProposalDetail(app, human("dave"), p.ref)).actions).toEqual([]);
  await expect(decideProposal(app, human("dave"), p.ref, { action: "adopt", version: "v1", askId: legacyAsk("old-1") })).rejects.toMatchObject({ status: 403 });
  await expect(decideProposal(app, human("bob"), p.ref, { action: "adopt", version: "v1", askId: "legacy-ask:other" })).rejects.toMatchObject({ status: 409 });
  await expect(decideProposal(app, human("bob"), p.ref, { action: "adopt", version: "v0", askId: legacyAsk("old-1") })).rejects.toBeInstanceOf(ProposalConflictError);
  expect(legacyDone).toEqual([]);

  const done = await decideProposal(app, human("bob"), p.ref, { action: "adopt", version: detail.proposal.version, askId: detail.review!.askId });
  expect(done).toMatchObject({ state: "applied", decided: { by: "bob" } });
  expect(legacyDone).toEqual([{ action: "applied", by: "bob" }]);
  // 内核不替它建提问、不另发结果通知。
  expect(await openProposalAsk(app, p.ref)).toBeUndefined();
  expect(await notices(app, "alice")).toEqual([]);
  await expect(decideProposal(app, human("bob"), p.ref, { action: "reject", version: done.version })).rejects.toMatchObject({ status: 409, message: "这条提议已经处理过了" });
});

it("没人接替时退回草稿：同一轮维护不把它收起，给主人新的草稿期限，有了管理者还能提交", async () => {
  const app = await setup();
  await createSpace(app, { id: "proj-d", name: "项目 D" });
  await addMember(app, "proj-d", "dave", "manager");
  const p = await submitProposal(app, human("alice"), { kind: KIND, input: { text: "口径", to: "proj-d" } });
  // 目标空间被删掉：原决定人失权，也找不到任何接替的人。
  await run(app.db, "delete from space_members where space_id=?", "proj-d");
  await run(app.db, "delete from spaces where id=?", "proj-d");
  // 离线很久才维护：原来的期限早已过了。
  const at = Date.now() + 20 * 86400_000;
  expect(await sweepProposals(app, at)).toMatchObject({ rerouted: 1, folded: 0 });
  const draft = (await readProposal(app.db, p.ref))!;
  expect(draft).toMatchObject({ state: "draft", decision: null });
  expect(Date.parse(draft.expiresAt!)).toBeGreaterThan(at);
  expect((await notices(app, "alice")).map(n => n.title)).toContain("目标暂时没有管理者，提议先留在草稿里");
  expect(await sweepProposals(app, at)).toMatchObject({ folded: 0 });

  await createSpace(app, { id: "proj-d", name: "项目 D" });
  await addMember(app, "proj-d", "dave", "manager");
  const pending = await submitDraft(app, human("alice"), p.ref, { version: draft.version });
  expect(pending).toMatchObject({ state: "pending", decision: { action: "space.manage", spaceId: "proj-d" } });
  expect((await openProposalAsk(app, p.ref))!.policy.users).toEqual(["dave"]);
});
