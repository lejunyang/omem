import { afterEach, expect, it } from "vitest";
import { testApp } from "../../../helpers.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, removeMember } from "../../../../src/core/users.ts";
import { setAssist } from "../../../../src/kernel/identity/member-assist.ts";
import { answerAsk, createAsk, getAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { applyProposal, rejectProposal } from "../../../../src/context/profiles/proposals/apply.ts";
import { savePersonalSkill } from "../../../../src/context/skills/personal-skills.ts";
import { proposeShare } from "../../../../src/context/skills/skill-share.ts";
import { proposalDetailLink } from "../../../../src/context/skills/share/review.ts";
import { findSkill, saveSkill } from "../../../../src/kernel/agent/prompt/specs.ts";

type TestApp = Awaited<ReturnType<typeof testApp>>;
const apps: TestApp[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });

const skill = { name: "weekly", description: "整理周报", body: "只写自己的计划", files: { "references/steps.md": "按项目汇总" } };

async function setup() {
  const app = await testApp(); apps.push(app);
  await createUser(app, { id: "wang", name: "小王", role: "member" });
  await createUser(app, { id: "lin", name: "小林", role: "member" });
  await createUser(app, { id: "zhou", name: "小周", role: "member" });
  await createSpace(app, { id: "project-a", name: "项目 A" });
  await addMember(app, "project-a", "wang", "editor");
  await addMember(app, "project-a", "lin", "manager");
  await addMember(app, "project-a", "zhou", "editor");
  await setAssist(app, { defaults: { skills: true } });
  savePersonalSkill(app, "wang", skill, "user");
  const offer = async (body = "团队版：先列进度，再列风险") => (await proposeShare(app, "wang", { source: "weekly", to: "project-a", body }, null)).id!;
  const card = async () => (await listAsks(app, { userId: "lin", status: "pending" })).find(a => a.handler === "skill-share")!;
  const tables = async () => ({ asks: await all(app.db, "select * from asks order by id"), proposals: await all(app.db, "select * from profile_proposals order by id") });
  return { app, offer, card, tables };
}

async function serve(app: TestApp) {
  const server = await startServer(app, { port: 0, quiet: true });
  const headers = async (user: string) => ({ authorization: "Bearer " + await createApiToken(app, user) });
  const get = async (user: string, url: string) => server.inject({ url, headers: await headers(user) });
  const post = async (user: string, url: string, payload: Record<string, unknown>) => server.inject({ method: "POST", url, headers: await headers(user), payload });
  const mapping = (user: string, askId: string) => get(user, `/api/skills/share-asks/${encodeURIComponent(askId)}/proposal`);
  return { server, get, post, mapping };
}

it("名单里有决定权的人拿到原 ref/ask/version，用它打开统一详情；映射不写任何表", async () => {
  const { app, offer, card, tables } = await setup();
  const { server, get, mapping } = await serve(app);
  try {
    const id = await offer(), ask = await card(), before = await tables();
    const mapped = await mapping("lin", ask.id);
    expect(mapped.statusCode, mapped.body).toBe(200);
    const body = mapped.json<{ ref: { kind: string; id: string }; askId: string; version: string }>();
    expect(body).toMatchObject({ ref: { kind: "skill.share", id }, askId: ask.id });
    const detail = await get("lin", `/api/proposals/skill.share/${id}?ask=${encodeURIComponent(body.askId)}&version=${encodeURIComponent(body.version)}`);
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json()).toMatchObject({ proposal: { ref: body.ref, version: body.version }, review: { askId: ask.id }, actions: ["adopt", "reject"] });
    // The card's own version is the question's; it is not what the link carries.
    const cardVersion = detail.json().review.version as string;
    expect(cardVersion).not.toBe(body.version);
    expect((await get("lin", `/api/proposals/skill.share/${id}?ask=${ask.id}&version=${encodeURIComponent(cardVersion)}`)).statusCode).toBe(409);
    expect((await get("lin", `/api/proposals/skill.share/${id}?ask=other&version=${encodeURIComponent(body.version)}`)).statusCode).toBe(409);
    expect(await tables()).toEqual(before);
  } finally { await server.close(); }
});

