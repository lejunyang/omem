import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prefilterBatch } from "../../../../src/adapters/channels/lark/messages/lark-watch.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { gateItem } from "../../../../src/context/items/work/auto.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import type { Step } from "../../../../src/context/items/changes/change-step-store.ts";
import { appendToSource } from "../../../../src/context/sources/store.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createUser, getUser, linkIdentity, personalSpaceId, updateUser } from "../../../../src/core/users.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { decideScene, decisionReport, labelDecisions, sceneThreshold } from "../../../../src/kernel/asks/decision-log.ts";
import { DECISION_SCENES, isPersonal, PERSONAL_SCENES, type DecisionScene, type MyThreshold } from "../../../../src/kernel/asks/decision-scenes.ts";
import { setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";
import { previewDecisionPlan, readDecisionPlan } from "../../../../src/kernel/asks/plans/manage.ts";
import { createSession, SESSION_COOKIE } from "../../../../src/kernel/identity/login/sessions.ts";
import { setAssist } from "../../../../src/kernel/identity/member-assist.ts";
import { setMemberMentions } from "../../../../src/kernel/runs/mention-settings.ts";
import { saveContext } from "../../../../src/loops/intake/listen.ts";
import { followScenesFor, worthAsking } from "../../../../src/loops/flows/follow/plans.ts";
import { triage } from "../../../../src/loops/mentions/triage.ts";
import { testApp, testHome } from "../../../helpers.ts";

/** 判断的门槛按人（docs/v2/kernel/ai-models.md）：小林和小赵在同一个群里，各设各的；小吴没设过。 */
const chat = "oc_team", url = "/api/ai/decision/thresholds/mine", DAY = 86400_000;
let app: Awaited<ReturnType<typeof testApp>>;
let server: Awaited<ReturnType<typeof startServer>> | undefined;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

type Question = { type: string };
/** 主问题一律答 `choice`，是非题一律按 `yes` 的把握答是。 */
function fake(choice: string, p: number, yes = p) {
  setDecisionFetchForTests(async (_url, init) => {
    const { questions } = JSON.parse(String(init!.body)) as { questions: Record<string, Question> };
    return Response.json({ answers: Object.fromEntries(Object.entries(questions).map(([id, q]) => [id, q.type === "choice"
      ? { type: "choice", choice, probabilities: { [choice]: p } } : { type: "noul", noul: yes }])) });
  });
}
const mention = async (userId: string) => (await createRun(app, { kind: "mention", title: "有人找你", input: { chatId: chat, messageIds: ["om_1"] }, spaceId: personalSpaceId(userId), userId })).id;
async function judge(userId: string, needProgress = false) {
  const ref = await mention(userId);
  const { action, canProgress } = await triage(app, userId, { 消息: "项目 A 要回滚吗？" }, { ref, chatId: chat, needProgress });
  const stored = await all<{ scene: string; threshold: number; taken: string }>(app.db, "select scene,threshold,taken from decisions where ref=? and adopted=1 order by scene", ref);
  return { action, canProgress, stored: Object.fromEntries(stored.map((d) => [d.scene, d.threshold])) };
}
const set = (userId: string, thresholds: Partial<Record<DecisionScene, number>>) => updateUser(app, userId, { settings: { thresholds } });
async function call(userId: string, payload?: Record<string, unknown>) {
  server ??= await startServer(app, { port: 0, quiet: true });
  const headers = { cookie: `${SESSION_COOKIE}=${(await createSession(app, userId, { via: "link" })).token}`, "content-type": "application/json" };
  const r = await server.inject({ method: payload ? "PUT" : "GET", url, headers, ...(payload ? { payload } : {}) });
  const body = r.json() as { scenes: MyThreshold[]; error?: string };
  return { status: r.statusCode, body, of: (scene: string) => body.scenes.find((s) => s.scene === scene) };
}

beforeEach(async () => {
  app = await testApp(await testHome({ ai: { providers: [{ id: "demo", kind: "typesafe" }], decision: { provider: "demo", model: "first" } } }));
  setKey(app.home, "demo", "test-key");
  for (const [id, name] of [["lin", "小林"], ["zhao", "小赵"], ["wu", "小吴"]]) {
    await createUser(app, { id, name });
    await linkIdentity(app, id, "lark", `ou_${id}`, { kind: "alias", appId: "cli_test" });
  }
  app.config.mentions.members.allow = true;
  for (const id of ["lin", "zhao", "wu"]) await setMemberMentions(app, id, { enabled: true });
});
afterEach(async () => {
  setDecisionFetchForTests(null);
  await server?.close();
  server = undefined;
  app.db.close();
  await new Promise<void>((r) => setImmediate(r));
});

describe("取值", () => {
  it.each([false, true])("同一条消息各按各的门槛，记录里的门槛也是各自的；没设过的和本人一样跟着全局（分级 %s）", async (tiered) => {
    if (tiered) {
      app.config.ai.decision.routes = { triage: ["tiny"] };
      app.config.ai.decision.tiers = { tiny: { agree: "all", models: [{ provider: "demo", model: "first" }] } };
    }
    await set("lin", { triage: 0.8 });
    await set("zhao", { triage: 0.5 });
    fake("ignore", 0.7);
    expect(await judge("lin")).toMatchObject({ action: "notify", stored: { triage: 0.8 } });
    expect(await judge("zhao")).toMatchObject({ action: "ignore", stored: { triage: 0.5 } });
    for (const id of ["wu", "owner"]) expect(await judge(id)).toMatchObject({ action: "ignore", stored: { triage: 0.6 } });

    // 全局改了，只有没自己设过的跟着变。
    app.config.ai.decision.thresholds!.triage = 0.75;
    for (const id of ["wu", "owner"]) expect(await judge(id)).toMatchObject({ action: "notify", stored: { triage: 0.75 } });
    expect(await judge("lin")).toMatchObject({ action: "notify", stored: { triage: 0.8 } });
    expect(await judge("zhao")).toMatchObject({ action: "ignore", stored: { triage: 0.5 } });
  });

  it.each(["legacy", "shared"] as const)("能不能直接答复也按各自的门槛（%s 阶梯）", async (ladder) => {
    app.config.firstLook.ladder = ladder;
    await set("lin", { progress: 0.9 });
    fake("handle", 0.95, 0.8);
    expect(await judge("lin", true)).toMatchObject({ action: "handle", canProgress: false, stored: { progress: 0.9 } });
    expect(await judge("wu", true)).toMatchObject({ action: "handle", canProgress: true, stored: { progress: 0.7 } });
  });

  it("替他建事项、下一步问不问他、他自己的关注也按他的", async () => {
    const thresholds = async () => (await all<{ scene: string; threshold: number }>(app.db, "select scene,threshold from decisions order by at,id")).map((d) => [d.scene, d.threshold]);
    await set("lin", { item: 0.9, "step-ask": 0.7, watch: 0.9 });
    fake("keep", 0.8);
    const gate = async (userId: string) => gateItem(app, { kind: "todo", title: "核对项目 A 的验收单", why: "小王说周五要", runId: await mention(userId), creator: "assistant", userId });
    expect((await gate("lin")).keep).toBe(false);
    expect((await gate("wu")).keep).toBe(true);
    fake("ask", 0.75);
    const step = { step: "定要不要保留旧入口", done_when: "选好", who: "owner", change_id: "none" } as Step;
    const ask = async (userId: string) => (await worthAsking(app, await upsertItem(app, undefined, { title: "项目 A", spaceId: personalSpaceId(userId), userId }, "user"), step, await mention(userId), { refs: [] })).ask;
    expect(await ask("lin")).toBe(true);
    expect(await ask("wu")).toBe(false);
    fake("", 0, 0.2);
    const look = async (userId: string) => {
      const c = await saveContext(app, { userId, kind: "place", name: `${userId} 盯的群`, chats: [chat], knobs: { listen: "relevant", reply: "none", prefilter: true } });
      return prefilterBatch(app, c.conversationId!, [{ text: "稍等", meta: { speaker: "小王", externalId: "om_2", chatId: chat } }]);
    };
    expect(await look("lin")).toBeNull();
    expect(await look("wu")).toContain("不用看");
    expect(await thresholds()).toEqual([["item", 0.9], ["item", 0.6], ["step-ask", 0.7], ["step-ask", 0.8], ["watch", 0.9], ["watch", 0.6]]);
  });

  it("共享的场景不看任何人的；停用以后他的门槛不再起作用", async () => {
    // 存进去也不算：名单外的场景谁都按全局。
    await set("lin", { triage: 0.9, heartbeat: 0.9, "notify-known": 0.95 } as never);
    expect(await sceneThreshold(app, "triage", "lin")).toBe(0.9);
    for (const scene of Object.keys(DECISION_SCENES) as DecisionScene[]) {
      if (!isPersonal(scene)) expect(await sceneThreshold(app, scene, "lin"), scene).toBe(DECISION_SCENES[scene].default);
      expect(await sceneThreshold(app, scene, "owner"), scene).toBe(DECISION_SCENES[scene].default);
      expect(await sceneThreshold(app, scene, null), scene).toBe(DECISION_SCENES[scene].default);
    }
    expect(PERSONAL_SCENES).toEqual(["watch", "follow", "triage", "progress", "item", "step-ask"]);
    await updateUser(app, "lin", { disabled: true });
    expect(await sceneThreshold(app, "triage", "lin")).toBe(0.6);
  });

  it("看方案和先看影响都用他自己的门槛，本人看到的还是全局", async () => {
    fake("ignore", 0.7);
    await judge("lin");
    await set("lin", { triage: 0.8 });
    const threshold = async (userId: string) => (await readDecisionPlan({ app, userId, spaces: null }, { task: "triage" })).view.plan.combine.threshold;
    expect([await threshold("lin"), await threshold("wu"), await threshold("owner")]).toEqual([0.8, 0.6, 0.6]);
    const replay = await previewDecisionPlan({ app, userId: "lin", spaces: null }, { task: "triage", scope: "mine", add: [{ id: "rollback", instructions: "是不是问回滚？", pick: "ignore" }] });
    // 主问题的把握 0.7 不到他的 0.8，当时按 0.6 放过的这条会改成提醒他。
    expect(replay).toMatchObject({ recomputed: 1, transitions: [{ from: "ignore", to: "notify", count: 1 }] });
  });
});

describe("成员自己看和改", () => {
  it("只列现在在替他判的，写明默认和是不是自己设的，能改回默认", async () => {
    const first = await call("lin");
    expect(first.body.scenes.map((s) => s.scene)).toEqual(["triage", "item"]);
    expect(first.of("triage")).toMatchObject({ value: 0.6, default: 0.6, own: false, suggested: null });
    expect((await call("lin", { triage: 0.85 })).of("triage")).toMatchObject({ value: 0.85, default: 0.6, own: true });
    app.config.ai.decision.thresholds!.triage = 0.7;
    expect((await call("lin")).of("triage")).toMatchObject({ value: 0.85, default: 0.7 });
    expect((await call("wu")).of("triage")).toMatchObject({ value: 0.7, own: false });
    expect((await call("lin", { triage: null })).of("triage")).toMatchObject({ value: 0.7, own: false });
    expect((await getUser(app, "lin")).settings.thresholds).toBeUndefined();
    expect(await one(app.db, "select actor,target,detail from audit_events where action='decision-thresholds.self' order by id limit 1")).toEqual({ actor: "lin", target: "lin", detail: '{"triage":0.85}' });

    // 回复设成自动、开了例行推进、有自己在用的关注，才多出对应的几行。
    await setMemberMentions(app, "lin", { "reply.group": "auto" });
    await setAssist(app, { people: { lin: { routine: true, listen: true } } });
    const watch = { userId: "lin", kind: "place" as const, name: "小林盯的群", chats: [chat] };
    await saveContext(app, { ...watch, knobs: { listen: "relevant", reply: "none", prefilter: true, strictness: 0.7 } });
    expect((await call("lin")).body.scenes.map((s) => s.scene)).toEqual(["follow", "triage", "progress", "item", "step-ask"]);
    await saveContext(app, { ...watch, name: "小林盯的另一个群", knobs: { listen: "relevant", reply: "none", prefilter: true } });
    expect((await call("lin")).body.scenes.map((s) => s.scene)).toEqual(["watch", "follow", "triage", "progress", "item", "step-ask"]);
  });

  it("没开例行推进的，事项开着流程或关注时只列要不要来问他", async () => {
    expect(await followScenesFor(app, "lin")).toEqual([]);
    const item = await upsertItem(app, undefined, { title: "项目 A", spaceId: personalSpaceId("lin"), userId: "lin" }, "user");
    await run(app.db, "insert into item_flows(item_id,flow_id,definition,started_at,started_by,updated_at) values(?,'demo','{}',?,'lin',?)", item.id, ago(1), ago(1));
    expect(await followScenesFor(app, "lin")).toEqual(["step-ask"]);
    app.config.flows.follow.enabled = false;
    expect(await followScenesFor(app, "lin")).toEqual([]);
  });

  it("名单外的、别人的、超出范围的、没在替他判的都不收；本人和只读的人不走这里", async () => {
    for (const bad of [{ heartbeat: 0.7 }, { "notify-known": 0.9 }, { "output-check": 0.6 }, { userId: "zhao", triage: 0.9 }, { triage: 0.4 }, { triage: 1 }, { triage: "0.7" }])
      expect((await call("lin", bad)).status, JSON.stringify(bad)).toBe(400);
    expect((await call("lin", { watch: 0.9 })).status).toBe(409);
    expect((await getUser(app, "lin")).settings.thresholds).toBeUndefined();
    expect((await getUser(app, "zhao")).settings.thresholds).toBeUndefined();
    expect((await call("owner")).status).toBe(400);
    expect((await call("owner", { triage: 0.9 })).status).toBe(400);
    await createUser(app, { id: "ming", name: "小明", role: "viewer" });
    expect((await call("ming")).status).toBe(403);
    expect((await call("ming", { item: 0.9 })).status).toBe(403);
    expect(app.config.ai.decision.thresholds!.triage).toBe(0.6);
  });

  it("“有人找你”收回以后这一行不再列、也不收新的值，还能清掉自己设过的", async () => {
    await call("lin", { triage: 0.9 });
    app.config.mentions.members.allow = false;
    expect((await call("lin")).body.scenes.map((s) => s.scene)).toEqual(["item"]);
    expect((await call("lin", { triage: 0.8 })).status).toBe(409);
    expect((await call("lin", { triage: null })).status).toBe(200);
    expect((await getUser(app, "lin")).settings.thresholds).toBeUndefined();
  });
});

describe("按他自己的记录", () => {
  const lines = (sender: string, at: number, kind = "user") => run(app.db,
    "insert into lark_messages(message_id,chat_id,sender_id,sender_kind,sender_name,msg_type,content,create_ms) values(?,?,?,?,?,'text','我来看',?)", `om_${sender}_${at}`, chat, sender, kind, sender, at);
  const old = (id: string) => run(app.db, "update decisions set at=?, next_label_at='' where ref=?", ago(3), id);
  const label = async (ref: string) => (await one<{ label: string | null }>(app.db, "select label from decisions where ref=?", ref))!.label;
  const decided = async (userId: string, choice: string, p: number) => {
    fake(choice, p);
    const ref = await mention(userId);
    await triage(app, userId, { 消息: "项目 A" }, { ref, chatId: chat, needProgress: false });
    await old(ref);
    return ref;
  };

  it("判成不用管的看他自己后来有没有回，不看本人；提醒过的也看他自己的反应", async () => {
    await appendToSource(app, { kind: "chat", spaceId: personalSpaceId("lin"), uri: `lark:${chat}`, title: "项目 A", lines: ["周五验收"] });
    const asked = Date.now() - 4 * DAY;
    await run(app.db, "insert into lark_messages(message_id,chat_id,sender_id,sender_kind,sender_name,msg_type,content,create_ms) values('om_1',?,'ou_wang','user','小王','text','要回滚吗',?)", chat, asked);
    const [lin, zhao, wu] = [await decided("lin", "ignore", 0.9), await decided("zhao", "ignore", 0.9), await decided("wu", "ignore", 0.9)];
    // 本人和小林都回了，小赵没有。
    await lines("ou_owner", asked + 60_000, "owner");
    await lines("ou_lin", asked + 60_000);
    const notified = await decided("wu", "notify", 0.9), seen = await decided("wu", "notify", 0.9), told = await decided("zhao", "notify", 0.9);
    const notice = (userId: string, ref: string, readAt: string | null) => run(app.db, "insert into notifications(id,at,read_at,title,body,user_id,context) values(?,?,?,'有人找你','',?,?)", `n-${ref}`, ago(2.5), readAt, userId, JSON.stringify({ runId: ref }));
    await notice("wu", notified, null);
    await notice("wu", seen, ago(2.4));
    await notice("zhao", told, null);
    await lines("ou_zhao", Date.now() - 2.4 * DAY);
    await labelDecisions(app);
    expect([await label(lin), await label(zhao), await label(wu)]).toEqual(["needed", "unneeded", "unneeded"]);
    expect([await label(notified), await label(seen), await label(told)]).toEqual(["unneeded", "unclear", "needed"]);
  });

  it("建议只数他自己的；不够写明还差几条，也看不出别人的", async () => {
    const add = async (userId: string, n: number, p: number, needed: number) => {
      fake("ignore", p);
      for (let i = 0; i < n; i++) {
        const r = await decideScene(app, "triage", "虚构", { type: "choice", instructions: "怎么处理？", options: { ignore: "不用管", notify: "提醒" } }, { ref: await mention(userId), userId });
        await run(app.db, "update decisions set label=? where id=?", i < needed ? "needed" : "unneeded", r!.id);
      }
    };
    await add("zhao", 25, 0.95, 25);
    await add("lin", 17, 0.95, 0);
    const before = (await call("lin")).of("triage")!;
    expect(before).toMatchObject({ suggested: null, note: "再有 3 条看得出对错的记录，才能给建议。" });
    await add("lin", 5, 0.65, 5);
    expect((await call("lin")).of("triage")).toMatchObject({ suggested: 0.7, note: "按你最近 30 天的 22 条记录，可以考虑 0.7。" });
    // 别人再多的记录也不改他的；全局那份照旧数全部。
    await add("zhao", 5, 0.95, 5);
    expect((await call("lin")).of("triage")!.suggested).toBe(0.7);
    expect((await call("zhao")).of("triage")).toMatchObject({ suggested: null, note: "按你最近的记录，哪一档都会漏掉一些，先按现在的。" });
    expect((await call("wu")).of("triage")!.note).toContain("再有 20 条");
    expect((await call("lin")).of("item")!.note).toBe("这类判断事后看不出对错，算不出建议。");
    expect((await decisionReport(app)).scenes.find((s) => s.scene === "triage")).toMatchObject({ records: 52, labelledRiskyChoices: 52, suggested: null });
  });
});
