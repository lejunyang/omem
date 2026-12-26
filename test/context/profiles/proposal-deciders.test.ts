import { seqMap } from "../../../src/core/seq.ts";
import { afterEach, expect, it, vi } from "vitest";
import { capabilityCatalog, PROFILE_PROPOSALS_DECIDE } from "../../../src/kernel/identity/capabilities.ts";
import { can, saveRole } from "../../../src/kernel/identity/permissions.ts";
import { createApiToken, createUser, updateUser } from "../../../src/core/users.ts";
import { createProposal } from "../../../src/context/profiles/proposals/store.ts";
import { profileProposalKind } from "../../../src/context/profiles/proposals/provider.ts";
import { decidesProfileChanges, profileDeciders } from "../../../src/context/profiles/proposals/deciders.ts";
import { expireProposals } from "../../../src/loops/improve/proposals/expiry.ts";
import { scheduleProfileReview } from "../../../src/context/profiles/profile-jobs.ts";
import { listNotifications } from "../../../src/kernel/asks/notify.ts";
import { readAgentSpec, saveAgentSpec } from "../../../src/kernel/agent/prompt/specs.ts";
import { remember } from "../../../src/context/memory/store.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { __testHandlers, createRun, type Run } from "../../../src/kernel/agent/run/runs.ts";
import { one, run } from "../../../src/core/db.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp } from "../../helpers.ts";

type Fixture = Awaited<ReturnType<typeof testApp>>;
const apps: Fixture[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) app.db.close();
  return new Promise<void>(resolve => setImmediate(resolve));
});

const ago = (days: number) => new Date(Date.now() - days * 86400_000).toISOString();
const DECIDERS = "profile-deciders";
/** The profile's text beyond the proposal, and its learning history: never in what a decider reads. */
const PRIVATE = { memory: "档案专属记忆：只给本人", skill: "复盘已经直接改好的技能正文", rejected: "本人否掉过的提示词" };

/**
 * 小王 decides through a custom role that lists the capability, 管理员 and 小赵 only have `agents.manage`; 小林 is an ordinary
 * member; 小周 has the custom role but is disabled; 访客 is the read-only preset with the capability granted by hand.
 */
async function setup(today = false) {
  const app = await testApp();
  apps.push(app);
  app.config.notify.today = { ...app.config.notify.today, enabled: today };
  await saveRole(app, { id: DECIDERS, name: "档案决定人", scope: "global", permissions: [PROFILE_PROPOSALS_DECIDE] });
  await createUser(app, { id: "xiaowang", name: "小王", role: DECIDERS });
  await createUser(app, { id: "xiaolin", name: "小林", role: "member" });
  await createUser(app, { id: "manager", name: "管理员", role: "admin" });
  await saveRole(app, { id: "profile-keepers", name: "档案管理", scope: "global", permissions: ["agents.manage"] });
  await createUser(app, { id: "keeper", name: "小赵", role: "profile-keepers" });
  await createUser(app, { id: "xiaozhou", name: "小周", role: DECIDERS });
  await updateUser(app, "xiaozhou", { disabled: true });
  await createUser(app, { id: "visitor", name: "访客", role: "viewer" });
  await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values(?,?,'global','','allow',?,'owner',?)",
    "visitor", PROFILE_PROPOSALS_DECIDE, ago(0), ago(0));
  saveAgentSpec(app, { name: "checks", description: "核对", prompt: "先看材料。" }, "user");
  await remember(app, { spaceId: "personal", kind: "fact", agent: "checks", content: PRIVATE.memory, createdBy: "user" });
  // The owner's review runs in the owner's personal space: nobody else can read it.
  const review = (await createRun(app, { userId: "owner", kind: "profile-review", spaceId: "personal", title: "复盘 checks", input: { target: "checks" } })).id;
  const propose = async (title: string, kind: "prompt" | "settings" | "skill", content: unknown, days = 1) => {
    const id = await createProposal(app, { target: "checks", kind, title, reason: `复盘理由：${title}`, content, runId: review });
    await run(app.db, "update profile_proposals set created_at=? where id=?", ago(days), id);
    return id;
  };
  return { app, review, propose };
}
const tokens = async (app: Fixture) => Object.fromEntries(await seqMap(["xiaowang", "xiaolin", "manager", "visitor"], async id => [id, { authorization: "Bearer " + await createApiToken(app, id) }]));
const titles = async (app: Fixture, userId: string) => (await listNotifications(app, userId)).map(n => n.title);

