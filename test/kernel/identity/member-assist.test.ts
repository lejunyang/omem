import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { accountHome, memberAccountUseOf, selectedMemberAccount } from "../../../src/kernel/agent/accounts/accounts.ts";
import { listAsks } from "../../../src/kernel/asks/asks.ts";
import * as dispatch from "../../../src/kernel/agent/run/dispatch.ts";
import { routinePlan, routineUses, selectMemberRunAccount } from "../../../src/kernel/agent/accounts/member-run-ai.ts";
import { noteRateLimit } from "../../../src/kernel/agent/accounts/quota.ts";
import { runRole } from "../../../src/kernel/agent/run/runner.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { setSandboxSupportForTests } from "../../../src/kernel/agent/sandbox/sandbox.ts";
import { getContext, saveContext } from "../../../src/loops/intake/listen.ts";
import { allProfiles, memberAssistValues } from "../../../src/core/config.ts";
import { one, run } from "../../../src/core/db.ts";
import { ownerAssist, setAssist, setSelfAssist } from "../../../src/kernel/identity/member-assist.ts";
import { listNotifications } from "../../../src/kernel/asks/notify.ts";
import { createUser, linkIdentity, personalSpaceId, updateUser } from "../../../src/core/users.ts";
import { zoneMidnight, zonedParts } from "../../../src/core/util.ts";
import { saveReview } from "../../../src/loops/flows/review.ts";
import { lineRoutine, mayRunRoutine, routineRunInput, routineToday } from "../../../src/context/items/members/member-routine.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { memberTodayDue } from "../../../src/context/items/today.ts";
import { testApp } from "../../helpers.ts";
import { queryPlan } from "../../db-backends.ts";

vi.mock("../../../src/kernel/agent/accounts/quota.ts", async (load) => ({
  ...await load<typeof import("../../../src/kernel/agent/accounts/quota.ts")>(),
  refreshQuota: vi.fn(async () => null),
  afterTurn: vi.fn(),
}));

/**
 * Team work, phase 1 (docs/v2/context/team-work.md 第 1、2 节): what the owner gives the members' assistants — the
 * routine on their lines and whose AI it runs on, in order, under a daily cap; push and the daily card,
 * which a member may turn off; the review when a flow on their item ends.
 */