it("不在名单里、被撤掉管理权或后来才成为管理者的人 403；不是技能分享的提问 404", async () => {
  const { app, offer, card, tables } = await setup();
  const { server, mapping } = await serve(app);
  try {
    await offer();
    const ask = await card();
    const other = await createAsk(app, { runId: null, userId: "lin", question: "要不要继续？", options: [{ label: "继续" }] });
    const before = await tables();
    expect((await mapping("zhou", ask.id)).statusCode).toBe(403);
    expect((await mapping("wang", ask.id)).statusCode).toBe(403);
    await addMember(app, "project-a", "zhou", "manager");
    expect((await mapping("zhou", ask.id)).statusCode).toBe(403);
    await removeMember(app, "project-a", "lin");
    expect((await mapping("lin", ask.id)).statusCode).toBe(403);
    await addMember(app, "project-a", "lin", "editor");
    expect((await mapping("lin", ask.id)).statusCode).toBe(403);
    expect((await mapping("lin", other.id)).statusCode).toBe(404);
    expect((await mapping("lin", "ask-missing")).statusCode).toBe(404);
    expect(await tables()).toEqual(before);
  } finally { await server.close(); }
});

it("重提、已采纳、已拒绝和内容版本变化后旧卡 409，不换新凭据也不建提问", async () => {
  const first = await setup();
  const http = await serve(first.app);
  try {
    const id = await first.offer(), old = await first.card();
    expect(await first.offer("团队版：改成先说结论")).toBe(id);
    const latest = await first.card();
    expect(latest.id).not.toBe(old.id);
    const before = await first.tables();
    expect((await http.mapping("lin", old.id)).statusCode).toBe(409);
    expect((await http.mapping("lin", latest.id)).statusCode).toBe(200);
    expect(await first.tables()).toEqual(before);
    // The person edits an attachment of their own copy without offering again: adoption would fail, so the card does too.
    savePersonalSkill(first.app, "wang", { ...skill, files: { "references/steps.md": "新版附件" } }, "user");
    const edited = await first.tables();
    expect((await http.mapping("lin", latest.id)).statusCode).toBe(409);
    expect(await first.tables()).toEqual(edited);
    savePersonalSkill(first.app, "wang", skill, "user");
    expect((await http.mapping("lin", latest.id)).statusCode).toBe(200);
    // The offered text changes under the open question: its saved version no longer matches.
    const row = (await one<{ body: string }>(first.app.db, "select body from profile_proposals where id=?", id))!;
    await run(first.app.db, "update profile_proposals set body=? where id=?",
      JSON.stringify({ ...JSON.parse(row.body), references: { "references/steps.md": "改过的附件" } }), id);
    expect((await http.mapping("lin", latest.id)).statusCode).toBe(409);
  } finally { await http.server.close(); }
  for (const settle of [applyProposal, rejectProposal]) {
    const { app, offer, card, tables } = await setup();
    const { server, mapping } = await serve(app);
    try {
      const id = await offer(), ask = await card();
      await settle(app, id, "lin");
      const before = await tables();
      expect((await mapping("lin", ask.id)).statusCode).toBe(409);
      expect(await tables()).toEqual(before);
    } finally { await server.close(); }
  }
});

it("用映射拿到的 ask 和 version 走统一决定接口采纳，结果和从旧卡采纳一样", async () => {
  const results = [];
  for (const via of ["mapping", "card"] as const) {
    const { app, offer, card } = await setup();
    const { server, post, mapping } = await serve(app);
    try {
      const id = await offer(), ask = await card();
      if (via === "mapping") {
        const { ref, askId, version } = (await mapping("lin", ask.id)).json();
        const decided = await post("lin", `/api/proposals/${ref.kind}/${ref.id}/decide`, { version, askId, action: "adopt", note: "" });
        expect(decided.statusCode, decided.body).toBe(200);
        expect(decided.json()).toMatchObject({ ref: { kind: "skill.share", id }, state: "applied", decided: { by: "lin" } });
      } else {
        await answerAsk(app, ask.id, { by: "lin", choice: 0 });
      }
      expect((await getAsk(app, ask.id)).status).not.toBe("pending");
      results.push({
        records: (await all(app.db, "select id from profile_proposals where kind='share'")).length,
        state: await one(app.db, "select status,resolved_by from profile_proposals where id=?", id),
        notices: await all(app.db, "select user_id from notifications where title like '%被采纳了%'"),
      });
    } finally { await server.close(); }
  }
  expect(results[0]).toEqual({ records: 1, state: { status: "applied", resolved_by: "lin" }, notices: [{ user_id: "wang" }] });
  expect(results[1]).toEqual(results[0]);
});

