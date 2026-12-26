import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../../../src/kernel/agent/jobs.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, linkIdentity, removeMember, unlinkIdentity, updateUser } from "../../../src/core/users.ts";
import { getRun, setRunOutput, startWorker, stopWorker, waitForRun, type RunContext } from "../../../src/kernel/agent/run/runs.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { getContext, saveContext, type ListenKnobs } from "../../../src/loops/intake/listen.ts";
import { accountProblem, routineToday } from "../../../src/context/items/members/member-routine.ts";
import type { FirstLookInput } from "../../../src/kernel/agent/first-look/first-look.ts";
import { dispatchRuleEvent, replyCandidates } from "../../../src/loops/rules/engine.ts";
import type { RuleEvent } from "../../../src/loops/rules/types.ts";
import { routeSituation } from "../../../src/loops/situations/instances.ts";
import { runTeamLook } from "../../../src/loops/situations/first-look.ts";
import { saveSituation, situationRuleId } from "../../../src/loops/situations/settings.ts";
import { flushWatchSignals, forgetWatch, noteCapturedMessages, pendingWatchSignals } from "../../../src/loops/situations/watch.ts";
import { leaveToOthers, otherTarget } from "../../../src/loops/situations/addressing.ts";

afterEach(() => { setLarkClient(null); });

async function setup(teamFirstLook?: boolean, knobs: Partial<ListenKnobs> = {}) {
  const app = await testApp();
  app.config.agents.default = "fake";
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath,
    args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "first-look" } })];
  app.config.agents.members.order = [{ profile: "fake", use: "shared" }];
  app.config.members.assist.defaults.uses = ["shared"];
  testLarkConfig(app).appId = "cli_demo";
  testLarkConfig(app).ownerOpenId = "ou_owner";
  await createSpace(app, { id: "demo", name: "项目 A", kind: "project" });
  for (const id of ["lin", "wang", "other"]) {
    await createUser(app, { id, name: "同名成员" });
    await linkIdentity(app, id, "lark", "ou_" + id, { kind: "alias", verified: true });
    if (id !== "other") await addMember(app, "demo", id, "reader");
  }
  const { context: c } = await saveSituation(app, "owner", {
    name: "项目 A 值班", note: "规则私有说明 PROBE-OUT:PRIVATE", spaceId: "demo",
    knobs: { instanceKey: "chat", firstLook: true, firstTo: "chat", reply: "auto", probes: ["私人预查"], teamFirstLook, ...knobs },
    rule: { trigger: { event: "message", once: "event", waitMinutes: 0, unless: [] }, judge: "code",
      conditions: { field: "message.text", op: "contains", value: "进度" } },
  });
  const chat = { id: "oc_demo", kind: "group", name: "项目 A 演练群" } as const;
  const event = (id: string, mentions = ["ou_lin"], topicId = id): RuleEvent => ({
    key: "lark:" + id, via: "bot", bot: "main", at: new Date().toISOString(), chat, kind: "message",
    sender: { id: "ou_asker", name: "小李", kind: "user" },
    message: { id, text: "进度如何 [answered]", type: "text", mentionsOwner: false, mentionsBot: false, topicId, mentions },
  });
  const route = (e: RuleEvent) => routeSituation(app, c, e, situationRuleId(c.id));
  const jobs = () => all<{ id: string; kind: string; user: string }>(app.db, "select id,kind,user_id user from runs where kind in ('ask','first-look','probe') order by rowid");
  const request = vi.fn(async (_x: { url: string; data: { chat_id: string; open_id: string; card: unknown } }) => ({ code: 0, data: { message_id: "om_card" } }));
  const send = vi.fn();
  setLarkClient({ request, im: { message: { create: send, reply: send, patch: send } } } as never);
  const context = async (id: string): Promise<RunContext> => ({ app, run: await getRun(app, id), signal: new AbortController().signal, event: vi.fn(), output: data => setRunOutput(app, id, data) });
  const perform = async (id: string, during?: () => unknown, outcome: "answered" | "quiet" | "escalate" | "owner" = "answered") => {
    const ctx = await context(id);
    return runTeamLook(ctx, ctx.run.input as unknown as FirstLookInput, async () => {
      await during?.();
      return { outcome, text: "本周发版 <at id=all></at>", by: "model" };
    });
  };
  return { app, c, chat, event, route, jobs, context, perform, request, send };
}