describe("成员的助手：例行推进的账号来源、每天上限、事项卡和流程回顾", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-member-assist-"));
  // The catalog gives codex and claude per-person logins. Only alternate is shared.
  const profile = (id: string) => ({ id, transport: "acp", command: process.execPath, args: ["-e", ""], model: "m1" });
  writeFileSync(join(home, "config.json"), JSON.stringify({ agents: {
    default: "codex", queueTimeoutMinutes: 1, profiles: ["codex", "alternate", "claude"].map(profile), fallback: [{ profile: "alternate" }],
  } }));
  setSandboxSupportForTests({ ok: true } as never);
  const app = await testApp(home);
  app.baseUrl = "http://127.0.0.1:1";
  await createUser(app, { id: "ann", name: "小安" });
  await createUser(app, { id: "bob", name: "小周" });
  await linkIdentity(app, "ann", "lark", "ou_ann");
  const codex = () => allProfiles(app.config).find((p) => p.id === "codex")!;
  const alternate = () => allProfiles(app.config).find((p) => p.id === "alternate")!;
  const used = (percent: number, backend = codex()) => noteRateLimit(app, backend, { type: "rate-limit", window: "five_hour", usedPercent: percent, resetsAt: new Date(Date.now() + 3_600_000).toISOString() });
  const login = async () => {
    mkdirSync(accountHome(app, "ann"), { recursive: true });
    await run(app.db, "insert into kv(key,value) values('agent_account:ann:codex','{\"state\":\"logged-in\"}') on conflict(key) do update set value = excluded.value");
  };
  const choose = (uses: ("own" | "shared" | "owner")[], alternatives = [alternate()]) => selectMemberRunAccount(app, codex(), { userId: "ann", runId: null, uses, alternatives });

  beforeEach(async () => {
    app.config.agents.members = { backgroundShared: true, spaceWork: { own: true, ownerBelow: 70 }, order: [], login: "meanwhile" };
    app.config.agents.accountIsolation = "prefer";
    // lineRoutine checks every installed backend. Lend only accounts with fixture quotas.
    app.config.agents.accountsDefault = "own";
    app.config.agents.accounts = { codex: "owner" };
    app.config.credentials.lending = "auto";
    app.config.members.assist = { defaults: memberAssistValues.parse({}), people: {} };
    await updateUser(app, "ann", { settings: { assist: undefined } });
    await run(app.db, "delete from kv where key in ('agent_quota', 'agent_quota_exhausted') or key like 'agent_account:%' or key like 'line_routine_skip:%' or key like 'today_card%'");
  });
  afterAll(() => {
    setSandboxSupportForTests(undefined);
    app.db.close();
    try { rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* Windows may still hold a file. */ }
  });

  it("每种来源单独看能不能用：自己的没登录、共享的能用、本人的额度不够", async () => {
    await setAssist(app, { people: { ann: { routine: true, uses: ["own", "shared", "owner"] } } });
    await used(99);
    const r = await lineRoutine(app, "ann");
    expect(r.sources.map((s) => [s.use, s.ok])).toEqual([["own", false], ["shared", true], ["owner", false]]);
    expect(r.sources[0].reason).toContain("登录");
    expect(r.sources[2].reason).toContain("本人额度紧张");
    expect(r).toMatchObject({ on: true, ready: true, perDay: 12, today: 0 });
    // Only their own: not ready, and the reason names each source tried.
    await setAssist(app, { people: { ann: { uses: ["own", "owner"] } } });
    const off = await lineRoutine(app, "ann");
    expect(off.ready).toBe(false);
    expect(off.reason).toMatch(/成员自己的账号（.*登录.*）；本人的账号（本人额度紧张/);
  });

  it("首选账号额度紧张时，允许借用备用账号后才改用它", async () => {
    await setAssist(app, { people: { ann: { routine: true, uses: ["own", "owner"] } } });
    const spare = allProfiles(app.config).find(p => p.id === "claude")!;
    await used(99);
    await used(10, spare);
    expect((await lineRoutine(app, "ann")).ready).toBe(false);
    await expect(choose(["own", "owner"], [spare])).rejects.toThrow(/本人额度紧张/);

    app.config.agents.accounts.claude = "owner";
    expect(await lineRoutine(app, "ann")).toMatchObject({ ready: true, sources: [{ use: "own", ok: false }, { use: "owner", ok: true }] });
    const selected = await choose(["own", "owner"], [spare]);
    expect(selected.id).toBe(spare.id);
    expect(selectedMemberAccount(selected)).toMatchObject({ holder: "owner", use: "owner" });
  });

  it("按本人给的顺序选：前面的能用就用前面的", async () => {
    expect((await choose(["own", "shared"])).id).toBe("alternate");
    await login();
    const own = await choose(["own", "shared"]);
    expect(own.id).toBe("codex");
    expect(selectedMemberAccount(own)).toMatchObject({ holder: "ann", use: "own" });
    expect((await choose(["shared", "own"])).id).toBe("alternate");
    await used(10);
    const owner = await choose(["owner"]);
    expect(selectedMemberAccount(owner)).toMatchObject({ holder: "owner", use: "owner" });
    await used(99);
    await expect(choose(["owner"])).rejects.toThrow(/例行推进.*本人额度紧张/);
  });

  it("运行器只用 accountUses 里的来源；旧运行的 ownAccountOnly 当作只用自己的", async () => {
    await used(10);
    const backend = vi.spyOn(dispatch, "runBackend").mockResolvedValue({ agent: "fixture", text: "完成", stopReason: "end_turn" });
    const routineRun = (input: Record<string, unknown>) => createRun(app, { kind: "agent", spaceId: personalSpaceId("ann"), userId: "ann", title: "看线", input });
    const go = (runId: string) => runRole(app, { role: "assistant", userId: "ann", task: "看这条线", spaceId: personalSpaceId("ann"), runId });
    try {
      // The owner's quota is ample, so a member's ordinary run would borrow his codex login; this one may only use a shared backend.
      const shared = await go((await routineRun({ routine: true, accountUses: ["shared"] })).id);
      expect(shared.ai.profile).toBe("alternate");
      expect(backend.mock.calls.map((c) => c[1].id)).toEqual(["alternate"]);
      backend.mockClear();
      await expect(go((await routineRun({ accountUses: ["own"] })).id)).rejects.toThrow(/例行推进/);
      await expect(go((await routineRun({ ownAccountOnly: true })).id)).rejects.toThrow(/例行推进/);
      expect(backend).not.toHaveBeenCalled();
      expect(routineUses({ ownAccountOnly: true })).toEqual(["own"]);
      expect(routineUses({ accountUses: ["owner", "bogus", "owner"] })).toEqual(["owner"]);
      expect(routineUses({})).toBeNull();
    } finally { backend.mockRestore(); }
  });

  it("每个来源怎么认：自己的登录、共享的后端、借本人的登录", async () => {
    await used(10);
    expect(memberAccountUseOf(app, "ann", alternate())).toBe("shared");
    expect(memberAccountUseOf(app, "ann", codex())).toBe("owner");
    const plan = await routinePlan(app, "ann", codex(), ["shared", "owner"]);
    expect(plan.kind === "ready" && memberAccountUseOf(app, "ann", plan.profile)).toBe("owner");
    expect((await routinePlan(app, "ann", alternate(), ["own"])).kind).toBe("blocked");
  });

  it("每人每天的上限：到了就不再排，原因记下来", async () => {
    // Routine runs an earlier case left today count too.
    const before = await routineToday(app, "ann");
    await setAssist(app, { people: { ann: { routine: true, perDay: before + 2 } } });
    expect(await mayRunRoutine(app, "ann")).toBe(true);
    const input = routineRunInput(app, "ann");
    expect(input).toEqual({ routine: true, accountUses: ["own", "shared"] });
    for (let i = 0; i < 2; i++) await createRun(app, { kind: "item-follow", spaceId: personalSpaceId("ann"), userId: "ann", title: "跟进", input });
    // A run the member started by hand is not counted.
    await createRun(app, { kind: "agent", spaceId: personalSpaceId("ann"), userId: "ann", title: "更新", input: { accountUses: ["own", "shared"] } });
    expect(await routineToday(app, "ann")).toBe(before + 2);
    expect(await mayRunRoutine(app, "ann")).toBe(false);
    expect(await lineRoutine(app, "ann")).toMatchObject({ ready: false, reason: expect.stringContaining("上限"), skippedAt: expect.any(String) });
    // The owner's lines are not capped here.
    expect(await mayRunRoutine(app, "owner")).toBe(true);
    // The query uses the partial index.
    const plan = await queryPlan(app.db, "select count(*) n from runs where user_id = ? and created_at >= ? and json_extract(input, '$.routine') is not null", ["ann", ""], ["runs_routine"]);
    if (plan.sqlite !== null) expect(plan.sqlite).toContain("runs_routine");
  });

  it("成员能关掉推送和事项卡，本人给他关了的打不开；例行推进只有本人能开", async () => {
    await setAssist(app, { defaults: { today: true } });
    expect(await setSelfAssist(app, "ann", { today: false })).toEqual({ today: false });
    expect(await setSelfAssist(app, "ann", { today: null })).toEqual({});
    await setAssist(app, { people: { ann: { today: false } } });
    await expect(() => setSelfAssist(app, "ann", { today: true })).rejects.toThrow(/关掉了每天的事项卡/);
    await expect(() => setSelfAssist(app, "owner", { push: false })).rejects.toThrow();
    await setAssist(app, { people: { ann: null } });
    await setAssist(app, { people: { ann: { routine: true } } });
    expect(app.config.members.assist.people.ann).toEqual({ routine: true });
    expect(ownerAssist(app, "ann").routine).toBe(true);
  });

  it("成员每天的事项卡：到他的时间发给他，没绑定飞书不发，自己关了不发", async () => {
    const line = await upsertItem(app, undefined, { spaceId: personalSpaceId("ann"), kind: "line", title: "退款改造", userId: "ann" } as never, "user");
    const at = new Date().toISOString();
    await run(app.db, "insert into item_next(id,item_id,text,why,refs,kind,status,created_at,updated_at) values('nx-ann',?,?,?,'[]','code','open',?,?)", line.id, "改退款接口的重试", "接口超时", at, at);
    const tz = app.config.timezone;
    const day = zonedParts(new Date(), tz).date;
    const nine = new Date(zoneMidnight(day, tz).getTime() + 9 * 3600_000);
    await setAssist(app, { defaults: { today: true, todayAt: "08:00" } });
    const sent = await memberTodayDue(app, nine);
    expect(sent.map((a) => a.userId)).toEqual(["ann"]);
    expect(sent[0].question).toContain("要你定的");
    expect(sent[0].ui?.fields?.[0]?.label).toContain("改退款接口的重试");
    // Once a day; 小周 has no Feishu: nothing sent, his work page reads it.
    expect(await memberTodayDue(app, nine)).toEqual([]);
    expect((await listAsks(app, { userId: "bob" })).filter((a) => a.handler === "today")).toEqual([]);
    // Not yet their time.
    await run(app.db, "delete from kv where key like 'today_card_day:%'");
    expect(await memberTodayDue(app, new Date(zoneMidnight(day, tz).getTime() + 7 * 3600_000))).toEqual([]);
    // Turned off by them.
    await setSelfAssist(app, "ann", { today: false });
    expect(await memberTodayDue(app, nine)).toEqual([]);
  });

  it("成员事项上的流程结束：回顾记下，打开了流程回顾才告诉他", async () => {
    const item = await upsertItem(app, undefined, { spaceId: personalSpaceId("ann"), kind: "todo", title: "上线退款", userId: "ann" } as never, "user");
    const at = new Date(Date.now() - 3600_000).toISOString();
    const def = JSON.stringify({ name: "发布", stages: [{ id: "ship", name: "上线" }] });
    await run(app.db, "insert into item_flows(item_id,flow_id,definition,started_at,started_by,updated_at,ended_at) values(?,?,?,?,?,?,?)", item.id, "flow", def, at, "ann", at, new Date().toISOString());
    const notices = async () => (await listNotifications(app, "ann", 50)).filter((n) => n.entityId === item.id && n.title.includes("流程"));
    expect(await saveReview(app, item.id, "completed")).toBeTruthy();
    expect(await notices()).toEqual([]);
    await setAssist(app, { people: { ann: { flowReview: true } } });
    await saveReview(app, item.id, "completed");
    return vi.waitFor(async () => expect((await notices()).map((n) => n.title)).toEqual(["「上线退款」的流程「发布」走完了"]));
  });

  it("新建成员线的关注记在成员名下", async () => {
    const line = await upsertItem(app, undefined, { spaceId: personalSpaceId("ann"), kind: "line", title: "会员体系", userId: "ann" } as never, "user");
    const c = await saveContext(app, { kind: "item", itemId: line.id, name: line.title });
    expect((await getContext(app, c.id))!.userId).toBe("ann");
    expect((await one<{ u: string }>(app.db, "select user_id u from listen_contexts where id = ?", c.id))!.u).toBe("ann");
  });
});