it("新能力出现在角色能力列表里，能写进自定义角色，agents.manage 不隐含它，只有本人能单独授予", async () => {
  const { app } = await setup();
  const entry = (await capabilityCatalog(app)).find(c => c.key === PROFILE_PROPOSALS_DECIDE)!;
  expect(entry).toMatchObject({ scope: "global", name: "决定档案改动提议", area: "profiles.proposals", action: "decide", explicitOnly: true });
  expect(entry.presets).toEqual(expect.arrayContaining(["owner", DECIDERS]));
  for (const preset of ["admin", "profile-keepers", "member", "viewer", "observer"]) expect(entry.presets).not.toContain(preset);
  expect(await can(app, "keeper", "agents.manage")).toBe(true);
  expect(await can(app, "manager", "agents.manage")).toBe(true);
  expect(await seqMap(["owner", "xiaowang", "manager", "keeper", "xiaolin", "xiaozhou"], id => can(app, id, PROFILE_PROPOSALS_DECIDE))).toEqual([true, true, false, false, false, false]);
  // Who decides: active people holding it, never a read-only 访客 or a disabled account, whatever their grants say.
  expect((await profileDeciders(app)).sort()).toEqual(["owner", "xiaowang"]);
  expect(await decidesProfileChanges(app, "visitor")).toBe(false);
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const catalog = (await server.inject({ url: "/api/capabilities" })).json() as { key: string }[];
    expect(catalog.map(c => c.key)).toContain(PROFILE_PROPOSALS_DECIDE);
    const saved = await server.inject({ method: "POST", url: "/api/access/roles", payload: { id: "reviewers", name: "复盘决定", scope: "global", permissions: [PROFILE_PROPOSALS_DECIDE, "agents.view"] } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().permissions).toEqual([PROFILE_PROPOSALS_DECIDE, "agents.view"]);
    // An administrator cannot hand it to a member one at a time.
    const grant = { preset: "member", overrides: [{ capability: PROFILE_PROPOSALS_DECIDE, scope_kind: "global", effect: "allow" }] };
    const refused = await server.inject({ method: "PUT", url: "/api/members/xiaolin/capabilities", headers: (await tokens(app)).manager, payload: grant });
    expect(refused.statusCode).toBe(403);
    expect(await can(app, "xiaolin", PROFILE_PROPOSALS_DECIDE)).toBe(false);
    expect((await server.inject({ method: "PUT", url: "/api/members/xiaolin/capabilities", payload: grant })).statusCode).toBe(200);
    expect(await can(app, "xiaolin", PROFILE_PROPOSALS_DECIDE)).toBe(true);
  } finally { await server.close(); }
});

it("到期提醒发给每个持有者一条，链接到统一详情；没有它的成员、停用的人和访客收不到", async () => {
  const { app, propose } = await setup();
  const prompt = await propose("先报阻塞问题", "prompt", { prompt: "先报阻塞问题，再看材料。" }, 12.5);
  await propose("改本人写过的技能", "skill", { name: "notes", description: "做法", body: "复盘想换成的" }, 12.5);
  expect(await expireProposals(app)).toEqual({ expired: 0, noticed: 2 });
  // The owner's notice is as before: every kind, the Agent page.
  expect(await listNotifications(app, "owner")).toEqual([expect.objectContaining({ title: "2 条档案改进建议两天内过期", link: "#/agents?tab=agents&name=checks" })]);
  for (const id of ["xiaowang"]) {
    const [notice, ...more] = await listNotifications(app, id);
    expect(more).toEqual([]);
    expect(notice).toMatchObject({ title: "1 条档案改动提议两天内过期", link: `#/evolution?proposal=${encodeURIComponent(`profile.change:${prompt}`)}` });
    expect(notice.body).toContain("checks · 提示词：先报阻塞问题");
    // A whole skill text is still the owner's to decide.
    expect(notice.body).not.toContain("改本人写过的技能");
  }
  for (const id of ["manager", "keeper", "xiaolin", "xiaozhou", "visitor"]) expect(await titles(app, id)).toEqual([]);
});