it("改名分享后团队里出现和个人源同名的技能：映射照旧给凭据，统一决定和旧卡一样能采纳", async () => {
  const results = [];
  for (const via of ["mapping", "card"] as const) {
    const { app, card, tables } = await setup();
    const { server, get, post, mapping } = await serve(app);
    try {
      const id = (await proposeShare(app, "wang", { source: "weekly", name: "weekly-team", to: "project-a" }, null)).id!;
      const ask = await card();
      // While the card waits, the team gains a skill under the source's name; the offered name stays free.
      await saveSkill(app, { name: "weekly", description: "团队周报", body: "团队的周报做法" }, "user");
      if (via === "mapping") {
        const before = await tables();
        const mapped = await mapping("lin", ask.id);
        expect(mapped.statusCode, mapped.body).toBe(200);
        const { ref, askId, version } = mapped.json();
        expect(await tables()).toEqual(before);
        const detail = await get("lin", `/api/proposals/${ref.kind}/${ref.id}?ask=${encodeURIComponent(askId)}&version=${encodeURIComponent(version)}`);
        expect(detail.statusCode, detail.body).toBe(200);
        expect(detail.json()).toMatchObject({ proposal: { ref: { kind: "skill.share", id }, version }, review: { askId: ask.id } });
        const decided = await post("lin", `/api/proposals/${ref.kind}/${ref.id}/decide`, { version, askId, action: "adopt", note: "" });
        expect(decided.statusCode, decided.body).toBe(200);
      } else {
        await answerAsk(app, ask.id, { by: "lin", choice: 0 });
      }
      results.push({
        state: await one(app.db, "select status,resolved_by from profile_proposals where id=?", id),
        team: findSkill(app, "weekly-team")?.description,
        notices: await all(app.db, "select user_id from notifications where title like '%被采纳了%'"),
      });
    } finally { await server.close(); }
  }
  expect(results[0]).toEqual({ state: { status: "applied", resolved_by: "lin" }, team: "整理周报", notices: [{ user_id: "wang" }] });
  expect(results[1]).toEqual(results[0]);
});

it("先停用再提给团队：映射照旧给凭据，统一决定和旧卡一样能采纳；提交后再改状态则 409", async () => {
  const results = [];
  for (const via of ["mapping", "card"] as const) {
    const { app, card, tables } = await setup();
    const { server, get, post, mapping } = await serve(app);
    try {
      const put = async (status: string) => server.inject({ method: "PUT", url: "/api/my/skills/weekly/status", headers: { authorization: "Bearer " + await createApiToken(app, "wang") }, payload: { status } });
      expect((await put("draft")).statusCode).toBe(200);
      const offered = await post("wang", "/api/my/skills/weekly/share", { to: "project-a" });
      expect(offered.statusCode, offered.body).toBe(200);
      const id = offered.json().id as string, ask = await card();
      if (via === "mapping") {
        // Re-enabling after the offer changes the entry, so the version no longer matches; back to draft it does again.
        expect((await put("active")).statusCode).toBe(200);
        expect((await mapping("lin", ask.id)).statusCode).toBe(409);
        expect((await put("draft")).statusCode).toBe(200);
        const before = await tables();
        const mapped = await mapping("lin", ask.id);
        expect(mapped.statusCode, mapped.body).toBe(200);
        const { ref, askId, version } = mapped.json();
        expect(await tables()).toEqual(before);
        const detail = await get("lin", `/api/proposals/${ref.kind}/${ref.id}?ask=${encodeURIComponent(askId)}&version=${encodeURIComponent(version)}`);
        expect(detail.statusCode, detail.body).toBe(200);
        expect(detail.json()).toMatchObject({ proposal: { ref: { kind: "skill.share", id }, version }, review: { askId: ask.id } });
        const decided = await post("lin", `/api/proposals/${ref.kind}/${ref.id}/decide`, { version, askId, action: "adopt", note: "" });
        expect(decided.statusCode, decided.body).toBe(200);
      } else {
        await answerAsk(app, ask.id, { by: "lin", choice: 0 });
      }
      results.push({
        records: (await all(app.db, "select id from profile_proposals where kind='share'")).length,
        state: await one(app.db, "select status,resolved_by from profile_proposals where id=?", id),
        team: findSkill(app, "weekly")?.description,
        notices: await all(app.db, "select user_id from notifications where title like '%被采纳了%'"),
      });
    } finally { await server.close(); }
  }
  expect(results[0]).toEqual({ records: 1, state: { status: "applied", resolved_by: "lin" }, team: "整理周报", notices: [{ user_id: "wang" }] });
  expect(results[1]).toEqual(results[0]);
});

it("统一详情链接的每个参数分别编码", () => {
  const link = proposalDetailLink({ kind: "skill.share", id: "p:1&x" }, "ask:周报&2", "v=1&中文");
  expect(link).toBe(`#/evolution?proposal=${encodeURIComponent("skill.share:p:1&x")}&ask=${encodeURIComponent("ask:周报&2")}&version=${encodeURIComponent("v=1&中文")}`);
  const params = new URLSearchParams(link.slice(link.indexOf("?") + 1));
  expect(Object.fromEntries(params)).toEqual({ proposal: "skill.share:p:1&x", ask: "ask:周报&2", version: "v=1&中文" });
});