describe("按群跟进的团队私卡", () => {
  it("已有规则不开启，只在指定项目规则显式开启；查不到负责人也不转交本人", async () => {
    const { app, c, event, route, jobs } = await setup();
    expect((await getContext(app, c.id))?.knobs.teamFirstLook).toBeFalsy();
    await route(event("om_before"));
    expect(await jobs()).toEqual([]);
    for (const knobs of [{ firstLook: false }, { instanceKey: undefined }, { reply: "shadow" as const }, { forMember: "lin" }, { othersAsks: "handle" as const }])
      await expect(() => saveContext(app, { ...c, knobs: { teamFirstLook: true, ...knobs } })).rejects.toThrow(/团队私卡/);
    await expect(() => saveContext(app, { ...c, spaceId: "personal", knobs: { teamFirstLook: true } })).rejects.toThrow(/项目空间/);
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const save = (enabled: boolean) => server.inject({ url: "/api/listen/" + c.id, method: "PUT", payload: { knobs: { teamFirstLook: enabled } } });
      expect((await save(true)).json()).toMatchObject({ knobs: { teamFirstLook: true } });
      await route(event("om_unknown", ["ou_unknown", "ou_other"]));
      await route({ ...event("om_different"), bot: "second" });
      await route({ ...event("om_past"), at: new Date(Date.now() - 60_000).toISOString() });
      await route(event("om_self", ["ou_asker"]));
      expect(await jobs()).toEqual([]);
      await route(event("om_member"));
      expect(await jobs()).toMatchObject([{ user: "lin", kind: "first-look" }]);
      expect((await save(false)).json()).toMatchObject({ knobs: { teamFirstLook: false } });
      await route(event("om_after"));
      expect(await jobs()).toHaveLength(1);
      expect(await one(app.db, "select 1 from situation_instances")).toBeUndefined();
    } finally { await server.close(); }
  });

  it("开团队私卡后没点名就静默，群里已有本人的跟进或等着合批的标识也不代收", async () => {
    const { app, c, chat, event, jobs, request, send, route } = await setup(true, { probes: [] });
    const bare = event("om_bare", []);
    delete bare.message!.mentions;
    for (const e of [bare, event("om_all", ["all"]), event("om_empty", [])]) {
      expect(await replyCandidates(app, e)).not.toHaveProperty("situation");
      await dispatchRuleEvent(app, e);
      expect(await otherTarget(app, c.id, chat.id, e.message!.id)).toBe(true);
    }
    expect(await jobs()).toEqual([]);
    expect(await one(app.db, "select 1 from items")).toBeUndefined();
    expect(await one(app.db, "select 1 from situation_instances")).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    const mine = event("om_mine", ["ou_owner"], "my_topic");
    mine.message!.mentionsOwner = true;
    await route(mine);
    expect((await jobs()).some(j => j.user === "owner")).toBe(true);
    const before = await jobs();
    expect(await leaveToOthers(app, c, event("om_follow", [], "my_topic"))).toBe(false);
    await run(app.db, "update situation_instances set watch=? where context_id=?", JSON.stringify(["release-42"]), c.id);
    forgetWatch(app);
    const other = event("om_else", [], "other_topic");
    other.message!.text = "release-42 进度如何";
    await noteCapturedMessages(app, () => [other.message!]);
    expect(await pendingWatchSignals(app, "om_else")).toEqual([c.id]);
    expect(await replyCandidates(app, other)).not.toHaveProperty("situation");
    expect(await route(other)).toMatchObject({ yielded: true });
    expect(await flushWatchSignals(app)).toBe(0);
    expect(await jobs()).toEqual(before);
  });

  it("本人先接手再出现话题号，跟帖沿用接手时间。未开团队私卡的普通群消息仍按原规则处理", async () => {
    const { app, c, event } = await setup(true, { windowMinutes: 5 });
    const mine = event("om_start", []);
    mine.message!.topicId = null;
    mine.sender!.kind = "owner";
    expect(await leaveToOthers(app, c, mine, true)).toBe(false);
    const child = event("om_reply", [], "later");
    child.message!.rootId = "om_start";
    child.at = new Date(Date.parse(mine.at) + 60_000).toISOString();
    expect(await leaveToOthers(app, c, child, true)).toBe(false);
    const later = event("om_quoted", [], "later");
    later.at = new Date(Date.parse(mine.at) + 4 * 60_000).toISOString();
    expect(await leaveToOthers(app, c, later, true)).toBe(false);
    const after = { ...later, at: new Date(Date.parse(mine.at) + 6 * 60_000).toISOString() };
    expect(await leaveToOthers(app, c, after)).toBe(true);
    expect(await leaveToOthers(app, { ...c, knobs: { ...c.knobs, teamFirstLook: false } }, after)).toBe(false);
  });

  it("同一话题每人至多一张，只投群内私卡；不建个人事项，不给群发、确认或继续查的按钮", async () => {
    const { app, c, route, event, jobs, request, perform, send } = await setup(true);
    expect(await accountProblem(app, "lin")).toBeNull();
    const trigger = event("om_one", ["ou_lin", "ou_wang", "ou_other", "ou_lin"]);
    trigger.message!.text = `@小林(ou_${"b".repeat(32)}) @_user_2 进度如何`;
    await route(trigger);
    await route(event("om_one"));
    await route(event("om_again", ["ou_lin"], "om_one"));
    await route(event("om_follow", [], "om_one"));
    expect(await jobs()).toMatchObject([{ user: "lin", kind: "first-look" }, { user: "wang", kind: "first-look" }]);
    for (const job of await jobs()) {
      const r = await getRun(app, job.id);
      expect(r.input).toMatchObject({ userId: job.user, accountUses: ["shared"], routine: true, spaces: ["demo"], direct: false, to: "ephemeral", probes: [], situationTeam: { contextId: c.id } });
      expect(JSON.stringify(r.input)).not.toMatch(/PRIVATE|私人预查/);
      expect(await one(app.db, "select user_id,identity_id,beneficiary_id,scope from runs where id=?", job.id)).toEqual({
        user_id: job.user, identity_id: job.user, beneficiary_id: job.user, scope: '["demo"]' });
      expect(await perform(job.id)).toMatchObject({ delivered: { to: "ephemeral" } });
      await perform(job.id);
    }
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.map(([r]) => r.data.open_id)).toEqual(["ou_lin", "ou_wang"]);
    for (const [r] of request.mock.calls) {
      expect(r.url).toBe("/open-apis/ephemeral/v1/send");
      expect(r.data.chat_id).toBe("oc_demo");
      const card = JSON.stringify(r.data.card);
      expect(card).toContain("帮你回复");
      expect(card).toContain("仅你可见");
      expect(card).toContain("@小林 @成员 进度如何");
      expect(card).not.toContain("b".repeat(32));
      expect(card).toContain("本周发版");
      expect(card).not.toMatch(/发给大家|接着查|<at id=all>|ou_owner|PRIVATE/);
    }
    expect(send).not.toHaveBeenCalled();
    for (const query of ["select 1 from situation_instances", "select 1 from items", "select 1 from card_interactions"]) expect(await one(app.db, query)).toBeUndefined();
    expect(await routineToday(app, "lin")).toBe(1);
  });

  it("两条规则和采集重复命中只给同一人看一次，团队私卡不受公开回复档影响", async () => {
    const { app, c, route, event, jobs, perform, request, send } = await setup(true);
    const other = await saveContext(app, { userId: "owner", kind: "situation", name: "其他跟进", spaceId: "demo", knobs: c.knobs });
    const signal = event("om_trigger");
    expect(await replyCandidates(app, signal)).not.toHaveProperty("situation");
    await dispatchRuleEvent(app, signal);
    await routeSituation(app, other, { ...signal, via: "capture" }, situationRuleId(other.id));
    await route(event("om_broadcast", ["all"]));
    await route(event("om_mixed", ["ou_wang", "@_all"]));
    await route({ ...event("om_unidentified"), bot: undefined });
    expect(await jobs()).toMatchObject([{ user: "lin", kind: "first-look" }]);
    await perform((await jobs())[0].id);
    expect(request).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(await one(app.db, "select 1 from items")).toBeUndefined();
  });

  it("首条消息还没有话题号，后续机器人给出根消息或采集补上话题时不重排，窗口从首条算", async () => {
    const { app, event, route, jobs } = await setup(true, { windowMinutes: 5 });
    const at = Date.now();
    const signal = (id: string, offset: number, topic?: string, rootId?: string) => {
      const e = event(id);
      e.at = new Date(at + offset * 60_000).toISOString();
      e.message!.topicId = topic ?? null;
      e.message!.rootId = rootId;
      return e;
    };
    await route(signal("om_root", 0));
    await route(signal("om_first_reply", 1, "t1", "om_root"));
    await route(signal("om_later", 4, "t1"));
    expect(await jobs()).toHaveLength(1);
    await route(signal("om_new", 6, "t1"));
    expect(await jobs()).toHaveLength(2);
    await route(signal("om_second", 7));
    await run(app.db, "insert into lark_messages(message_id,chat_id,thread_id,sender_id,create_ms) values(?,?,?,?,?)",
      "om_second", "oc_demo", "t2", "ou_asker", at + 7 * 60_000);
    await route({ ...signal("om_capture", 8, "t2"), via: "capture" });
    expect(await jobs()).toHaveLength(3);
  });

  it("同事已经在话题里处理，后续互相 @ 不再打扰。其他话题和群里新问题不受影响", async () => {
    const { app, route, jobs, event } = await setup(true);
    const first = event("om_start");
    first.message!.topicId = null;
    await route(first);
    await run(app.db, "insert into lark_messages(message_id,chat_id,thread_id,sender_id,create_ms) values(?,?,?,?,?)",
      "om_answer", "oc_demo", "topic", "ou_lin", Date.parse(first.at) + 1);
    const later = (id: string, topic: string | null) => {
      const e = event(id);
      e.at = new Date(Date.parse(first.at) + 2).toISOString();
      e.message!.topicId = topic;
      return e;
    };
    await route(later("om_back", "topic"));
    expect(await jobs()).toHaveLength(1);
    await route(later("om_elsewhere", "different"));
    await route(later("om_unrelated", null));
    expect(await jobs()).toHaveLength(3);
  });

  it("关闭快速通道或换项目不继承旧授权，规则单独限额，换账号来源后不再投递", async () => {
    const { app, c, event, route, jobs, request, perform } = await setup(true, { perDay: 1 });
    await route(event("om_first", ["ou_lin", "ou_wang"]));
    await route(event("om_second", ["ou_wang"]));
    expect(await jobs()).toMatchObject([{ user: "lin", kind: "first-look" }]);
    app.config.members.assist.defaults.uses = ["own"];
    await perform((await jobs())[0].id);
    expect(request).not.toHaveBeenCalled();
    await createSpace(app, { id: "another", name: "项目 B", kind: "project" });
    const changed = await saveContext(app, { id: c.id, kind: "situation", spaceId: "another" });
    expect(changed.knobs.teamFirstLook).toBeFalsy();
    expect((await saveContext(app, { id: c.id, kind: "situation", spaceId: "demo" })).knobs.teamFirstLook).toBeFalsy();
    expect((await saveContext(app, { id: c.id, kind: "situation", knobs: { teamFirstLook: true } })).knobs.teamFirstLook).toBe(true);
    expect((await saveContext(app, { id: c.id, kind: "situation", knobs: { firstLook: false } })).knobs.teamFirstLook).toBeFalsy();
  });

  it("明确绑定的采集身份可用，成员已回答、未加入项目、已停用或今日次数用完时静默", async () => {
    const { app, event, route, jobs } = await setup(true);
    await run(app.db, "insert into lark_people(name,cli_open_id,bot_open_id,updated_at) values(?,?,?,?)", "同名成员", "ou_cli", "ou_lin", new Date().toISOString());
    await route({ ...event("om_first", ["ou_cli"]), via: "capture" });
    await route(event("om_wrong", ["ou_cli"]));
    await route(event("om_outside", ["ou_other"]));
    await updateUser(app, "wang", { disabled: true });
    await route(event("om_inactive", ["ou_wang"]));
    const e = event("om_done");
    await run(app.db, "insert into lark_messages(message_id,chat_id,thread_id,sender_id,create_ms) values(?,?,?,?,?)", "om_reply", "oc_demo", "om_done", "ou_cli", Date.parse(e.at) + 1);
    await route(e);
    app.config.members.assist.defaults.perDay = 1;
    await route(event("om_quota"));
    expect(await jobs()).toMatchObject([{ user: "lin", kind: "first-look" }]);
  });

  it("只有唯一且核实过的本人绑定能收卡，姓名匹配、重复身份、运行中换绑都跳过", async () => {
    const { app, event, route, jobs, request, perform, send } = await setup(true);
    await unlinkIdentity(app, "lark", "ou_lin");
    await linkIdentity(app, "lin", "lark", "ou_lin", { kind: "alias", verified: false });
    await route(event("om_name"));
    await linkIdentity(app, "lin", "lark", "ou_lin", { verified: true });
    await linkIdentity(app, "lin", "lark", "ou_another", { verified: true });
    await route(event("om_duplicate"));
    expect(await jobs()).toEqual([]);
    await unlinkIdentity(app, "lark", "ou_another");
    await route(event("om_change"));
    expect(await jobs()).toHaveLength(1);
    await perform((await jobs())[0].id, async () => {
      await unlinkIdentity(app, "lark", "ou_lin");
      await linkIdentity(app, "wang", "lark", "ou_lin", { verified: true });
    });
    expect(request).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("模型运行期间权限或规则改变、成员接手、没有完整答复、私卡失败都不转发", async () => {
    const { app, c, event, route, jobs, request, send, perform } = await setup(true);
    const task = async (id: string) => {
      await route(event(id));
      return (await jobs()).at(-1)!.id;
    };
    await perform(await task("om_removed"), () => removeMember(app, "demo", "lin"));
    await addMember(app, "demo", "lin");
    await perform(await task("om_answer"), () => run(app.db,
      "insert into lark_messages(message_id,chat_id,thread_id,sender_id,create_ms) values('om_replied','oc_demo','om_answer','ou_lin',?)", Date.now() + 1));
    await perform(await task("om_quiet"), undefined, "quiet");
    await perform(await task("om_escalate"), undefined, "escalate");
    await perform(await task("om_owner"), undefined, "owner");
    expect(request).not.toHaveBeenCalled();
    request.mockRejectedValueOnce(new Error("不能发私卡"));
    const failed = await task("om_err");
    await perform(failed);
    await perform(failed);
    expect(request).toHaveBeenCalledOnce();
    await perform(await task("om_off"), () => saveContext(app, { ...c, knobs: { teamFirstLook: false } }));
    expect(request).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(await jobs()).toHaveLength(7);
  });

  it("假 ACP 只为被点名成员跑一次，拿到可用结论后只发给该成员", async () => {
    const { app, route, event, jobs, request, send } = await setup(true);
    const server = await startServer(app, { port: 0, quiet: true });
    await startWorker(app);
    try {
      await route(event("om_live"));
      expect(await jobs()).toHaveLength(1);
      const r = await waitForRun(app, (await jobs())[0].id);
      expect(r, r.error ?? JSON.stringify(r.output)).toMatchObject({ status: "done", output: { delivered: { to: "ephemeral" } } });
      expect(request).toHaveBeenCalledOnce();
      expect(JSON.stringify(request.mock.calls[0][0])).toContain("快速结论 answered");
      expect(JSON.stringify(request.mock.calls[0][0])).not.toMatch(/PRIVATE|ou_owner/);
      expect(send).not.toHaveBeenCalled();
      expect(await jobs()).toHaveLength(1);
    } finally { stopWorker(); await server.close(); }
  }, 60_000);
});