it("今天卡开着时本人等早上的卡，别的持有者照样收到；全是技能改动时只告诉本人", async () => {
  const { app, propose } = await setup(true);
  await propose("挂上检索技能", "settings", { add_skills: ["search-notes"] }, 12.5);
  await propose("去掉写入工具", "settings", { remove_tools: ["remember"] }, 12.5);
  expect((await expireProposals(app)).noticed).toBe(2);
  expect(await titles(app, "owner")).toEqual([]);
  expect(await listNotifications(app, "xiaowang")).toEqual([expect.objectContaining({ title: "2 条档案改动提议两天内过期", link: "#/evolution?kind=profile.change" })]);
  expect((await listNotifications(app, "xiaowang"))[0].body).toMatch(/挂上检索技能[\s\S]*去掉写入工具|去掉写入工具[\s\S]*挂上检索技能/);

  const other = await setup(false);
  await other.propose("改本人写过的技能", "skill", { name: "notes", description: "做法", body: "复盘想换成的" }, 12.5);
  expect((await expireProposals(other.app)).noticed).toBe(1);
  expect(await titles(other.app, "owner")).toEqual(["1 条档案改进建议两天内过期"]);
  for (const id of ["xiaowang", "manager"]) expect(await titles(other.app, id)).toEqual([]);
});

it("持有者在统一详情里看这一条的前后差异、提议人、理由和期限，看不到档案的其他正文和学习历史，能采纳", async () => {
  const { app, propose, review } = await setup();
  const prompt = await propose("先报阻塞问题", "prompt", { prompt: "先报阻塞问题，再看材料。" });
  const settings = await propose("挂上检索技能", "settings", { add_skills: ["search-notes"] });
  const skill = await propose("改本人写过的技能", "skill", { name: "notes", description: "做法", body: "复盘想换成的" });
  // The learning history: a review's skill change already in use, and a prompt the owner said no to.
  const applied = await propose("复盘直接改的技能", "skill", { name: "direct", description: "做法", body: PRIVATE.skill });
  await run(app.db, "update profile_proposals set status='applied',resolved_by='review',resolved_at=? where id=?", ago(0), applied);
  const rejected = await propose("否掉的提示词", "prompt", { prompt: PRIVATE.rejected });
  await run(app.db, "update profile_proposals set status='rejected',resolved_by='owner',resolved_at=? where id=?", ago(0), rejected);
  const headers = await tokens(app);
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const get = (url: string, who?: string) => server.inject({ url, ...(who ? { headers: headers[who] } : {}) });
    const listed = async (who: string) => ((await get("/api/proposals?kind=profile.change&limit=50", who)).json().entries as { ref: { id: string }; change: unknown }[]);

    const mine = await listed("xiaowang");
    expect(mine.map(e => e.ref.id).sort()).toEqual([prompt, settings].sort());
    // The list carries the title, the state and what kind of change, not the new text.
    expect(mine.find(e => e.ref.id === prompt)!.change).toEqual({ target: "checks", kind: "prompt", summary: "改提示词" });
    expect(mine.find(e => e.ref.id === settings)!.change).toEqual({ target: "checks", kind: "settings", summary: "挂技能 search-notes" });
    expect(await listed("manager")).toEqual([]);
    expect(await listed("xiaolin")).toEqual([]);
    expect(await listed("visitor")).toEqual([]);
    // The owner's view is unchanged: every proposal of the profile, with its full content.
    expect((await listed("")).map(e => e.ref.id).sort()).toEqual([prompt, settings, skill, applied, rejected].sort());

    const read = await get(`/api/proposals/profile.change/${prompt}`, "xiaowang");
    expect(read.statusCode).toBe(200);
    const detail = read.json();
    expect(detail.diff).toEqual([{ label: "提示词", before: "先看材料。", after: "先报阻塞问题，再看材料。" }]);
    expect(detail.actions).toEqual(["adopt", "reject"]);
    expect(detail.originView).toMatchObject({ target: "checks", kind: "prompt", reason: "复盘理由：先报阻塞问题" });
    expect(detail.proposal).toMatchObject({ title: "先报阻塞问题", state: "pending", origin: { type: "agent", userId: "owner", runId: null } });
    expect(detail.proposal.expiresAt).toBeTruthy();
    expect(detail.proposal.decision).toEqual({ action: "capability", capability: PROFILE_PROPOSALS_DECIDE, spaceId: null });
    const text = JSON.stringify(detail);
    for (const secret of [...Object.values(PRIVATE), review]) expect(text).not.toContain(secret);
    for (const id of [skill, applied, rejected]) expect((await get(`/api/proposals/profile.change/${id}`, "xiaowang")).statusCode).toBe(404);
    // The profile itself stays closed to them, and a summary for an administrator, as for anyone but the owner.
    expect((await get("/api/agents/checks", "xiaowang")).statusCode).toBe(403);
    const profile = await get("/api/agents/checks", "manager");
    expect(profile.statusCode).toBe(200);
    expect(profile.json()).not.toHaveProperty("prompt");
    expect(profile.body).not.toContain(PRIVATE.memory);

    for (const who of ["manager", "xiaolin", "visitor"]) {
      expect((await get(`/api/proposals/profile.change/${prompt}`, who)).statusCode).toBe(404);
      const decide = await server.inject({ method: "POST", url: `/api/proposals/profile.change/${prompt}/decide`, headers: headers[who], payload: { version: detail.proposal.version, action: "adopt" } });
      expect(decide.statusCode).toBe(404);
    }
    // The old dedicated route keeps `agents.manage`: the custom role alone does not open it.
    expect((await server.inject({ method: "POST", url: `/api/profile-proposals/${prompt}/apply`, headers: headers.xiaowang, payload: {} })).statusCode).toBe(403);

    const adopted = await server.inject({ method: "POST", url: `/api/proposals/profile.change/${prompt}/decide`, headers: headers.xiaowang, payload: { version: detail.proposal.version, action: "adopt" } });
    expect(adopted.statusCode, adopted.body).toBe(200);
    expect(adopted.json()).toMatchObject({ state: "applied", decided: { by: "xiaowang" } });
    expect(readAgentSpec(app, "checks").prompt).toBe("先报阻塞问题，再看材料。");
    // The administrator cannot use the old route to bypass the split. Explicit grant restores access.
    expect((await listed("xiaowang")).map(e => e.ref.id).sort()).toEqual([prompt, settings].sort());
    const denied = await server.inject({ method: "POST", url: `/api/profile-proposals/${settings}/reject`, headers: headers.manager, payload: {} });
    expect(denied.statusCode).toBe(404);
    expect(await one(app.db, "select status from profile_proposals where id=?", settings)).toEqual({ status: "pending" });
    const grant = { preset: "admin", overrides: [{ capability: PROFILE_PROPOSALS_DECIDE, scope_kind: "global", effect: "allow" }] };
    expect((await server.inject({ method: "PUT", url: "/api/members/manager/capabilities", payload: grant })).statusCode).toBe(200);
    const legacy = await server.inject({ method: "POST", url: `/api/profile-proposals/${settings}/reject`, headers: headers.manager, payload: {} });
    expect(legacy.statusCode, legacy.body).toBe(200);
    expect(await one(app.db, "select status,resolved_by from profile_proposals where id=?", settings)).toEqual({ status: "rejected", resolved_by: "manager" });
    expect((await listed("xiaowang")).map(e => e.ref.id)).toEqual([prompt]);
    // A whole skill text stays with `agents.manage`, as before: the administrator still cannot read the owner's review run.
    expect((await server.inject({ method: "POST", url: `/api/profile-proposals/${skill}/apply`, headers: headers.manager, payload: {} })).statusCode).toBe(404);
  } finally { await server.close(); }
});

