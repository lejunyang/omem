import { seqMap } from "../../../src/core/seq.ts";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { startServer } from "../../../src/app/http/server.ts";
import { createApiToken } from "../../../src/core/users.ts";
import { answerAsk, getAsk } from "../../../src/kernel/asks/asks.ts";
import { openProposalAsk } from "../../../src/kernel/proposals/asks.ts";
import { insertProposal, readProposal, updateProposalState } from "../../../src/kernel/proposals/repository.ts";
import { submitProposal } from "../../../src/kernel/proposals/service.ts";
import type { Proposal, ProposalDetail, ProposalPage } from "../../../src/kernel/proposals/types.ts";
import { testApp } from "../../helpers.ts";
import { fixtureKind, promotionInput, proposalUsers } from "./fixtures.ts";

const kind = fixtureKind("http.note");
const app = await testApp();
await proposalUsers(app);
const tokens = Object.fromEntries(await seqMap(["author", "manager", "reader", "stranger"], async id => [id, await createApiToken(app, id)]));
let server: FastifyInstance;
beforeAll(async () => { server = await startServer(app, { port: 0, quiet: true }); });
afterAll(async () => { await server?.close(); app.db.close(); });
const request = (user: string, url: string, payload?: Record<string, unknown>) => server.inject({ method: payload === undefined ? "GET" : "POST",
  url, headers: { authorization: `Bearer ${tokens[user]}` }, ...(payload === undefined ? {} : { payload }) });
const url = (p: Proposal) => `/api/proposals/${p.ref.kind}/${p.ref.id}`;
async function propose(text = "笔记") {
  const response = await request("author", "/api/proposals", { kind: kind.id, input: promotionInput(text) });
  expect(response.statusCode).toBe(200);
  return response.json<Proposal>();
}

it("种类只给公开能力；伪造来源和名单被忽略，决定者来自目标空间", async () => {
  const kinds = (await request("reader", "/api/proposal-kinds")).json();
  expect(kinds).toContainEqual({ id: kind.id, label: kind.label, promotions: kind.promotions, librarySpace: kind.librarySpace === true, actions: ["create"] });
  const forged = { userId: "manager", from: { userId: "stranger" }, approvers: ["stranger"], origin: { userId: "stranger" } };
  const response = await request("author", "/api/proposals", { kind: kind.id, input: { ...promotionInput(), ...forged }, ...forged });
  expect(response.statusCode).toBe(200);
  const p = response.json<Proposal>();
  expect(p.origin).toEqual({ type: "human", userId: "author", runId: null });
  expect(p.from).toMatchObject({ userId: "author" });
  expect((await openProposalAsk(app, p.ref))!.policy.users).toEqual(["manager"]);
  expect((await request("author", "/api/proposals", { kind: kind.id, input: { ...promotionInput(), content: { text: 42 } } })).statusCode).toBe(400);
});

it("同一个人的接口和卡片决定结果一致；无权的人两路均拒绝且保持待答", async () => {
  for (const action of ["adopt", "reject"] as const) {
    const viaHttp = await propose(), viaCard = await propose();
    const denied = await request("reader", `${url(viaHttp)}/decide`, { version: viaHttp.version, action, userId: "manager" });
    expect(denied.statusCode).toBe(404);
    const ask = (await openProposalAsk(app, viaCard.ref))!;
    await expect(answerAsk(app, ask.id, { by: "reader", choice: action === "adopt" ? 0 : 1 })).rejects.toMatchObject({ status: 403 });
    expect((await getAsk(app, ask.id)).status).toBe("pending");
    const result = await request("manager", `${url(viaHttp)}/decide`, { version: viaHttp.version, action, note: "已核对" });
    expect(result.statusCode).toBe(200);
    await answerAsk(app, ask.id, { by: "manager", choice: action === "adopt" ? 0 : 1, text: "已核对" });
    expect(result.json()).toMatchObject({ state: (await readProposal(app.db, viaCard.ref))!.state, decided: { by: "manager" } });
  }
});

it("通知入口锁定 ask 和 version，旧版本的所有动作返回409", async () => {
  const p = await propose(), ask = (await openProposalAsk(app, p.ref))!;
  expect((await request("manager", `${url(p)}?ask=${ask.id}&version=${p.version}`)).statusCode).toBe(200);
  expect((await request("manager", `${url(p)}?ask=old`)).statusCode).toBe(409);
  expect((await request("manager", `${url(p)}?version=old`)).statusCode).toBe(409);
  await updateProposalState(app.db, p.ref, p.version, { state: "pending" });
  for (const action of ["decide", "withdraw", "undo", "submit"]) {
    expect((await request("author", `${url(p)}/${action}`, { version: p.version, action: "adopt" })).statusCode).toBe(409);
  }
  expect((await request("author", `${url(p)}?ask=${ask.id}&version=${p.version}`)).statusCode).toBe(409);
});

it("草稿由来源主人提交，同一条记录支持撤回和限期撤销", async () => {
  const draft = await submitProposal(app, { userId: "author", runId: null },
    { kind: kind.id, input: { ...promotionInput(), content: { text: "草稿", draft: true } } });
  const submitted = await request("author", `${url(draft)}/submit`, { version: draft.version });
  expect(submitted.statusCode).toBe(200);
  const pending = submitted.json<Proposal>();
  expect(pending).toMatchObject({ ref: draft.ref, state: "pending" });
  expect((await request("author", `${url(pending)}/withdraw`, { version: pending.version })).json()).toMatchObject({ state: "withdrawn" });
  const p = await propose();
  const applied = (await request("manager", `${url(p)}/decide`, { version: p.version, action: "adopt" })).json<Proposal>();
  expect((await request("manager", `${url(applied)}/undo`, { version: applied.version })).json()).toMatchObject({ state: "withdrawn" });
});

it("可见范围先于LIMIT，同时间游标稳定，途中新增不干扰下一页", async () => {
  const template = await propose("分页样例");
  const expected: string[] = [];
  for (let i = 0; i < 8; i++) {
    const p = { ...template, ref: { kind: kind.id, id: `page-${i}` }, state: "applied" as const,
      to: { level: "space" as const, spaceId: i % 3 ? "team-a" : "team-b" }, createdAt: "2090-01-01T00:00:00.000Z" };
    await insertProposal(app.db, { ...p, origin: { ...p.origin, userId: "author" } });
    if (i % 3) expected.push(`${p.ref.kind}:${p.ref.id}`);
  }
  let cursor: string | undefined;
  const seen: string[] = [];
  do {
    const response = await request("reader", `/api/proposals?kind=${kind.id}&state=applied&limit=2${cursor ? `&cursor=${cursor}` : ""}`);
    expect(response.statusCode, response.body).toBe(200);
    const page = response.json<ProposalPage>();
    seen.push(...page.entries.map(p => `${p.ref.kind}:${p.ref.id}`));
    if (!cursor) await insertProposal(app.db, { ...template, ref: { kind: kind.id, id: "newer" }, state: "applied",
      createdAt: "2091-01-01T00:00:00.000Z", origin: { ...template.origin, userId: "author" } });
    cursor = page.next ?? undefined;
  } while (cursor);
  expect(seen.slice(0, expected.length)).toEqual(expected.sort());
  expect(new Set(seen).size).toBe(seen.length);
  expect(seen).not.toContain(`${kind.id}:newer`);
  const hidden = await request("reader", `/api/proposals?kind=${kind.id}&space=team-b&limit=1`);
  expect(hidden.json<ProposalPage>().entries).toEqual([]);
  const detail = (await request("manager", url(template))).json<ProposalDetail>();
  expect(detail.actions).toContain("adopt");
});
