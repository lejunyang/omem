import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as db from "../../../src/core/db.ts";
import { forgetReaders } from "../../../src/kernel/identity/chat-readers.ts";
import { scopesFor } from "../../../src/kernel/identity/features.ts";
import { storeConnection } from "../../../src/kernel/identity/vault.ts";
import { getRun, stopWorker } from "../../../src/kernel/agent/run/runs.ts";
import { threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { setLarkCliForTests } from "../../../src/adapters/channels/lark/lark-cli.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { routeWatchedMessages } from "../../../src/adapters/channels/lark/messages/lark-watch.ts";
import { saveContext, type ListenContext } from "../../../src/loops/intake/listen.ts";
import { lastSkip, memberRunBlock, setBotInChatForTests } from "../../../src/loops/intake/listen-member.ts";
import { runListenTriage, setListenTriageForTests, TRIAGE_KIND } from "../../../src/loops/intake/listen-triage.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { setAssist } from "../../../src/kernel/identity/member-assist.ts";
import { createApiToken, createUser, linkIdentity, OWNER, personalSpaceId } from "../../../src/core/users.ts";
import { routineToday } from "../../../src/context/items/members/member-routine.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";
import { grant } from "../rules/members/own-fixture.ts";

/**
 * Team work, phase 2 (docs/v2/context/team-work.md 第 3、6 节): a member's own 关注 — who may have one, which
 * groups, that its runs are his and its replies only drafts to him through the bot — and a group read
 * by several people's 关注 triaged once per batch.
 */
describe("成员的观察，同一个群只分诊一次", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-listen-member-"));
  // A backend without a per-person login: a shared one, so a member's runs have an account source here.
  writeFileSync(join(home, "config.json"), JSON.stringify({ agents: { default: "alternate", profiles: [{ id: "alternate", transport: "acp", command: process.execPath, args: ["-e", ""], model: "m1" }] } }));
  const app = await testApp(home);
  testLarkConfig(app).ownerOpenId = "ou_owner";
  testLarkConfig(app).appId = "cli_test";
  await createUser(app, { id: "ann", name: "小安" });
  await createUser(app, { id: "bob", name: "小周" });
  await linkIdentity(app, "ann", "lark", "ou_ann");
  await linkIdentity(app, "bob", "lark", "ou_bob");
  const at = () => new Date().toISOString();
  const brief = { handle: ["线上报错"], skip: [], valid: "有依据", at: at(), confirmedAt: at() };
  // Groups: oc_cap ann captures herself; oc_bot has the bot and ann; oc_out has the bot, not ann; oc_dm is a private chat.
  for (const id of ["oc_cap", "oc_bot", "oc_out", "oc_two"]) await run(app.db, "insert into lark_chat_member_sync(chat_id, checked_at, ok) values(?,?,1)", id, at());
  await run(app.db, "insert into kv(key, value) values('lark_member_cursor:ann:oc_cap', ?)", JSON.stringify({ lastTime: 0, lastIds: [] }));
  for (const [chat, user] of [["oc_bot", "ann"], ["oc_out", "bob"], ["oc_dm", "ann"]]) await run(app.db, "insert into lark_chat_members(chat_id, user_id, listed_at) values(?,?,?)", chat, user, at());
  await run(app.db, "insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at,origin_key,meta) values('s_dm','personal','chat','lark:oc_dm','私聊','h','',?,?,'lark:chat:oc_dm','{\"chatKind\":\"p2p\"}')", at(), at());
  setBotInChatForTests(async (id) => id === "oc_bot" || id === "oc_out" || id === "oc_dm");
  // What the bot posts, and to whom.
  const posted: { to: string; type: string; content: string }[] = [];
  let n = 0;
  setLarkClient({
    im: {
      message: {
        create: async (p: { params: { receive_id_type: string }; data: { receive_id: string; msg_type: string; content: string } }) => (posted.push({ to: p.data.receive_id, type: p.data.msg_type, content: p.data.content }), { code: 0, data: { message_id: `om_bot${++n}` } }),
        reply: async () => ({ code: 0, data: { message_id: `om_bot${++n}` } }),
        get: async () => ({ code: 0, data: { items: [{ chat_id: "oc_cap" }] } }),
      },
    },
  } as never);
  const msg = (id: string, text: string, extra: Record<string, unknown> = {}) => ({ id, time: String(Date.now()), sender: "小王", senderId: "ou_wang", text, ...extra });
  const runsOf = (kind: string, lane?: string) => all<{ id: string; user_id: string; space_id: string; input: string; status: string }>(app.db, `select id, user_id, space_id, input, status from runs where kind = ?${lane ? " and lane = ?" : ""} order by created_at`, kind, ...(lane ? [lane] : []));
  const place = (userId: string, name: string, chats: string[], knobs: Partial<ListenContext["knobs"]> = {}) => saveContext(app, { kind: "place", userId, name, chats, brief, knobs: { reply: "draft", ...knobs } });

  beforeEach(async () => {
    app.config.members.assist.people = {};
    forgetReaders(app);
    setListenTriageForTests(null);
    await run(app.db, "update runs set status = 'done' where status = 'queued'");
    await run(app.db, "update listen_contexts set status = 'paused'");
  });
  afterAll(() => {
    setBotInChatForTests(null);
    setListenTriageForTests(null);
    setLarkCliForTests(null);
    setLarkClient(null);
    stopWorker();
    app.db.close();
    try { rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* Windows may still hold a file. */ }
  });

  it("关注页：成员要有“观察自己的群”，只看得到、改得了自己的；本人只能看成员的", async () => {
    const { startServer } = await import("../../../src/app/http/server.ts");
    const server = await startServer(app, { port: 0, quiet: true });
    const tokens = { ann: await createApiToken(app, "ann", "test"), bob: await createApiToken(app, "bob", "test") };
    const as = (who: "ann" | "bob" | null, method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown) =>
      server.inject({ method, url, ...(payload ? { payload: payload as object } : {}), headers: who ? { authorization: `Bearer ${tokens[who]}` } : {} });
    try {
      // Not given: the page and the group list are closed to him.
      expect((await as("ann", "GET", "/api/listen")).statusCode).toBe(403);
      expect((await as("ann", "GET", "/api/listen/chats")).statusCode).toBe(403);
      expect((await as("ann", "POST", "/api/listen", { name: "x", chats: ["oc_cap"], knobs: { reply: "none" } })).statusCode).toBe(403);
      await setAssist(app, { people: { ann: { listen: true } } });
      // The groups she may watch: the one she captures, the bot's group she is in; not a group without her, not a private chat.
      const chats = (await as("ann", "GET", "/api/listen/chats")).json().chats as { id: string; via: string }[];
      expect(chats.map((c) => [c.id, c.via]).sort()).toEqual([["oc_bot", "bot"], ["oc_cap", "capture"]]);
      const bad = async (chat: string, why: RegExp) => {
        const r = await as("ann", "POST", "/api/listen", { name: "x", chats: [chat], knobs: { reply: "none" } });
        expect(r.statusCode).toBe(403);
        expect(r.json().error ?? r.json().message).toMatch(why);
      };
      await bad("oc_dm", /只能关注群/);
      await bad("oc_out", /不在这个群里/);
      // Replies only as drafts: going direct is refused.
      expect((await as("ann", "POST", "/api/listen", { name: "x", chats: ["oc_cap"], brief, knobs: { reply: "auto" } })).statusCode).toBe(400);
      const made = await as("ann", "POST", "/api/listen", { name: "小安的值班群", chats: ["oc_cap", "oc_bot"], brief, knobs: { reply: "draft", meetings: "listen" } });
      expect(made.statusCode).toBe(200);
      const id = made.json().id as string;
      expect(made.json()).toMatchObject({ userId: "ann", readonly: false, person: "小安", knobs: { reply: "draft", meetings: "off" } });
      // Her list: hers only, no “someone looks for you” of the owner.
      expect((await as("ann", "GET", "/api/listen")).json().map((c: { id: string }) => c.id)).toEqual([id]);
      expect((await as("ann", "PUT", `/api/listen/${id}`, { knobs: { strictness: 0.8 } })).json().knobs.strictness).toBe(0.8);
      expect((await as("ann", "PUT", `/api/listen/${id}`, { chats: ["oc_cap", "oc_out"] })).statusCode).toBe(403);
      // Another member, given it too, does not see hers.
      expect((await as("bob", "GET", "/api/listen")).statusCode).toBe(403);
      await setAssist(app, { people: { ann: { listen: true }, bob: { listen: true } } });
      expect((await as("bob", "GET", "/api/listen")).json()).toEqual([]);
      expect((await as("bob", "GET", `/api/listen/${id}`)).statusCode).toBe(404);
      expect((await as("bob", "PUT", `/api/listen/${id}`, { name: "改名" })).statusCode).toBe(404);
      expect((await as("bob", "DELETE", `/api/listen/${id}`)).statusCode).toBe(404);
      // The owner: his page lists his own; a member's he reads in 设置 → 成员, and cannot change.
      const mine = (await as(null, "GET", "/api/listen")).json() as { id: string; kind: string }[];
      expect(mine.map((c) => c.kind)).toContain("default");
      expect(mine.map((c) => c.id)).not.toContain(id);
      expect((await as(null, "GET", `/api/listen/${id}`)).json().context).toMatchObject({ id, readonly: true, person: "小安" });
      expect((await as(null, "PUT", `/api/listen/${id}`, { name: "改名" })).statusCode).toBe(403);
      expect((await as(null, "POST", `/api/listen/${id}/coach`)).statusCode).toBe(403);
      const ctx = { app, actor: "agent" as const, role: "assistant", userId: "ann", spaceId: personalSpaceId("ann"), spaces: null, tools: null, runId: null };
      expect((await callTool(ctx, "set_chat_watch", { context: id, reply: "auto" })).isError).toBe(true);
      expect((await callTool(ctx, "set_chat_watch", { context: id, chats: ["oc_out"] })).isError).toBe(true);
      expect((await callTool({ ...ctx, userId: "bob" }, "set_chat_watch", { context: id, remove: true })).isError).toBe(true);
      expect((await callTool(ctx, "set_chat_watch", { context: id, batch_minutes: 12 })).isError).toBe(false);
      const coaching = await as("ann", "POST", `/api/listen/${id}/coach`);
      expect(coaching.statusCode).toBe(200);
      const coach = { ...ctx, runId: String(coaching.json().runId), role: "listen-coach" };
      const scenes = [{ name: "回归检查", when: "有人询问结果", reply: "yes" }];
      expect((await callTool({ ...coach, userId: "bob" }, "submit_playbook", { scenes })).isError).toBe(true);
      const handIn = await callTool(coach, "submit_playbook", { scenes });
      expect(handIn.isError, handIn.text).toBe(false);
      expect(await one(app.db, "select space_id from sources where title like '%的经验'")).toMatchObject({ space_id: personalSpaceId("ann") });
      const members = (await as(null, "GET", "/api/members/ann/listen")).json();
      expect(members).toMatchObject({ allowed: true });
      expect(members.contexts.map((c: { id: string; readonly: boolean }) => [c.id, c.readonly])).toEqual([[id, true]]);
      expect((await as("ann", "GET", "/api/members/ann/listen")).statusCode).toBe(403);
      expect((await as("ann", "POST", `/api/listen/${id}/learn`, { chats: ["oc_cap"], days: 2 })).statusCode).toBe(403);
      // Follow-ups kept by this person can also be edited through the watch endpoint.
      const follow = { kind: "situation", name: "演练", note: "跟进下一次演练", trigger: { event: "message" },
        conditions: { field: "message.text", op: "contains", value: "演练开始" }, judge: "code" };
      expect((await as("ann", "POST", "/api/listen", follow)).statusCode).toBe(403);
      await grant(app, "ann", "rules.own");
      await grant(app, "ann", "rules.own.ai");
      expect((await as("ann", "POST", "/api/listen", { ...follow, chats: ["oc_out"] })).statusCode).toBe(403);
      expect((await as("ann", "POST", "/api/listen", { ...follow, knobs: { reply: "auto" } })).statusCode).toBe(400);
      const draft = await as("ann", "POST", "/api/listen", follow);
      expect(draft.statusCode, draft.body).toBe(200);
      expect(draft.json()).toMatchObject({ userId: "ann", kind: "situation", spaceId: personalSpaceId("ann") });
      const url = `/api/listen/${draft.json().id}`, rule = `/api/rules/${encodeURIComponent(draft.json().ruleId)}`;
      const mineRules = async () => (await as("ann", "GET", "/api/rules/personal")).json().rules;
      expect(await mineRules()).toMatchObject([{ canEdit: true, follow: { spaceId: personalSpaceId("ann"), note: follow.note } }]);
      expect((await as("bob", "PUT", rule, { enabled: false })).statusCode).toBe(404);
      expect((await as("ann", "PUT", rule, { name: "季度演练", enabled: false })).json()).toMatchObject({ name: "季度演练", enabled: false });
      expect((await as("bob", "PUT", url, { status: "paused" })).statusCode).toBe(404);
      expect((await as(null, "DELETE", url)).statusCode).toBe(403);
      expect((await as("ann", "PUT", url, { status: "paused" })).json()).toMatchObject({ userId: "ann", status: "paused" });
      await grant(app, "ann", "rules.own.ai", null);
      expect(await mineRules()).toMatchObject([{ canEdit: false, firings: [] }]);
      expect((await as("ann", "DELETE", rule)).statusCode).toBe(403);
      expect((await as("ann", "PUT", rule, { enabled: true })).statusCode).toBe(403);
      expect((await as("ann", "PUT", url, { status: "active" })).statusCode).toBe(403);
      expect((await as("ann", "DELETE", url)).statusCode).toBe(403);
      await grant(app, "ann", "rules.own.ai");
      expect((await as("ann", "DELETE", rule)).json()).toEqual({ ok: true });
      expect((await as("ann", "GET", url)).statusCode).toBe(404);
      const second = await as("ann", "POST", "/api/listen", follow);
      expect((await as("ann", "DELETE", `/api/listen/${second.json().id}`)).json()).toEqual({ ok: true });
      await grant(app, "ann", "rules.own.ai", null);
      await grant(app, "ann", "rules.own", null);
      // Taken back: his page closes again.
      await setAssist(app, { people: { ann: { listen: false } } });
      expect((await as("ann", "GET", "/api/listen")).statusCode).toBe(403);
      await setAssist(app, { people: { ann: { listen: true } } });
      expect((await as("ann", "DELETE", `/api/listen/${id}`)).json()).toEqual({ ok: true });
    } finally {
      await server.close();
    }
  });

  it("成员的关注按他自己的身份跑：他的空间、本人给他的 AI 账号来源，算进他每天的次数", async () => {
    await setAssist(app, { people: { ann: { listen: true, perDay: 1 } } });
    expect(await memberRunBlock(app, { userId: "ann", kind: "place" })).toBeNull();
    const c = await place("ann", "小安的值班群", ["oc_cap"]);
    expect(await routeWatchedMessages(app, "oc_cap", "值班群", [msg("om_m1", "线上报错了")])).toBe(1);
    // One 关注 on the group: its batch goes as before, no triage.
    expect(await runsOf(TRIAGE_KIND)).toEqual([]);
    const [r] = await runsOf("ask", c.conversationId!);
    expect(r).toMatchObject({ user_id: "ann", space_id: personalSpaceId("ann") });
    expect(JSON.parse(r.input)).toMatchObject({ routine: true, accountUses: ["own", "shared"] });
    expect(await routineToday(app, "ann")).toBe(1);
    // More in the same batch costs nothing; past his daily cap a new batch is not started, and his page says why.
    expect(await routeWatchedMessages(app, "oc_cap", "值班群", [msg("om_m2", "还是报错")])).toBe(1);
    expect(await runsOf("ask", c.conversationId!)).toHaveLength(1);
    await run(app.db, "update runs set status = 'done' where id = ?", r.id);
    expect(await routeWatchedMessages(app, "oc_cap", "值班群", [msg("om_m3", "又报错")])).toBe(0);
    expect(await runsOf("ask", c.conversationId!)).toHaveLength(1);
    expect((await lastSkip(app, "ann"))?.reason).toMatch(/每天 1 次的上限/);
    // The switch taken back: his 关注 stops taking messages.
    await setAssist(app, { people: { ann: { listen: false, perDay: 12 } } });
    expect(await routeWatchedMessages(app, "oc_cap", "值班群", [msg("om_m4", "再报错")])).toBe(0);
    expect((await lastSkip(app, "ann"))?.reason).toContain("观察自己的群");
  });

  it("成员的关注只经机器人回复，回复先作为草稿发给他自己确认", async () => {
    await setAssist(app, { people: { ann: { listen: true } } });
    const c = await place("ann", "小安的答疑群", ["oc_cap"]);
    await run(app.db, "insert or ignore into lark_messages(message_id,chat_id,sender_name,sender_kind,content,create_ms) values('om_q1','oc_cap','小王','user','接口 502 了',?)", Date.now());
    await routeWatchedMessages(app, "oc_cap", "答疑群", [msg("om_q1", "接口 502 了")]);
    const [r] = await runsOf("ask", c.conversationId!);
    const handler = (await toolContextForToken(app, issueToolToken({ runId: r.id, spaceId: personalSpaceId("ann"), spaces: null, tools: null, actor: "agent", userId: "ann", larkChats: ["oc_cap", "oc_bot"], larkDraft: true })))!;
    posted.length = 0;
    const out = await callTool(handler, "lark_send", { reply_to: "om_q1", markdown: "我看看日志" });
    expect(out.text).toContain("已作为草稿发给小安确认");
    expect(out.isError).toBe(false);
    // Nothing went to the group: one card, to her in private, only she may press it.
    expect(posted.map((p) => [p.to, p.type])).toEqual([["ou_ann", "interactive"]]);
    expect(await one<{ allowed: string; chat_id: string | null }>(app.db, "select allowed, chat_id from card_interactions where purpose = 'watch-draft' or (purpose = 'ask' and (select json_extract(context,'$.handler') from asks where id=json_extract(card_interactions.payload,'$.askId')) = 'watch-draft') order by created_at desc limit 1")).toEqual({ allowed: JSON.stringify(["ou_ann"]), chat_id: null });
    // Not another group (though the run may post there), and no cards at all.
    expect((await callTool(handler, "lark_send", { chat_id: "oc_bot", markdown: "顺便说一句" })).text).toContain("成员的关注只能在它的群里回复文字");
    expect((await callTool(handler, "lark_card", { chat_id: "oc_cap", title: "卡", blocks: [{ markdown: "x" }] })).text).toContain("不可用");
    expect(posted).toHaveLength(1);
    // The run gets the reply tool only as his own 关注's turn; a member's other runs do not have it.
    const { prepareRun } = await import("../../../src/kernel/agent/run/runner.ts");
    const toolsOf = async (lark: { chats: string[]; draft?: boolean; ownWatch?: boolean }, runId: string | null) =>
      (await toolContextForToken(app, (await prepareRun(app, { actor: { role: "assistant" }, spaceId: personalSpaceId("ann"), runId, userId: "ann", lark })).token))!.tools!;
    expect((await toolsOf({ chats: ["oc_cap"], draft: true, ownWatch: true }, r.id)).has("lark_send")).toBe(true);
    expect((await toolsOf({ chats: ["oc_cap"], draft: true }, r.id)).has("lark_send")).toBe(false);
    // A run of hers outside the 关注 may not call it, whatever it was given.
    const other = (await toolContextForToken(app, issueToolToken({ runId: null, spaceId: personalSpaceId("ann"), spaces: null, tools: null, actor: "agent", userId: "ann", larkChats: ["oc_cap"], larkDraft: true })))!;
    expect((await callTool(other, "lark_send", { chat_id: "oc_cap", markdown: "x" })).text).toContain("不可用");
  });

  it("几个人的关注读同一个群：每一批只分诊一次，结果分到各自的关注，只有要处理的才开始处理", async () => {
    await setAssist(app, { people: { ann: { listen: true } } });
    const owner = await place(OWNER, "值班群（本人）", ["oc_bot"]);
    const ann = await place("ann", "值班群（小安）", ["oc_bot"], { reply: "none" });
    await routeWatchedMessages(app, "oc_bot", "值班群", [msg("om_j1", "支付回调超时了")]);
    await routeWatchedMessages(app, "oc_bot", "值班群", [msg("om_j2", "谁能看下")]);
    // Each 关注 has the messages, no handling yet: one triage for the group's batch, run by the owner (no team space here).
    for (const c of [owner, ann]) expect((await threadMessages(app, c.conversationId!)).filter((m) => m.role === "user").map((m) => m.meta.externalId)).toEqual(["om_j1", "om_j2"]);
    for (const c of [owner, ann]) expect(await runsOf("ask", c.conversationId!)).toEqual([]);
    const triages = await runsOf(TRIAGE_KIND);
    expect(triages).toHaveLength(1);
    expect(triages[0].user_id).toBe(OWNER);
    expect(JSON.parse(triages[0].input).messageIds).toHaveLength(4);
    // The triage sees only the 关注 and the messages, once each.
    let seen: { contexts: string[]; messages: string[] } | null = null;
    setListenTriageForTests(({ contexts, messages }) => {
      seen = { contexts: contexts.map((c) => c.id).sort(), messages: messages.map((m) => m.id) };
      return [{ context: owner.id, handle: true, messages: ["om_j1"], reason: "支付是本人值班的" }, { context: ann.id, handle: false, reason: "和小安负责的无关" }];
    });
    // 同时到达的消息按排队顺序看。四条会话记录只读一批，两个会话各找一次关注。
    await run(app.db, "update messages set created_at = ? where run_id = ?", at(), triages[0].id);
    const batch = await getRun(app, triages[0].id);
    const reads = vi.spyOn(db, "all"), lookups = vi.spyOn(db, "one");
    let out;
    try {
      out = await runListenTriage({ app, run: batch, signal: new AbortController().signal, event: () => {}, output: () => {} });
      expect({
        messages: reads.mock.calls.filter(([, sql]) => sql.includes("from messages where run_id")).length,
        contexts: lookups.mock.calls.filter(([, sql]) => sql.includes("from listen_contexts where conversation_id")).length,
      }).toEqual({ messages: 1, contexts: 2 });
    } finally {
      reads.mockRestore();
      lookups.mockRestore();
    }
    await run(app.db, "update runs set status = 'done' where id = ?", triages[0].id);
    expect(seen).toEqual({ contexts: [owner.id, ann.id].sort(), messages: ["om_j1", "om_j2"] });
    expect(out.triage).toEqual(expect.arrayContaining([expect.objectContaining({ context: owner.id, handle: true, by: "triage" }), expect.objectContaining({ context: ann.id, handle: false })]));
    // Only the owner's 关注 starts handling, with the message the triage gave it; hers is told why it was left.
    expect(await runsOf("ask", ann.conversationId!)).toEqual([]);
    const [handling] = await runsOf("ask", owner.conversationId!);
    expect(handling.user_id).toBe(OWNER);
    expect(out.handed).toEqual([handling.id]);
    const inOwner = await threadMessages(app, owner.conversationId!);
    expect(inOwner.find((m) => m.meta.externalId === "om_j1")!.meta.triaged).toBe(triages[0].id);
    expect(inOwner.find((m) => m.role === "assistant")!.text).toContain("分诊跳过这 1 条");
    expect((await threadMessages(app, ann.conversationId!)).find((m) => m.role === "assistant")!.text).toContain("和小安负责的无关");
    // A message naming her is hers whatever the triage would say; each message is still handled once.
    setListenTriageForTests(() => [{ context: owner.id, handle: false, reason: "不是本人的" }, { context: ann.id, handle: false, reason: "不用看" }]);
    await routeWatchedMessages(app, "oc_bot", "值班群", [msg("om_j3", "@小安 你那边的接口", { mentions: ["ou_ann"] }), msg("om_j1", "支付回调超时了")]);
    const next = (await runsOf(TRIAGE_KIND)).find((t) => t.status === "queued")!;
    expect(JSON.parse(next.input).messageIds).toHaveLength(2);
    expect(next.user_id).toBe(OWNER);
    const again = await runListenTriage({ app, run: await getRun(app, next.id), signal: new AbortController().signal, event: () => {}, output: () => {} });
    expect(again.triage?.find((t: { context: string }) => t.context === ann.id)).toMatchObject({ handle: true, by: "host" });
    const [hers] = await runsOf("ask", ann.conversationId!);
    expect(hers).toMatchObject({ user_id: "ann", space_id: personalSpaceId("ann") });
    expect(JSON.parse(hers.input)).toMatchObject({ routine: true, triaged: next.id });
  });

  it("一个人在同一个群有几个关注：照旧，不分诊", async () => {
    const a = await place(OWNER, "值班群 A", ["oc_two"]);
    const b = await place(OWNER, "值班群 B", ["oc_two"], { reply: "none" });
    await routeWatchedMessages(app, "oc_two", "两个关注的群", [msg("om_t1", "部署失败")]);
    expect((await runsOf(TRIAGE_KIND)).filter((t) => t.status === "queued")).toEqual([]);
    expect(await runsOf("ask", a.conversationId!)).toHaveLength(1);
    expect(await runsOf("ask", b.conversationId!)).toHaveLength(1);
  });

  it("成员自己采集到的群消息进他的关注，每条消息仍只处理一次", async () => {
    await setAssist(app, { people: { ann: { listen: true } } });
    const c = await place("ann", "小安采集的群", ["oc_cap"], { reply: "none" });
    await storeConnection(app, { userId: "ann", provider: "lark", accountId: "on_ann", accountName: "小安", scopes: scopesFor("lark", ["messages"]), accessToken: "at_ann", refreshToken: "rt_ok", expiresIn: 7200, refreshExpiresIn: 604800 });
    const { setChatCapture } = await import("../../../src/kernel/identity/connections/connections.ts");
    await setChatCapture(app, "ann", { group: true });
    const sent = Date.now() - 60_000;
    const m = (id: string, text: string, i: number) => ({ message_id: id, chat_id: "oc_cap", msg_type: "text", content: JSON.stringify({ text }), create_time: String(sent + i * 1000), sender: { id: "ou_wang", name: "小王" } });
    setLarkCliForTests(async (args) => {
      if (args.includes("+chat-list")) return { ok: true, data: { chats: [{ chat_id: "oc_cap", name: "值班群", chat_mode: "group" }] } };
      return { ok: true, data: { has_more: false, messages: [m("om_c1", "订单页白屏", 0), m("om_c2", "刷新也不行", 1)] } };
    });
    const { captureForMember } = await import("../../../src/adapters/channels/lark/lark-member-capture.ts");
    expect(await captureForMember(app, "ann")).toBe(2);
    const got = async () => (await threadMessages(app, c.conversationId!)).filter((x) => x.role === "user").map((x) => x.meta.externalId);
    expect(await got()).toEqual(["om_c1", "om_c2"]);
    expect(await runsOf("ask", c.conversationId!)).toHaveLength(1);
    // The same message seen again (the owner's capture, the bot's event): not handed in twice.
    await routeWatchedMessages(app, "oc_cap", "值班群", [msg("om_c1", "订单页白屏")]);
    expect(await got()).toEqual(["om_c1", "om_c2"]);
  });
});