it("复盘提出新的提示词改动时，每个持有者收到一条，只有标题和统一详情的链接", async () => {
  const { app } = await setup();
  const target = "checks";
  const done = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "核对一次", input: { spec: target } });
  await run(app.db, "update runs set status='done', finished_at=? where id=?", ago(0), done.id);
  let made = "";
  vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
    made = await createProposal(app, { target, kind: "prompt", title: "先报阻塞问题", reason: "两次被纠正", content: { prompt: "先报阻塞问题。" }, runId: input.runId ?? null });
    return { text: "复盘总结：只给本人的学习记录", profileId: "fake" } as Awaited<ReturnType<typeof runner.runRole>>;
  });
  const job: Run = await scheduleProfileReview(app, target);
  await __testHandlers.get(job.kind)!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
  expect(made).toBeTruthy();
  expect(await listNotifications(app, "owner")).toEqual([expect.objectContaining({ title: "checks 有 1 条改进建议待确认", body: "复盘总结：只给本人的学习记录" })]);
  for (const id of ["xiaowang"]) {
    const [notice, ...more] = await listNotifications(app, id);
    expect(more).toEqual([]);
    expect(notice).toMatchObject({ title: "checks 有 1 条档案改动提议等决定", link: `#/evolution?proposal=${encodeURIComponent(`profile.change:${made}`)}` });
    expect(notice.body).toContain("提示词：先报阻塞问题");
    expect(notice.body).not.toContain("复盘总结");
    expect(notice).not.toHaveProperty("runId", job.id);
  }
  for (const id of ["manager", "keeper", "xiaolin", "xiaozhou", "visitor"]) expect(await titles(app, id)).toEqual([]);
});
