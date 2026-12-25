// The readers of stored history that used to read `app.config.lark` themselves (L1b-3): who the settings name as the
// owner or a member (ownerSubject, batchPeople, blocker-facts chatFacts) and which owner messages were sent for them
// (decision-log, notify-outcome, owner-notification-knowledge). Each case states the answer the old expression gave;
// with the Feishu module on, and off, the readers give the same. The file uses only the readers' public entries, so
// the same cases also run against the code before the change.
import { seqEach, seqMap } from "../../../src/core/seq.ts";
import { rmSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../src/core/app.ts";
import { one, run } from "../../../src/core/db.ts";
import { addMember, createUser, linkIdentity } from "../../../src/core/users.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { DEFAULT_SIGNATURE } from "../../../src/adapters/channels/lark/module/config.ts";
import { setDisabledModules } from "../../../src/kernel/modules/switch.ts";
import { setKey } from "../../../src/kernel/agent/ai/ai-keys.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { labelDecisions } from "../../../src/kernel/asks/decision-log.ts";
import { resetDecisionCooldownForTests, setDecisionFetchForTests } from "../../../src/kernel/asks/decision.ts";
import { labelOutcomes } from "../../../src/kernel/asks/notify-outcome.ts";
import { notify } from "../../../src/kernel/asks/notify.ts";
import { ownerKnowsBackgroundNotification } from "../../../src/kernel/asks/owner-notification-knowledge.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { noteOwnerId, ownerSubject } from "../../../src/context/sources/people-work.ts";
import { batchPeople, personKey } from "../../../src/context/sources/profiles.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { addMaterials } from "../../../src/context/items/work/materials.ts";
import { itemFacts } from "../../../src/loops/flows/blocker-facts.ts";
import { testApp, testLarkConfig, type TestLarkConfig } from "../../helpers.ts";

type Bot = TestLarkConfig["bots"][number];
const bot = (id: string, extra: Partial<Bot>): Bot => ({ id, appId: `cli_${id.replace(/-/g, "")}`, agent: "assistant", enabled: true, ...extra });
const BOTS = [bot("helper", { ownerOpenId: "ou_boss_helper" }), bot("wang-bot", { ownerOpenId: "ou_wang_bot", userId: "wang" })];
const MODES = [["开", []], ["关", ["lark"]]] as const;
const DAY = 86400_000;

const apps: App[] = [];
async function setup(modules: readonly string[]) {
  const app = await testApp(); apps.push(app);
  setDisabledModules([...modules]);
  return app;
}
afterEach(() => {
  setDisabledModules([]);
  setDecisionFetchForTests(null);
  resetDecisionCooldownForTests();
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
  return setImmediate();
});

describe.each(MODES)("配置主体（飞书模块%s）", (_mode, modules) => {
  it("ownerSubject：kv 优先，否则主应用主体；没有身份行也认；缺主应用主体时不拿额外机器人主体顶替", async () => {
    const app = await setup(modules);
    expect(await one(app.db, "select 1 from identities where channel like 'lark%'")).toBeUndefined();
    // Before: `kv || app.config.lark?.ownerOpenId`.
    testLarkConfig(app).ownerOpenId = "ou_boss";
    expect(await ownerSubject(app)).toBe(`person:${await personKey(app, "ou_boss")}`);
    testLarkConfig(app).bots = BOTS;
    testLarkConfig(app).ownerOpenId = undefined;
    expect(await ownerSubject(app)).toBeNull();
    testLarkConfig(app).ownerOpenId = "";
    expect(await ownerSubject(app)).toBeNull();
    await noteOwnerId(app, "ou_seen");
    expect(await ownerSubject(app)).toBe(`person:${await personKey(app, "ou_seen")}`);
    testLarkConfig(app).ownerOpenId = "ou_boss";
    expect(await ownerSubject(app)).toBe(`person:${await personKey(app, "ou_seen")}`);
  });

  it("batchPeople：去掉主应用主体和本批标成本人的发送者，额外机器人主体照旧留着", async () => {
    const app = await setup(modules);
    const source = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_batch", title: "项目 A", text: "虚构会话" });
    const said = [["ou_boss", "user"], ["ou_boss", "user"], ["ou_boss", "user"], ["ou_wang", "user"], ["ou_wang", "user"], ["ou_boss_helper", "user"], ["ou_lin", "user"], ["ou_lin", "owner"]];
    await seqEach(said, ([sender, kind], i) => run(app.db, "insert into lark_messages(message_id,chat_id,sender_id,sender_kind,content,create_ms,source_id,line) values(?,?,?,?,?,?,?,?)",
      `om_batch_${i}`, "oc_batch", sender, kind, `第 ${i + 1} 句`, Date.now() - (10 - i) * 60_000, source.id, i + 1));
    const people = async () => (await batchPeople(app, source.id, 1, { userId: "owner" })).map((p) => p.id);
    // Before: `[app.config.lark?.ownerOpenId, ...owner-kind senders]` left out.
    expect(await people()).toEqual(["ou_boss", "ou_wang", "ou_boss_helper"]);
    testLarkConfig(app).ownerOpenId = "ou_boss";
    testLarkConfig(app).bots = BOTS;
    expect(await people()).toEqual(["ou_wang", "ou_boss_helper"]);
    testLarkConfig(app).ownerOpenId = undefined;
    expect(await people()).toEqual(["ou_boss", "ou_wang", "ou_boss_helper"]);
  });

  it("chatFacts：本人的事项认主应用主体和不写用户的额外机器人主体，成员的事项只认归他的额外机器人主体和他的身份", async () => {
    const app = await setup(modules);
    await createUser(app, { name: "小王", id: "wang" });
    await createSpace(app, { id: "proj", name: "项目 A" });
    await addMember(app, "proj", "wang", "editor");
    testLarkConfig(app).bots = BOTS;
    const since = new Date(Date.now() - DAY).toISOString();
    const chat = async (space: string, chatId: string, userId: string) => {
      const source = await upsertSource(app, { spaceId: space, kind: "chat", uri: `lark:${chatId}`, title: `群 ${chatId}`, text: "虚构会话" });
      const item = await upsertItem(app, undefined, { title: `${userId} 的事项`, spaceId: space, userId }, "user");
      await addMaterials(app, item.id, [{ kind: "source", ref: source.id }], userId);
      const lines = [["ou_boss", "user", "主应用主体说的"], ["ou_boss_helper", "user", "助手机器人里的本人说的"], ["ou_wang_bot", "user", "小王在他的机器人里说的"],
        ["ou_wang_main", "user", "小王用主机器人的身份说的"], ["ou_other", "user", "别人说的"], ["ou_cli", "owner", "标成本人的"]];
      await seqEach(lines, ([sender, kind, text], i) => run(app.db, "insert into lark_messages(message_id,chat_id,sender_id,sender_kind,content,create_ms,source_id,line) values(?,?,?,?,?,?,?,?)",
        `om_${chatId}_${i}`, chatId, sender, kind, text, Date.now() - (10 - i) * 60_000, source.id, i + 1));
      return async () => (await itemFacts(app, item, since, new Date().toISOString())).flatMap((f) => f.summary.startsWith("本人在关联群说：") ? [f.summary.slice(8)] : []).sort();
    };
    const owners = await chat("personal", "oc_owner", "owner");
    const wangs = await chat("proj", "oc_proj", "wang");
    // Before: identities, then `ownerOpenId` for the owner's items, then each bot whose `userId ?? OWNER` is the item's user.
    expect(await owners()).toEqual(["助手机器人里的本人说的", "标成本人的"].sort());
    testLarkConfig(app).ownerOpenId = "ou_boss";
    expect(await owners()).toEqual(["主应用主体说的", "助手机器人里的本人说的", "标成本人的"].sort());
    expect(await wangs()).toEqual(["小王在他的机器人里说的"]);
    await linkIdentity(app, "wang", "lark", "ou_wang_main", { kind: "alias" });
    expect(await wangs()).toEqual(["小王在他的机器人里说的", "小王用主机器人的身份说的"].sort());
    testLarkConfig(app).bots = [];
    expect(await owners()).toEqual(["主应用主体说的", "标成本人的"].sort());
    expect(await wangs()).toEqual(["小王用主机器人的身份说的"]);
  });
});

// The owner messages the signature readers see, per configured signature, and whether the old expressions took each
// as the owner's own: `anywhere` for decision-log and notify-outcome (SQL `? = '' or instr(content, ?) = 0`), `end`
// for owner-notification-knowledge (`!signature || !text.trimEnd().endsWith(signature)`).
type Case = { text: string; anywhere: boolean; end: boolean };
const SIGNATURES: [string, string, Case[]][] = [
  ["默认署名", DEFAULT_SIGNATURE, [
    { text: "本人答复", anywhere: true, end: true },
    { text: `已核对\n\n${DEFAULT_SIGNATURE}`, anywhere: false, end: false },
    { text: `已核对\n\n${DEFAULT_SIGNATURE}\n `, anywhere: false, end: false },
    { text: `${DEFAULT_SIGNATURE} 之后本人补了一句`, anywhere: false, end: true },
  ]],
  ["自定义署名", " 由助理代回 ", [
    { text: "本人答复", anywhere: true, end: true },
    { text: "已核对，由助理代回", anywhere: false, end: false },
    { text: "已核对，由助理代回\n ", anywhere: false, end: false },
    { text: "由助理代回之后本人补了一句", anywhere: false, end: true },
    { text: `已核对\n\n${DEFAULT_SIGNATURE}`, anywhere: true, end: true },
  ]],
  ["空署名", "  ", [
    { text: "本人答复", anywhere: true, end: true },
    { text: `已核对\n\n${DEFAULT_SIGNATURE}`, anywhere: true, end: true },
  ]],
];

describe.each(MODES)("代发署名（飞书模块%s）", (_mode, modules) => {
  it.each(SIGNATURES)("decision-log 分诊忽略：一天内本人亲手回复才算（%s）", async (_name, sig, cases) => {
    const app = await setup(modules);
    testLarkConfig(app).commands.signature = sig;
    for (const [i, c] of cases.entries()) {
      const chat = `oc_ignore_${i}`, ms = Date.now() - 3 * DAY;
      await run(app.db, "insert into lark_messages(message_id,chat_id,create_ms,content) values(?,?,?,'虚构提问')", `ask_${i}`, chat, ms);
      await run(app.db, "insert into lark_messages(message_id,chat_id,create_ms,sender_kind,content) values(?,?,?,'owner',?)", `reply_${i}`, chat, ms + 3600_000, c.text);
      const r = await createRun(app, { userId: "owner", kind: "mention", title: "虚构运行", input: { channel: "lark", chatId: chat, messageIds: [`ask_${i}`] } });
      await run(app.db, `insert into decisions(id,at,scene,"by",question,material,probabilities,choice,taken,threshold,ref) values(?,?,'triage','测试','{}','{}','{}','ignore','ignore',0.6,?)`,
        `d_${i}`, new Date(Date.now() - 2.1 * DAY).toISOString(), r.id);
    }
    await labelDecisions(app);
    const labels = await seqMap(cases, async (_, i) => (await one<{ label: string }>(app.db, "select label from decisions where id = ?", `d_${i}`))?.label);
    expect(labels).toEqual(cases.map((c) => c.anywhere ? "needed" : "unneeded"));
  });

  it.each(SIGNATURES)("notify-outcome：通知后一天内本人在来源群亲手发言才算处理了（%s）", async (_name, sig, cases) => {
    const app = await setup(modules);
    testLarkConfig(app).commands.signature = sig;
    const at = new Date(Date.now() - 72 * 3600_000).toISOString();
    for (const [i, c] of cases.entries()) {
      const source = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: `lark:oc_outcome_${i}`, title: `群 ${i}`, text: "排期" });
      await run(app.db, "insert into notifications(id,at,title,body,user_id,context) values(?,?,?,'','owner',?)", `n_${i}`, at, `n_${i}`, JSON.stringify({ sourceRefs: [`src:${source.id}#L1`] }));
      await run(app.db, "insert into lark_messages(message_id,chat_id,sender_kind,content,create_ms) values(?,?,'owner',?,?)", `own_${i}`, `oc_outcome_${i}`, c.text, Date.parse(at) + 3600_000);
    }
    await labelOutcomes(app);
    const outcomes = await seqMap(cases, async (_, i) => (await one<{ outcome: string }>(app.db, "select outcome from notifications where id = ?", `n_${i}`))?.outcome);
    expect(outcomes).toEqual(cases.map((c) => c.anywhere ? "acted" : "unread"));
  });

  it.each(SIGNATURES)("owner-notification-knowledge：末尾带署名的本人消息不当作本人说的（%s）", async (_name, sig, cases) => {
    const app = await setup(modules);
    testLarkConfig(app).commands.signature = sig;
    app.config.notify.quietStart = app.config.notify.quietEnd = 0;
    app.config.ai.providers = [{ id: "example", name: "测试决策", kind: "openai", backends: [] }];
    app.config.ai.decision = { provider: "example", model: "", fallback: "general", gatekeeper: true };
    setKey(app.home, "example", "example-key");
    const model = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(JSON.stringify({ answers: [{ type: "predicate", name: "q", probability: 0.95 }] })));
    setDecisionFetchForTests(model);
    await seqEach(cases, (c, i) => run(app.db, "insert into lark_messages(message_id,chat_id,sender_kind,content,create_ms) values(?,'oc_other','owner',?,?)",
      `om_owner_${i}`, `APP-1234${i} 第${i}条：${c.text}`, Date.now() - i * 60_000));
    const r = await createRun(app, { userId: "owner", kind: "heartbeat", title: "后台巡检" });
    const n = await notify(app, { userId: "owner", title: "项目 A 已恢复", body: `登录检查 ${cases.map((_, i) => `APP-1234${i}`).join("、")} 已通过。`, runId: r.id, agentInitiated: true }, { push: false });
    await ownerKnowsBackgroundNotification(app, n);
    expect(model).toHaveBeenCalledOnce();
    const material = String(model.mock.calls[0][1]?.body);
    for (const [i, c] of cases.entries()) expect(material.includes(`第${i}条`), `${i} ${JSON.stringify(c.text)}`).toBe(c.end);
  });
});

