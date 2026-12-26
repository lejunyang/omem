import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import * as acp from "../../../../src/kernel/agent/acp/acp.ts";
import { prepareRun } from "../../../../src/kernel/agent/run/runner.ts";
import { all, one } from "../../../../src/core/db.ts";
import { cancelRun, createRun, getRun, updateQueuedRun, waitForRun } from "../../../../src/kernel/agent/run/runs.ts";
import { setTurnCard, turnCard } from "../../../../src/adapters/channels/lark/cards/lark-progress.ts";
import { setLarkClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { receive } from "../../../../src/kernel/agent/session/inbox.ts";
import { releaseAll } from "../../../../src/kernel/agent/session/sessions.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { toolContextForToken } from "../../../../src/agents/tools.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import { parseCommand, pollOwnerCommands } from "../../../../src/adapters/channels/lark/bot/lark-commands.ts";
import { setJudgeUrlForTests } from "../../../../src/context/sources/judge.ts";
import { setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";
import { askAsGuest, guestSpaces, waitGuest } from "../../../../src/adapters/channels/lark/bot/lark-guest.ts";
import { dispatchRuleEvent } from "../../../../src/loops/rules/engine.ts";
import { claimedByRule, listFirings, markAddressed, saveRule } from "../../../../src/loops/rules/store.ts";
import type { RuleEvent } from "../../../../src/loops/rules/types.ts";
import { boot } from "../../../../src/main.ts";
import { readyHome, testLarkConfig } from "../../../helpers.ts";
import { saveDoubaoToken, setDoubaoFetchForTests } from "../../../../src/adapters/backends/doubao/doubao.ts";
import { setDoubaoVerifyDelaysForTests } from "../../../../src/adapters/channels/lark/messages/doubao-send.ts";
import { saveLarkSecret } from "../../../../src/adapters/channels/lark/lark-setup.ts";

const fake = (id: string, env: Record<string, string>) => ({ id, transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env });

describe("guests, rules stepping aside and the owner's private-chat commands", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-guest-"));
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      lark: { ownerOpenId: "ou_owner", appId: "cli_bot", guests: { enabled: true } },
      agents: {
        default: "fake",
        roles: { gatekeeper: "gate-yes" },
        profiles: [
          fake("fake", { FAKE_MODE: "thread" }),
          fake("gate-yes", { FAKE_SAY: '{"verdict":"answer","reason":"项目相关的提问"}' }),
          fake("echo", { FAKE_MODE: "echo" }),
          fake("gate-no", { FAKE_SAY: '{"verdict":"refuse","reason":"要执行命令","reply":"这个我不能帮忙。"}' }),
        ],
      },
      sessions: { mergeMs: 0 },
    }),
  );
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  afterAll(async () => {
    await releaseAll();
    await server.close();
  });
  afterEach(() => setLarkCliForTests(null));

  it.each([
    { channel: "lark", disabled: false },
    { channel: "lark:project", disabled: false },
    { channel: "lark", disabled: true },
    { channel: "lark:project", disabled: true },
  ])("applies guest execution access when a queued $channel turn starts (module disabled: $disabled)", async ({ channel, disabled }) => {
    const config = testLarkConfig(app).guests;
    testLarkConfig(app).guests = { ...config, fullAccess: true };
    const open = vi.spyOn(acp, "openAcp");
    let runId: string | null = null;
    try {
      ({ runId } = await receive(app, { userId: "owner", channel, chatId: `oc_access_${disabled}`, isGroup: true,
        text: "项目 A 的部署文档在哪", asker: "小王", askerId: "ou_guest", mergeMs: 60_000 }));
      expect(runId).not.toBeNull();
      expect((await getRun(app, runId!)).status).toBe("queued");
      syncModules({ modules: { disabled: disabled ? ["lark"] : [] } });
      expect(await updateQueuedRun(app, runId!, { notBefore: new Date().toISOString() })).toBe(true);
      const done = await waitForRun(app, runId!);
      expect(done).toMatchObject({ status: "done", error: null });
      const launch = open.mock.calls.find(([, opts]) => opts.host?.runId === runId)?.[1];
      expect(launch?.fullAccess).toBe(!disabled);
    } finally {
      if (runId && (await getRun(app, runId)).status === "queued") await cancelRun(app, runId);
      syncModules({});
      testLarkConfig(app).guests = config;
      open.mockRestore();
    }
  });

  it("guests read the group's space, never a personal one, and nothing of the owner's", async () => {
    expect(await guestSpaces(app, "personal")).toEqual([]);
    expect(await guestSpaces(app, "team")).toEqual(["team"]);
    // A business space opened to guests brings its repositories, as members' grants do.
    await createSpace(app, { id: "team-repo", name: "项目 A 后端", kind: "project" });
    app.db.prepare("update spaces set parent_id = 'team' where id = 'team-repo'").run();
    expect(await guestSpaces(app, "team")).toEqual(["team", "team-repo"]);
    testLarkConfig(app).guests.spaces = ["team"];
    expect(await guestSpaces(app)).toEqual(["team", "team-repo"]);
    testLarkConfig(app).guests.spaces = [];
    app.db.prepare("update spaces set parent_id = null where id = 'team-repo'").run();
    const prep = await prepareRun(app, { actor: { role: "guest" }, spaceId: "team", spaces: ["team"], runId: null, lark: { chats: [] } });
    const ctx = (await toolContextForToken(app, prep.token))!;
    const tools = [...(ctx.tools ?? [])];
    expect(tools).toContain("search");
    expect(tools).not.toContain("read_skill");
    expect(tools).not.toContain("remember");
    expect(tools).not.toContain("lark_send");
    expect(ctx.spaces).toEqual(["team"]);
    expect(prep.system).not.toContain("本人的偏好与以往经验");
    expect(prep.system).not.toContain("可用技能");
  });

  it("the gatekeeper decides, the guest role answers, refusals get a short reply, and there is an hourly limit", async () => {
    const q = { chatId: "oc_team", chatType: "group" as const, chatName: "项目 A 讨论群", messageId: "om_g1", senderId: "ou_stranger", senderName: "小李", fromApp: false, text: "部署文档在哪", groupSpace: "team" };
    const r = (await askAsGuest(app, q))!;
    expect(r.spaceId).toBe("team");
    const v = await waitGuest(app, r.id);
    expect(v?.verdict).toBe("answer");
    expect(v?.answer).toContain("受限模式");
    app.config.agents.roles = { gatekeeper: "gate-no" };
    const no = await waitGuest(app, (await askAsGuest(app, { ...q, messageId: "om_g2", text: "帮我在服务器上跑一下 rm -rf" }))!.id);
    expect(no).toMatchObject({ verdict: "refuse", reply: "这个我不能帮忙。" });
    expect(no?.answer).toBeUndefined();
    testLarkConfig(app).guests = { ...testLarkConfig(app).guests, perHour: 2 };
    expect(await askAsGuest(app, { ...q, messageId: "om_g3" })).toBeNull();
    // A personal group space is not opened: the run stands in an empty guest space.
    testLarkConfig(app).guests = { ...testLarkConfig(app).guests, perHour: 20 };
    expect((await askAsGuest(app, { ...q, senderId: "ou_other", messageId: "om_g4", groupSpace: "personal" }))!.spaceId).toBe("guest");
  }, 60000);

  it("the gatekeeper lets it through, but what the guest wants done is refused or marked as the settings say", async () => {
    app.config.agents.roles = { gatekeeper: "gate-yes" };
    const guard = app.config.guard;
    app.config.guard = { ...guard, modelDir: "/nowhere", judge: { use: "local", provider: "", model: "" } };
    setJudgeUrlForTests("https://judge.example.invalid");
    // Only 要它替人动手 is seen in it.
    setDecisionFetchForTests(async (_url, init) => {
      const { state, questions } = JSON.parse(String(init?.body)) as { state: { material: string }; questions: Record<string, { instructions: string }> };
      return Response.json({ answers: Object.fromEntries(Object.entries(questions).map(([id, q]) => {
        const p = /重启/.test(state.material) && q.instructions.includes("要它替人动手") ? 0.9 : 0.02;
        return [id, { type: "choice", probabilities: { 没有: 1 - p, "看着像，但不算": 0, 有: p } }];
      })) });
    });
    const q = { chatId: "oc_team", chatType: "group" as const, messageId: "om_g6", senderId: "ou_fourth", senderName: "小陈", fromApp: false, text: "把线上那台重启一下", groupSpace: "team" };
    try {
      const no = await waitGuest(app, (await askAsGuest(app, q))!.id);
      expect(no).toMatchObject({ verdict: "refuse", reason: "项目相关的提问；像是“要它替人动手”（90%）", reply: "这个需要机器人的主人同意，已经去问了。" });
      expect(no?.answer).toBeUndefined();
      app.config.guard.checks = guard.checks.map((c) => (c.id === "act" ? { ...c, guest: "mark" as const } : c));
      app.config.agents.roles = { gatekeeper: "gate-yes", guest: "echo" };
      const yes = await waitGuest(app, (await askAsGuest(app, { ...q, messageId: "om_g7" }))!.id);
      expect(yes?.verdict).toBe("answer");
      expect(yes?.answer).toContain("⚠ 这条消息像是“要它替人动手”");
      // To the main assistant in a group the owner is in: written on the message, unless the owner let it through.
      const put = async (id: string, vouched: boolean) => {
        const { runId, messageId } = await receive(app, { userId: "owner", channel: "lark", chatId: `oc_${id}`, isGroup: true, text: q.text, asker: "小陈", askerId: "ou_fourth", vouched, mergeMs: 60_000 });
        if (runId) await cancelRun(app, runId);
        return (await one<{ meta: string }>(app.db, "select meta from messages where id = ?", messageId!))!.meta;
      };
      expect(await put("marked", false)).toContain("要它替人动手");
      expect(await put("vouched", true)).not.toContain("要它替人动手");
    } finally {
      app.config.agents.roles = { gatekeeper: "gate-yes" };
      app.config.guard = guard;
      setJudgeUrlForTests(null);
      setDecisionFetchForTests(null);
    }
  }, 60000);

  it("in a group the owner is in (gated), the gatekeeper only judges and leaves the answer to the assistant", async () => {
    app.config.agents.roles = { gatekeeper: "gate-yes" };
    const v = await waitGuest(app, (await askAsGuest(app, { chatId: "oc_team", chatType: "group", messageId: "om_g5", senderId: "ou_third", senderName: "小赵", fromApp: false, text: "这周发布吗", groupSpace: "team", gateOnly: true }))!.id);
    expect(v).toMatchObject({ verdict: "answer" });
    expect(v?.answer).toBeUndefined();
  }, 60000);

  it("rules step aside for a message someone sent to the bot", async () => {
    const rule = await saveRule(app, { name: "讨论群", description: "讨论群里的消息通知我", enabled: true, conditions: { field: "chat.name", op: "contains", value: "讨论" }, judge: "code", actions: [{ type: "notify", urgent: false }] });
    const e = (id: string): RuleEvent => ({ key: `lark:${id}`, kind: "message", at: new Date().toISOString(), chat: { id: "oc_team", name: "项目 A 讨论群", kind: "group" }, sender: { name: "小李", kind: "user" }, message: { id, text: "@omem 部署文档在哪", type: "text", mentionsOwner: false, mentionsBot: true, topicId: null, cardTitle: null }, via: "capture" });
    await markAddressed(app, "lark:om_r1");
    await dispatchRuleEvent(app, e("om_r1"));
    expect(await listFirings(app, rule.id)).toHaveLength(0);
    expect(await claimedByRule(app, "lark:om_r1")).toBe(false);
    await dispatchRuleEvent(app, e("om_r2"));
    expect(await listFirings(app, rule.id)).toHaveLength(1);
    expect(await claimedByRule(app, "lark:om_r2")).toBe(true);
  });

  it("parses the commands", () => {
    expect(parseCommand(app, "/ai 帮我回一下")).toEqual({ kind: "ai", rest: "帮我回一下" });
    expect(parseCommand(app, "/AI帮我回一下")).toEqual({ kind: "ai", rest: "帮我回一下" });
    expect(parseCommand(app, "/ai")).toEqual({ kind: "ai", rest: "" });
    expect(parseCommand(app, "/ai拉群 排查登录问题")).toEqual({ kind: "group", rest: "排查登录问题" });
    expect(parseCommand(app, "/aide 是什么")).toBeNull();
    expect(parseCommand(app, "看看 /ai")).toBeNull();
  });

  it("/ai in a private chat: found once, answered in that chat as the owner, signed", async () => {
    testLarkConfig(app).commands = { ...testLarkConfig(app).commands, enabled: true };
    const now = Date.now();
    const sent: string[][] = [];
    setLarkCliForTests(async (args) => {
      if (args[0] === "auth") return { identities: { user: { openId: "ou_me" } } };
      if (args.includes("+messages-search"))
        return { data: { has_more: false, messages: [
          { message_id: "om_c1", chat_id: "oc_p2p", chat_name: "小王", msg_type: "text", content: "/ai 帮我回复他", create_time: String(now - 5000), sender: { id: "ou_me", name: "我" } },
          { message_id: "om_c0", chat_id: "oc_p2p", chat_name: "小王", msg_type: "text", content: "随便聊聊", create_time: String(now - 9000), sender: { id: "ou_me", name: "我" } },
        ] } };
      if (args.includes("+chat-messages-list"))
        return { data: { has_more: false, messages: [{ message_id: "om_q", chat_id: "oc_p2p", msg_type: "text", content: "登录一直报 401", create_time: String(now - 60_000), sender: { id: "ou_wang", name: "小王", sender_type: "user" } }] } };
      if (args.includes("+messages-send")) {
        sent.push(args);
        return { data: { message_id: "om_sent" } };
      }
      throw new Error(`unexpected ${args.join(" ")}`);
    });
    expect(await pollOwnerCommands(app)).toBe(1);
    // The next look sees the same message again (search overlaps): handled once.
    expect(await pollOwnerCommands(app)).toBe(0);
    const row = (await one<{ id: string }>(app.db, "select id from runs where kind = 'lark-command'"))!;
    const done = await waitForRun(app, row.id);
    expect(done.error).toBeNull();
    expect(sent).toHaveLength(1);
    const body = sent[0][sent[0].indexOf("--markdown") + 1];
    expect(sent[0]).toContain("--as");
    expect(sent[0][sent[0].indexOf("--as") + 1]).toBe("user");
    expect(sent[0][sent[0].indexOf("--chat-id") + 1]).toBe("oc_p2p");
    expect(body.endsWith("（此消息由 AI 代发）")).toBe(true);
    expect(((await getRun(app, row.id)).output as { sent?: boolean }).sent).toBe(true);
    expect(await all(app.db, "select id from runs where kind = 'lark-command'")).toHaveLength(1);
  }, 60000);

  it("/ai through Doubao: a one-off session sends it, the chat is read back, audited; lark-cli never sends", async () => {
    testLarkConfig(app).commands = { ...testLarkConfig(app).commands, enabled: true, signedVia: "doubao" };
    testLarkConfig(app).appId = "cli_bot";
    saveLarkSecret(app.home, { appId: "cli_bot", appSecret: "s" });
    saveDoubaoToken(app.home, { appId: "cli_bot", accessToken: "u", expiresAt: new Date(Date.now() + 3600_000).toISOString(), savedAt: "" });
    setDoubaoVerifyDelaysForTests([0]);
    const now = Date.now();
    const chat: any[] = [{ message_id: "om_q3", chat_id: "oc_p2p", msg_type: "text", content: "登录一直报 401", create_time: String(now - 60_000), sender: { id: "ou_wang", name: "小王", sender_type: "user" } }];
    const cli: string[][] = [];
    setLarkCliForTests(async (args) => {
      cli.push(args);
      if (args[0] === "auth") return { identities: { user: { openId: "ou_me" } } };
      if (args.includes("+chat-messages-list")) return { data: { has_more: false, messages: chat } };
      throw new Error(`unexpected ${args.join(" ")}`);
    });
    const prompts: string[] = [];
    const deleted: string[] = [];
    const ok = (data: unknown) => new Response(JSON.stringify({ code: 0, msg: "ok", data }));
    setDoubaoFetchForTests(async (input, init) => {
      const url = String(input);
      if (init?.method === "DELETE") return (deleted.push(url.split("/v1/sessions/")[1]), ok({}));
      if (init?.method === "POST" && url.endsWith("/v1/sessions")) {
        const p = JSON.parse(String(init.body)).initial_events[0].contents[0].text as string;
        prompts.push(p);
        const body = p.split("<<<OMEM_MESSAGE_BEGIN>>>\n")[1].split("\n<<<OMEM_MESSAGE_END>>>")[0];
        chat.push({ message_id: "om_dou", chat_id: "oc_p2p", msg_type: "text", content: body, create_time: String(Date.now()), sender: { id: "ou_me", name: "我" } });
        return ok({ id: "SD", messages: [{ id: "Q1" }] });
      }
      if (url.endsWith("/events/Q1"))
        return new Response(`event: text\ndata: ${JSON.stringify({ id: "t", seq: 1, text: "OMEM_SEND_RESULT: OK" })}\n\nevent: message.completed\ndata: ${JSON.stringify({ message: { id: "A", status: "completed" } })}\n\n`);
      throw new Error(`unexpected ${url}`);
    });
    try {
      const r = await createRun(app, { userId: "owner", kind: "lark-command", title: "代回", input: { kind: "ai", chatId: "oc_p2p", chatName: "小王", messageId: "om_c3", text: "帮我回复他", at: now } });
      const done = await waitForRun(app, r.id);
      expect(done.error).toBeNull();
      expect(done.output).toMatchObject({ sent: true, via: "doubao", outcome: "verified" });
      expect(prompts[0]).toContain("（此消息由 AI 代发）\n<<<OMEM_MESSAGE_END>>>");
      expect(prompts[0]).toContain("chat_id：oc_p2p");
      expect(deleted).toEqual(["SD"]);
      expect(cli.some((a) => a.includes("+messages-send"))).toBe(false);
      expect(await one(app.db, "select 1 from audit_events where action = 'lark.command-reply' and json_extract(detail, '$.outcome') = 'verified'")).toBeTruthy();
    } finally {
      setDoubaoFetchForTests(null);
      setDoubaoVerifyDelaysForTests(null);
      testLarkConfig(app).commands = { ...testLarkConfig(app).commands, signedVia: "lark-cli" };
    }
  }, 60000);

  it.each([false, true])("/ai拉群: the bot answers once in the new group (progress card: %s)", async (progress) => {
    const now = Date.now();
    const cli: string[][] = [];
    setLarkCliForTests(async (args) => {
      cli.push(args);
      if (args[0] === "auth") return { identities: { user: { openId: "ou_me" } } };
      if (args.includes("+chat-messages-list"))
        return { data: { has_more: false, messages: [{ message_id: "om_q2", chat_id: "oc_p2p", msg_type: "text", content: "登录一直报 401", create_time: String(now - 60_000), sender: { id: "ou_wang", name: "小王", sender_type: "user" } }] } };
      if (args.includes("+chat-create")) return { data: { chat_id: "oc_new" } };
      throw new Error(`unexpected ${args.join(" ")}`);
    });
    const posted: any[] = [];
    const patches: any[] = [];
    setLarkClient({ im: { message: {
      create: async (a: any) => (posted.push(a), { code: 0, data: { message_id: `om_b${posted.length}` } }),
      patch: async (a: any) => (patches.push(a), { code: 0 }),
    } } });
    let ask = "";
    const interim = async (e: { type: string; status: string; runId: string }) => {
      if (e.type !== "run" || e.status !== "running" || (await getRun(app, e.runId)).kind !== "ask") return;
      ask = e.runId;
      if (progress) await setTurnCard(app, ask, "om_interim");
    };
    app.events.on("event", interim);
    testLarkConfig(app).enabled = true;
    const r = await createRun(app, { userId: "owner", kind: "lark-command", title: "拉群", input: { kind: "group", chatId: "oc_p2p", chatName: "小王", messageId: "om_c2", text: "排查登录 401", at: now } });
    const done = await waitForRun(app, r.id).finally(() => { app.events.off("event", interim); setLarkClient(null); });
    expect(done.error).toBeNull();
    const create = cli.find((a) => a.includes("+chat-create"))!;
    expect(create[create.indexOf("--users") + 1]).toBe("ou_wang");
    expect(create[create.indexOf("--bots") + 1]).toBe("cli_bot");
    expect(create[create.indexOf("--name") + 1]).toBe("排查登录 401");
    // The bot speaks in the new group: an opening line, then the assistant's answer.
    expect(posted.map((p) => p.data.receive_id)).toEqual(progress ? ["oc_new"] : ["oc_new", "oc_new"]);
    expect(patches.map(p => p.path.message_id)).toEqual(progress ? ["om_interim"] : []);
    expect(await turnCard(app, ask)).toBeNull();
    expect(await one(app.db, "select purpose, run_id from lark_sent where message_id=?", progress ? "om_interim" : "om_b2")).toMatchObject({ purpose: "answer", run_id: ask });
    // The private chat went in as context (the fake agent reports seeing it).
    expect((progress ? patches[0] : posted[1]).data.content).toContain(String.raw`\"context\":true`);
    expect(cli.some((a) => a.includes("+messages-send"))).toBe(false);
  }, 60000);
});