// The settings schema always gives these readers a whole `lark` section (its defaults when config.json has none,
// covered above). A section it would not give, set behind its back, is read as nothing configured and the default
// signature: no reader throws, none recognises more people. (Before, the readers without `?.` threw here.)
describe.each(MODES)("原始段缺失或写错（飞书模块%s）", (_mode, modules) => {
  it("六处都不抛错：主体当没配，署名用默认，不多认人", async () => {
    const app = await setup(modules);
    const raw = app.config as unknown as Record<string, unknown>;
    const source = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_raw", title: "项目 A", text: "虚构会话" });
    const item = await upsertItem(app, undefined, { title: "本人的事项", spaceId: "personal", userId: "owner" }, "user");
    await addMaterials(app, item.id, [{ kind: "source", ref: source.id }], "owner");
    const at = Date.now() - 3 * DAY;
    await run(app.db, "insert into lark_messages(message_id,chat_id,create_ms,content) values('raw_ask','oc_raw',?,'虚构提问')", at);
    for (const [i, sender] of ["ou_boss", "ou_boss", "ou_boss_helper"].entries())
      await run(app.db, "insert into lark_messages(message_id,chat_id,sender_id,sender_kind,content,create_ms,source_id,line) values(?,'oc_raw',?,'user',?,?,?,?)",
        `raw_${i}`, sender, `${sender} 说的`, Date.now() - (5 - i) * 60_000, source.id, i + 1);
    await run(app.db, "insert into lark_messages(message_id,chat_id,sender_kind,content,create_ms) values('raw_signed','oc_raw','owner',?,?)", `已核对\n\n${DEFAULT_SIGNATURE}`, at + 3600_000);
    const r = await createRun(app, { userId: "owner", kind: "mention", title: "虚构运行", input: { channel: "lark", chatId: "oc_raw", messageIds: ["raw_ask"] } });
    const notice = new Date(at).toISOString();
    await run(app.db, "insert into notifications(id,at,title,body,user_id,context) values('raw_n',?,'raw_n','','owner',?)", notice, JSON.stringify({ sourceRefs: [`src:${source.id}#L1`] }));
    await run(app.db, `insert into decisions(id,at,scene,"by",question,material,probabilities,choice,taken,threshold,ref) values('raw_d',?,'triage','测试','{}','{}','{}','ignore','ignore',0.6,?)`,
      new Date(Date.now() - 2.1 * DAY).toISOString(), r.id);
    app.config.ai.providers = [{ id: "example", name: "测试决策", kind: "openai", backends: [] }];
    app.config.ai.decision = { provider: "example", model: "", fallback: "general", gatekeeper: true };
    setKey(app.home, "example", "example-key");
    const model = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(JSON.stringify({ answers: [{ type: "predicate", name: "q", probability: 0.95 }] })));
    setDecisionFetchForTests(model);
    await run(app.db, "insert into lark_messages(message_id,chat_id,sender_kind,content,create_ms) values('raw_known','oc_other','owner',?,?)", `APP-12399 已办好\n\n${DEFAULT_SIGNATURE}`, Date.now());
    const background = await notify(app, { userId: "owner", title: "项目 A 已恢复", body: "登录检查 APP-12399 已通过。", runId: (await createRun(app, { userId: "owner", kind: "heartbeat", title: "后台巡检" })).id, agentInitiated: true }, { push: false });
    const since = new Date(Date.now() - DAY).toISOString();
    for (const value of [undefined, null, 42, "ou_boss", ["ou_boss"], { ownerOpenId: 42, bots: "ou_boss_helper", commands: { signature: 7 } }, { bots: [null, { ownerOpenId: "ou_boss_helper", userId: 3 }], commands: "x" }]) {
      if (value === undefined) delete raw.lark;
      else raw.lark = value;
      expect(await ownerSubject(app)).toBeNull();
      expect((await batchPeople(app, source.id, 1, { userId: "owner" })).map((p) => p.id)).toEqual(["ou_boss", "ou_boss_helper"]);
      expect((await itemFacts(app, item, since, new Date().toISOString())).filter((f) => f.summary.startsWith("本人在关联群说："))).toEqual([]);
      await run(app.db, "update decisions set label = null, next_label_at = '' where id = 'raw_d'");
      await run(app.db, "update notifications set outcome = null where id = 'raw_n'");
      await labelDecisions(app);
      await labelOutcomes(app);
      expect((await one<{ label: string }>(app.db, "select label from decisions where id = 'raw_d'"))?.label).toBe("unneeded");
      expect((await one<{ outcome: string }>(app.db, "select outcome from notifications where id = 'raw_n'"))?.outcome).toBe("unread");
      expect(await ownerKnowsBackgroundNotification(app, background)).toBe(false);
      expect(model).not.toHaveBeenCalled();
    }
  });
});
