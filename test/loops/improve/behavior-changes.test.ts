import { seqFilter, seqMap } from "../../../src/core/seq.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerAsk, getAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { findSkill, readSkill, readSkillFile, saveSkill, saveSkillFile, setSkillStatus, skillEditedByOwner, skillWriter } from "../../../src/kernel/agent/prompt/specs.ts";
import { decideSkill } from "../../../src/loops/improve/replay-skills.ts";
import { commitLibrary } from "../../../src/core/git.ts";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { addMessage, createThread, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { roleOverlay } from "../../../src/kernel/agent/prompt/builtin-roles.ts";
import { getContext, saveContext } from "../../../src/loops/intake/listen.ts";
import { playbookOf } from "../../../src/loops/intake/listen-cases.ts";
import { addNotificationSink, deferNotification, listNotifications, releaseLater } from "../../../src/kernel/asks/notify.ts";
import { larkNotificationOutlet } from "../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { handleCardAction } from "../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { askCard, registerLarkAsks } from "../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { larkChannelInstance } from "../../../src/adapters/channels/lark/channel/instance.ts";
import { registerChannel } from "../../../src/kernel/channels/registry.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { deleteRule, findRule, listRules, saveRule } from "../../../src/loops/rules/store.ts";
import { behaviorChangeView, ownerPresent, ownerSaid, recentChanges, settleOldChanges, skillMarks } from "../../../src/loops/improve/behavior-changes.ts";
import { applyProposal } from "../../../src/context/profiles/proposals/apply.ts";
import { createProposal } from "../../../src/context/profiles/proposals/store.ts";
import { pendingActions, pendingProfileProposals } from "../../../src/context/items/pending.ts";
import { all, run } from "../../../src/core/db.ts";
import { createApiToken, createUser, personalSpaceId } from "../../../src/core/users.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";

describe("Agent behavior changes", () => {
  let app: Awaited<ReturnType<typeof testApp>>;
  beforeEach(async () => { app = await testApp(); app.config.notify.laterTimes = ["18:00"]; }, 45_000);
  afterEach(() => app.db.close());
  afterEach(() => new Promise<void>(resolve => setImmediate(resolve)));
  const notices = async () => seqFilter(await listNotifications(app, "owner"), async (n) => n.askId && (await getAsk(app, n.askId)).handler === "behavior-change");
  const pending = async () => seqFilter(await notices(), async (n) => (await getAsk(app, n.askId!)).status === "pending");
  const ctxFor = async (input: Record<string, unknown> = {}, kind: Parameters<typeof createRun>[1]["kind"] = "ask"): Promise<ToolContext> => ({ userId: "owner", app, runId: (await createRun(app, { userId: "owner", kind, title: "测试这轮的处理", input, spaceId: "personal" })).id, actor: "agent", spaceId: "personal", spaces: null, tools: null });
  /** The one thing a notice offers: 撤回. */
  const click = (askId: string, choice = 0, by = "owner") => answerAsk(app, askId, { choice, by });
  const tool = async (ctx: ToolContext, name: string, args: object) => {
    const result = await callTool(ctx, name, args);
    expect(result.isError, result.text).toBe(false);
    return result.text;
  };

  it("核对原发起人、受益人、会话和发言人，代办不能冒用本人的原话", async () => {
    const member = (await createUser(app, { id: "member", name: "成员" })).id;
    const chat = (userId: string) => createThread(app, { userId, channel: "web", spaceId: personalSpaceId(userId) });
    const own = await chat("owner"), theirs = await chat(member);
    const text = "把技能 project-a 改成先核对再写结论";
    const turn = async (thread = own, meta: Record<string, unknown> = {}) => (await ctxFor({
      conversationId: thread.id, messageIds: [await addMessage(app, thread.id, "user", text, null, meta)],
    })).runId!;
    const match = async (id: string, expected = false) => {
      expect(await ownerPresent(app, id)).toBe(expected);
      expect(await ownerSaid(app, id, text)).toBe(expected);
    };
    await match(await turn(), true);
    await match(await turn(theirs));
    await match(await turn(own, { userId: member }));
    await match(await turn(own, { agentReport: true }));
    await match(await turn(own, { command: true }));
    const delegated = await turn();
    await run(app.db, "update runs set beneficiary_id=? where id=?", member, delegated);
    await match(delegated);
    const child = await turn();
    const parent = await createRun(app, { userId: member, kind: "ask", title: "成员的会话" });
    await run(app.db, "update runs set user_id=null, beneficiary_id=null, parent_id=? where id=?", parent.id, child);
    await match(child);
    const triggered = await turn();
    await run(app.db, "update runs set trigger=? where id=?", JSON.stringify({ via: "chat", by: { key: "user:member" } }), triggered);
    await match(triggered);
    const wake = await turn();
    await run(app.db, "update runs set trigger=? where id=?", JSON.stringify({ via: "chat", followUp: "wake" }), wake);
    await match(wake);
  });

  it("folds a second write into the same notice: what differs first, why, one link, and 撤回 restores the earliest bytes", async () => {
    await saveSkill(app, { name: "project-a", description: "做法", body: "保持不变\n\n起初写法", files: { "references/a.md": "旧附件" } }, "user");
    const conv = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    const request = "把技能 project-a 改成先核对再写结论";
    const m = await addMessage(app, conv.id, "user", request);
    const args = { name: "project-a", description: "做法", attach: false, owner_request: request, change_reason: "检查放在结论前" };
    await tool(await ctxFor({ conversationId: conv.id, messageIds: [m] }), "save_skill", { ...args, change_effect: "以前先写结论再核对 → 现在先核对两处数字再写结论。", body: "保持不变\n\n中间写法", files: { "references/a.md": "中间附件" } });
    const firstAsk = (await pending())[0].askId;
    await tool(await ctxFor({ conversationId: conv.id, messageIds: [m] }), "save_skill", { ...args, change_effect: "- 核对不过时停下来问你，不再自己猜。", body: "保持不变\n\n最终写法", files: { "references/b.md": "新附件" } });
    const [n] = await pending();
    expect(await pending()).toHaveLength(1);
    expect(n.askId).toBe(firstAsk);
    // The owner is in the conversation that made it and reads it in the reply: the notice stays on the web, no card of its own.
    expect(n).toMatchObject({ urgency: "silent", title: "按你说的改了技能「project-a」" });
    expect(n.held).toBeFalsy();
    const paragraphs = n.body.split("\n\n");
    // The first sentence is what will differ: a digest of the day can take it as it is.
    expect(paragraphs[0]).toBe("以前先写结论再核对 → 现在先核对两处数字再写结论。");
    expect(paragraphs[1]).toBe(`为什么改：检查放在结论前（你说的“${request}”）`);
    expect(paragraphs[2]).toBe("之后又改了 1 次：\n- 核对不过时停下来问你，不再自己猜（检查放在结论前）");
    expect(paragraphs[3]).toBe(`已经生效，不用处理；觉得不对 7 天内可以撤回。[看完整对照](#/ui/${n.askId})`);
    expect(n.body).not.toMatch(/现在的全文|\d+ 段|个文件|测试这轮的处理|起初写法|references/);
    // Nothing waits on the owner: not a question in a conversation, not in “等你处理”.
    expect(await listAsks(app)).toHaveLength(0);
    expect((await pendingActions(app, "owner")).some((p) => p.askId === n.askId)).toBe(false);
    expect((await getAsk(app, n.askId!)).options).toEqual([{ label: "撤回", style: "default" }]);
    const view = (await behaviorChangeView(app, n.askId!))!;
    expect(view).toMatchObject({ runs: 2, undo: 0, notes: [{ effect: "以前先写结论再核对 → 现在先核对两处数字再写结论。", reason: "检查放在结论前" }, { effect: "核对不过时停下来问你，不再自己猜。" }] });
    expect(JSON.stringify(view.files)).toContain("起初写法");
    expect(JSON.stringify(view.files)).not.toContain("中间写法");
    await expect(click(n.askId!, 0, "member")).rejects.toThrow("只有本人");
    await expect(click(n.askId!, 1)).rejects.toThrow("没有这个选项");
    await click(n.askId!);
    expect(readSkill(app, "project-a").body).toContain("起初写法");
    expect(readSkillFile(app, "project-a", "references/a.md")).toBe("旧附件");
    expect(readSkill(app, "project-a").files).not.toContain("references/b.md");
    expect((await threadMessages(app, conv.id)).filter((m) => m.meta.behaviorReverted)).toMatchObject([{ text: expect.stringContaining("本人撤回了这次改动") }]);
    expect(await releaseLater(app, new Date(), { now: true })).toBe(0);
  });

  it("已经告诉过本人的改动后来又改回原样，再说一声", async () => {
    await saveSkill(app, { name: "project-a", description: "做法", body: "原来的写法" }, "user");
    const write = async (body: string) => tool(await ctxFor(), "save_skill", { name: "project-a", description: "做法", body, attach: false });
    await write("新的写法");
    await releaseLater(app, new Date(), { now: true });
    await write("原来的写法");
    expect(await pending()).toHaveLength(0);
    expect((await listNotifications(app, "owner")).map((n) => n.title)).toContain("技能「project-a」的改动撤回了");
  });

  it("stands in for an agent that did not say what differs: a new skill's own description (in use at once), a draft profile named as one, the rule behind the run", async () => {
    const ctx = await ctxFor({ rule: { id: "rule-x", name: "报警处理" } }, "agent");
    // `draft` is no longer a way to save a skill: what an agent saves is in use, told, and can be taken back.
    await tool(ctx, "save_skill", { name: "alarm-notes", description: "处理某一类报警时照着查：先看最近的发布，再看日志里的第一条错误", body: "## 步骤\n\n先看发布", attach: false, draft: true, change_reason: "同一类报警这周处理了三次，每次都从头查" });
    const [n] = await pending();
    expect(n).toMatchObject({ title: "新建了技能「alarm-notes」", urgency: "later", held: 1 });
    expect(readSkill(app, "alarm-notes").status).toBe("active");
    expect(n.body.split("\n\n")).toEqual([
      "处理某一类报警时照着查：先看最近的发布，再看日志里的第一条错误。",
      "为什么建：同一类报警这周处理了三次，每次都从头查（规则「报警处理」的一次处理）",
      `已经生效，不用处理；觉得不对 7 天内可以撤回。[看完整对照](#/ui/${n.askId})`,
    ]);
    // An hour has not passed: the touch-up goes into the notice of the new skill, which stays “新建了”.
    await tool(ctx, "save_skill", { name: "alarm-notes", description: "处理某一类报警时照着查：先看最近的发布，再看日志里的第一条错误", body: "## 步骤\n\n先看发布\n\n## 失败时\n\n找值班的人", attach: false });
    const [merged] = await pending();
    expect(await pending()).toHaveLength(1);
    expect(merged).toMatchObject({ askId: n.askId, title: "新建了技能「alarm-notes」" });
    expect(merged.body).toContain("之后又改了 1 次：\n- 改到的地方：「失败时」。");
    await click(n.askId!);
    expect(findSkill(app, "alarm-notes")).toBeNull();
    // An answer to the assistant's question is said as that, not as the stored text of the answer.
    const conv = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    // Taken back: the assistant does not make it again on its own within a month; on the owner's word it does.
    expect((await callTool(ctx, "save_skill", { name: "alarm-notes", description: "做法", body: "## 步骤\n\n先看发布", attach: false })).text).toContain("撤回过技能 alarm-notes 的这类改动");
    expect(findSkill(app, "alarm-notes")).toBeNull();
    await tool(await ctxFor({ conversationId: conv.id, fromAsk: true }), "save_skill", { name: "alarm-steps", description: "做法", body: "核对", attach: false });
    expect((await pending()).find((x) => x.title.includes("alarm-steps"))!.body).toContain("起因：你回答助手的提问之后。");
    // A profile the assistant drafts on its own still waits for the owner, and its notice says so.
    await tool(await ctxFor({}, "agent"), "save_agent", { name: "alarm-helper", description: "处理报警", prompt: "按技能处理报警。", draft: true });
    expect((await pending()).find((x) => x.title.includes("alarm-helper"))!.body).toContain("现在是草稿、还没用上");
  });

  it("tracks a skill, role mount, profile edits and skill grouping, but not a manual tool call", async () => {
    const ctx = await ctxFor();
    await tool(ctx, "save_skill", { name: "project-a", description: "做法", body: "核对", agent: "assistant" });
    expect(roleOverlay(app, "assistant").skills.add).toContain("project-a");
    expect(await pending()).toHaveLength(2);
    expect((await pending()).find((n) => n.title.includes("角色说明"))!.body.split("\n")[0]).toBe("「assistant」以后可以用技能「project-a」。");
    await tool(ctx, "organize_skills", { skills: [{ name: "project-a", group: "checks" }] });
    await tool(ctx, "save_agent", { name: "test-profile", description: "核对", prompt: "按说明检查", change_effect: "多了一个专门核对的档案。" });
    expect(await pending()).toHaveLength(4);
    expect((await pending()).find((n) => n.title.includes("Agent 档案"))!.body.split("\n")[0]).toBe("多了一个专门核对的档案。");
    for (const keyword of ["技能分组", "角色说明", "Agent 档案", "技能「"]) await click((await pending()).find((n) => n.title.includes(keyword))!.askId!);
    expect(roleOverlay(app, "assistant").skills.add).not.toContain("project-a");
    expect(findSkill(app, "project-a")).toBeNull();
    await tool({ ...ctx, actor: "user" }, "save_agent", { name: "test-profile", description: "核对", prompt: "由本人保存" });
    expect(await pending()).toHaveLength(0);
  });

  it("点过启用后，会后补发跳过旧的规则通知，仍待启用的同名规则照常发", async () => {
    const thread = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal" });
    const create = async (word: string) => {
      const ctx = await ctxFor({ conversationId: thread.id }, "agent");
      await tool(ctx, "save_rule", { name: "项目提醒", description: word, rule: {
        conditions: { field: "message.text", op: "contains", value: word }, actions: [{ type: "notify" }],
      } });
      const [confirm] = await listAsks(app, { runId: ctx.runId! });
      const notice = (await notices()).find(n => n.runId === ctx.runId)!;
      expect(notice.held).toBeTruthy();
      expect(notice.body).toContain("保存时规则未启用");
      expect(confirm.handler).toBe("rule-enable");
      return { confirm, notice };
    };
    const first = await create("验收"), second = await create("发布");
    await click(first.confirm.id);
    const pushed: string[] = [];
    const stop = addNotificationSink(n => { pushed.push(n.id); });
    try {
      expect(await releaseLater(app, new Date(), { now: true })).toBe(1);
      expect(pushed).toEqual([second.notice.id]);
      expect((await notices()).find(n => n.id === first.notice.id)).toMatchObject({ unread: false, quiet: expect.stringContaining("已启用") });
      expect(await behaviorChangeView(app, first.notice.askId!)).toMatchObject({ target: { kind: "rule" } });
      await expect(click(first.notice.askId!)).rejects.toThrow("后来又改过");
      await click(second.notice.askId!);
      expect(await listRules(app)).toMatchObject([{ enabled: true, description: "验收" }]);
    } finally { stop(); }
  });

  it("夜间已排队的规则改动，早上补发前再次检查规则是否还在", async () => {
    const ctx = await ctxFor();
    await tool(ctx, "save_rule", { name: "项目提醒", description: "发布后通知", rule: {
      conditions: { field: "message.text", op: "contains", value: "发布" }, actions: [{ type: "notify" }],
    } });
    const [notice] = await notices();
    expect(await releaseLater(app, new Date(), { now: true })).toBe(1);
    await deferNotification(app, notice.id);
    await deleteRule(app, (await listRules(app))[0].id);
    testLarkConfig(app).ownerOpenId = "ou_owner";
    app.config.notify.quietStart = app.config.notify.quietEnd;
    const create = vi.fn(async () => ({ code: 0, data: { message_id: "om_old" } }));
    setLarkClient({ im: { message: { create } } });
    try {
      await larkNotificationOutlet(app).sendDeferred();
      expect(create).not.toHaveBeenCalled();
      expect((await notices())[0].quiet).toContain("已删除");
    } finally { setLarkClient(null); }
  });

  it("restores a rule's settings, refuses to overwrite an intervening edit, and lets a change stand after a week", async () => {
    const rule = await saveRule(app, { name: "定时检查", description: "旧做法", enabled: true, judge: "code", trigger: { event: "schedule", cron: "0 8 * * *", once: "event", waitMinutes: 0, unless: [] }, conditions: null, actions: [{ type: "notify", urgent: false }] });
    const ctx = await ctxFor();
    await tool(ctx, "save_rule", { id: rule.id, description: "新做法", rule: { trigger: { ...rule.trigger, cron: "0 9 * * *" } } });
    const [first] = await pending();
    expect(first.body).toContain("定时 0 8 * * * → 0 9 * * *");
    await click(first.askId!);
    expect(await findRule(app, rule.id)).toMatchObject({ description: "旧做法", trigger: { cron: "0 8 * * *" } });
    await tool(ctx, "save_rule", { id: rule.id, description: "再改", rule: {} });
    await saveRule(app, { ...rule, temporary: undefined, description: "本人后来编辑过" });
    const [second] = await pending();
    await expect(click(second.askId!)).rejects.toThrow("后来又改过");
    expect(await settleOldChanges(app)).toBe(0);
    expect(await settleOldChanges(app, Date.now() + 8 * 86400_000)).toBe(1);
    expect(await getAsk(app, second.askId!)).toMatchObject({ status: "cancelled", lapsed: "过了 7 天没有撤回", lapsedAs: "已保留" });
    expect((await listNotifications(app, "owner")).find((n) => n.id === second.id)?.readAt).toBeTruthy();
    expect((await findRule(app, rule.id))?.description).toBe("本人后来编辑过");
  });

  it("rolls back watch settings and coach playbooks without touching the watch's history", async () => {
    const watch = await saveContext(app, { userId: "owner", kind: "place", chats: ["oc_watch"], name: "项目 A", note: "旧说明", knobs: { reply: "none", batchMinutes: 10 } });
    await tool(await ctxFor(), "set_chat_watch", { context: watch.id, note: "新版说明", batch_minutes: 2 });
    expect((await pending())[0].body.split("\n")[0]).toBe("改了：关注说明 旧说明 → 新版说明；攒几分钟处理一次设为 2。");
    await click((await pending())[0].askId!);
    expect(await getContext(app, watch.id)).toMatchObject({ note: "旧说明", knobs: { batchMinutes: 10 }, conversationId: watch.conversationId });
    await tool({ ...await ctxFor({ contextId: watch.id }, "listen-coach"), role: "listen-coach" }, "submit_playbook", { scenes: [{ name: "新场景", when: "查到了原因", reply: "yes" }] });
    expect(await playbookOf(app, (await getContext(app, watch.id))!)).toContain("新场景");
    expect((await pending())[0].body).toContain("第一次整理出这个关注的处理经验");
    await click((await pending())[0].askId!);
    expect(await playbookOf(app, (await getContext(app, watch.id))!)).toBe("");
  });

  it("names where a long text changed without counting paragraphs, links the full comparison, and serves it only to the owner", async () => {
    app.config.webUrl = "https://omem.example.test";
    Object.assign(testLarkConfig(app), { appId: "cli_test", webApp: true });
    const section = (i: number, word: string) => `## 第 ${i} 节\n\n${Array.from({ length: 6 }, (_, k) => `- **要点 ${i}.${k}**：${word}这一条的说明写得足够长，看得出是同一段话被改写了`).join("\n\n")}`;
    const doc = (word: string) => Array.from({ length: 9 }, (_, i) => section(i + 1, word)).join("\n\n");
    await saveSkill(app, { name: "long-notes", description: "做法", body: `${doc("原先")}\n\ntoken: sk-old-secret`, files: {} }, "user");
    await tool(await ctxFor(), "save_skill", { name: "long-notes", description: "做法", body: `${doc("后来")}\n\n## 新加的一节\n\n新的一段。\n\ntoken: sk-new-secret`, attach: false, change_reason: "按最近几次的结果重写", files: { "scripts/check.mjs": "import fs from 'node:fs';\n\nconst port = 1;" } });
    const [n] = await pending();
    expect(n.title).toBe("技能「long-notes」更新了");
    expect(n.body.split("\n\n")).toEqual([
      "改到的地方：SKILL.md 的「第 1 节」「第 2 节」「第 3 节」「第 4 节」等 10 处；新加了 scripts/check.mjs。",
      "为什么改：按最近几次的结果重写（你和助手的对话）",
      `已经生效，不用处理；觉得不对 7 天内可以撤回。[看完整对照](#/ui/${n.askId})`,
    ]);
    expect(n.body).not.toMatch(/\d+ 段|个文件|import fs|sk-(old|new)-secret/);
    // The Feishu card links to the web address, once, at the end; its text version starts with the title.
    const ask = await getAsk(app, n.askId!);
    expect(ask.question.split("\n\n")[0]).toBe(n.title);
    expect(ask.ui).toMatchObject({ head: { title: n.title } });
    expect(ask.ui!.body!.endsWith(`[看完整对照](https://omem.example.test/#/ui/${n.askId})`)).toBe(true);
    expect(ask.ui!.body!.match(/\]\(/g)).toHaveLength(1);

    await createUser(app, { id: "member", name: "成员", role: "member" });
    const tokens = { owner: await createApiToken(app, "owner", "t-owner"), member: await createApiToken(app, "member", "t-member") };
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const get = (who: keyof typeof tokens, url = `/api/ui/${n.askId}`) => server.inject({ url, headers: { authorization: `Bearer ${tokens[who]}` } });
      expect((await get("member")).statusCode).toBe(404);
      const page = (await get("owner")).json();
      expect(page.type).toBe("ask");
      expect(page.change).toMatchObject({ title: n.title, reason: "按最近几次的结果重写", undo: 0, undoDays: 7, current: "#/agents?tab=skills&name=long-notes", target: { label: "技能", name: "long-notes" },
        notes: [{ effect: expect.stringContaining("改到的地方"), reason: "按最近几次的结果重写", source: "你和助手的对话" }] });
      const file = page.change.files.find((f: { name: string }) => f.name === "SKILL.md");
      expect(file).toMatchObject({ path: "_skills/long-notes/SKILL.md", name: "SKILL.md", status: "changed", counts: { removed: 0, added: 2, rewrite: 54 } });
      const text = JSON.stringify(file.blocks);
      expect(text).toContain("**要点 9.5**：原先");
      expect(text).toContain("**要点 9.5**：后来");
      expect(file.blocks.filter((b: { kind: string }) => b.kind === "same").length).toBeGreaterThan(0);
      expect(text).not.toMatch(/sk-(old|new)-secret/);
      expect(text).toContain("token: [已省略]");
      await run(app.db, "update asks set ui = ? where id = ?", JSON.stringify({ body: "卡面专用正文" }), ask.id);
      expect((await get("owner")).json().change).toEqual(page.change);
      // The notification list says which option takes it back.
      const list = (await get("owner", "/api/notifications")).json().notifications;
      expect(list.find((x: { id: string }) => x.id === n.id).behaviorChange).toEqual({ askId: n.askId, undo: 0 });
    } finally { await server.close(); }
  });

  it("renders comparison links in pending cards and in both answered card layouts", async () => {
    app.config.webUrl = "https://omem.example.test";
    Object.assign(testLarkConfig(app), { appId: "cli_test", webApp: true });
    const unregister = registerChannel(app, larkChannelInstance(app, "main"));
    try {
      await tool(await ctxFor(), "save_skill", { name: "project-a", description: "做法", body: "先核对。", attach: false });
      const ask = await getAsk(app, (await pending())[0].askId!);
      const web = `https://omem.example.test/#/ui/${ask.id}`;
      const otherLink = `[其它链接](${web})`;
      const body = `${ask.ui!.body}\n\n${otherLink}`;
      const pendingCard = { ...ask, question: body, ui: { ...ask.ui, body } };
      const answered = { ...pendingCard, status: "answered" as const, answer: "保留" };
      const untitled = { ...answered, ui: { ...answered.ui, head: undefined } };
      const links = await seqMap([pendingCard, answered, untitled], async card => {
        const rendered = JSON.stringify(await askCard(app, card)).replaceAll(ask.id, "ask1");
        expect(rendered.includes('"tag":"collapsible_panel"')).toBe(card.status === "answered" && !!card.ui.head);
        expect(rendered).toContain(otherLink.replace(ask.id, "ask1"));
        return rendered.match(/\[看完整对照\]\([^)]*\)/)?.[0];
      });
      expect(links).toMatchInlineSnapshot(`
        [
          "[看完整对照](https://applink.feishu.cn/client/web_app/open?appId=cli_test&mode=sidebar&lk_target_url=https%3A%2F%2Fomem.example.test%2Flark%2F%23%2Fui%2Fask1)",
          "[看完整对照](https://applink.feishu.cn/client/web_app/open?appId=cli_test&mode=sidebar&lk_target_url=https%3A%2F%2Fomem.example.test%2Flark%2F%23%2Fui%2Fask1)",
          "[看完整对照](https://applink.feishu.cn/client/web_app/open?appId=cli_test&mode=sidebar&lk_target_url=https%3A%2F%2Fomem.example.test%2Flark%2F%23%2Fui%2Fask1)",
        ]
      `);
      // A saved comparison from an older version can point at an earlier app.
      const oldLink = links[0]!.replace("ask1)", `${ask.id})`).replace("cli_test", "cli_previous");
      const oldBody = body.replace(`[看完整对照](${web})`, oldLink);
      for (const status of ["pending", "answered"] as const) {
        const legacy = { ...pendingCard, status, question: oldBody, ui: { ...ask.ui, body: oldBody } };
        expect(JSON.stringify(await askCard(app, legacy))).toContain(oldLink);
      }

      app.config.webUrl = undefined;
      await tool(await ctxFor(), "save_skill", { name: "project-b", description: "做法", body: "写一条。", attach: false });
      const relative = await getAsk(app, (await pending()).find(n => n.title.includes("project-b"))!.askId!);
      expect(relative.ui!.body).not.toContain("看完整对照");
      expect(JSON.stringify(await askCard(app, relative))).not.toContain("看完整对照");
    } finally { unregister(); }
  });

  it("says what a rule is now, names its steps, and leaves a long text to the comparison", async () => {
    const long = (tail: string) => `每周四复制上一期周报，按总目录找到它，补上本期的数据、指标和工单，核对每一张图，最后提醒大家。\n\n${tail}`;
    const rule = await saveRule(app, { name: "周报", description: "旧", enabled: true, judge: "code", trigger: { event: "schedule", cron: "0 15 * * 4", once: "event", waitMinutes: 0, unless: [] }, conditions: null,
      actions: [{ type: "agent", spec: "assistant", reply: "none", task: long("固定从 11 月 6 日那一期复制。") }, { type: "notify", urgent: false }] });
    await tool(await ctxFor(), "save_rule", { id: rule.id, description: "每周四下午写周报，从上一周的正式版复制", rule: { actions: [{ type: "agent", spec: "assistant", reply: "none", task: long("复制紧邻上一周的正式版。") }, { type: "notify", urgent: true }] } });
    const [n] = await pending();
    expect(n.body).toContain("保存时规则已启用");
    expect(n.body.split("\n")[0]).toBe("现在是：每周四下午写周报，从上一周的正式版复制。改了：说明 旧 → 每周四下午写周报，从上一周的正式版复制；第 1 步的任务；第 2 步的加急 false → true。");
    expect(n.body).not.toContain("[{");
    expect(n.body).not.toContain("每周四复制上一期周报");
    const view = (await behaviorChangeView(app, n.askId!))!;
    expect(JSON.stringify(view.files)).toContain("actions.1.task: 每周四复制上一期周报");
    await run(app.db, "update rules set hits=hits+1, last_fired_at=? where id=?", new Date().toISOString(), rule.id);
    expect(await releaseLater(app, new Date(), { now: true })).toBe(1);
  });

  it("puts a proposed skill change in use at once (a review's, a conversation's), tells the owner, and takes it back with its mount; prompt and settings proposals still wait", async () => {
    const proposals = () => all<{ kind: string; status: string; resolved_by: string | null }>(app.db, "select kind, status, resolved_by from profile_proposals order by created_at, id");
    const review = () => ctxFor({ target: "reviewer" }, "profile-review");
    const skill = { name: "go-review", description: "评审 Go 改动", body: "1. 每个 err 都要处理" };
    const args = { target: "reviewer", kind: "skill", title: "Go 评审清单", reason: "评审 Go 改动两次漏了 err 检查 msg:m1", skill,
      change_effect: "评审 Go 改动时先过一遍 err 检查清单。", change_reason: "两次评审漏了没处理的 err" };
    expect(await tool(await review(), "propose_profile_change", args)).toContain("已新建并启用，挂到 reviewer");
    expect(findSkill(app, "go-review")).toMatchObject({ status: "active", body: "1. 每个 err 都要处理" });
    expect(roleOverlay(app, "reviewer").skills.add).toContain("go-review");
    expect(await proposals()).toEqual([{ kind: "skill", status: "applied", resolved_by: "review" }]);
    expect(await pendingProfileProposals(app, "owner")).toHaveLength(0);
    const [n] = await pending();
    expect(await pending()).toHaveLength(1);
    expect(n).toMatchObject({ urgency: "later", title: "新建了技能「go-review」" });
    expect(n.body).toMatch(/^评审 Go 改动时先过一遍 err 检查清单。\n\n已挂到「reviewer」。\n\n为什么建：两次评审漏了没处理的 err（对「reviewer」最近工作的复盘）/);
    expect(n.body).not.toContain("msg:m1");
    expect(await recentChanges(app, { profile: "reviewer" })).toMatchObject([{ askId: n.askId, review: true, state: "open", daysLeft: 7, target: { kind: "skill", name: "go-review" }, effect: expect.stringContaining("err 检查清单"), source: "对「reviewer」最近工作的复盘" }]);
    expect(await recentChanges(app, { kind: "skill", id: "go-review" })).toHaveLength(1);
    expect(await recentChanges(app, { profile: "coder" })).toHaveLength(0);
    // Taken back: the skill and its mount go, and the same text is not made again.
    await click(n.askId!);
    expect(findSkill(app, "go-review")).toBeNull();
    expect(roleOverlay(app, "reviewer").skills.add).not.toContain("go-review");
    expect(await proposals()).toEqual([{ kind: "skill", status: "rejected", resolved_by: "undo" }]);
    expect(await recentChanges(app, { kind: "skill" })).toMatchObject([{ state: "undone" }]);
    expect((await callTool(await review(), "propose_profile_change", args)).text).toContain("同样的改动不再做");
    // Outside a review a skill change takes effect the same way; a prompt or settings is still a proposal the owner answers.
    expect(await tool(await ctxFor(), "propose_profile_change", { ...args, title: "对话里提的 Go 清单", skill: { ...skill, name: "go-review-chat" } })).toContain("已新建并启用，挂到 reviewer");
    expect(findSkill(app, "go-review-chat")).toMatchObject({ status: "active" });
    expect(await recentChanges(app, { kind: "skill", id: "go-review-chat" })).toMatchObject([{ by: { key: "chat" }, state: "open" }]);
    expect(await tool(await review(), "propose_profile_change", { target: "reviewer", kind: "settings", title: "加读会话", reason: "需要读原话", settings: { add_tools: ["read_conversation"] } })).toContain("等本人在「进化」页确认");
    expect((await proposals()).filter((p) => p.status === "pending").map((p) => p.kind)).toEqual(["settings"]);
    // A skill the owner switched off is not rewritten back into use.
    await saveSkill(app, { name: "held", description: "做法", body: "旧" }, "user");
    setSkillStatus(app, "held", "draft", "user");
    expect((await callTool(await review(), "propose_profile_change", { ...args, title: "改 held", skill: { name: "held", description: "做法", body: "新" } })).text).toContain("本人停用了技能 held");
    expect(readSkill(app, "held").body).toBe("旧");
  });

  it("keeps what a rewrite does not set, and leaves a skill the owner wrote or edited to the owner", async () => {
    const review = () => ctxFor({ target: "reviewer" }, "profile-review");
    const change = async (name: string, body: string, title = `改 ${name}`) => callTool(await review(), "propose_profile_change", { target: "reviewer", kind: "skill", title, reason: "两次被纠正", skill: { name, description: "做法", body }, change_effect: "以前怎样 → 现在怎样。" });
    const proposal = async (title: string) => (await all<{ status: string; reason: string }>(app.db, "select status, reason from profile_proposals where title = ?", title))[0];
    const file = (name: string) => join(app.libraryDir, "_skills", name, "SKILL.md");
    // A skill that came with fields of its own (as a built-in one does): a review's new text keeps them.
    await saveSkill(app, { name: "draw", description: "画图", body: "旧步骤" }, "agent");
    writeFileSync(file("draw"), "---\nname: draw\ndescription: 画图\nrequires:\n  - ai:image\nlicense: MIT\n---\n\n旧步骤\n");
    commitLibrary(app.libraryDir, "omem: add built-in skills draw");
    expect(await skillEditedByOwner(app, "draw")).toBe(false);
    expect((await change("draw", "新步骤")).text).toContain("已更新并启用");
    expect(readSkill(app, "draw")).toMatchObject({ body: "新步骤", requires: ["ai:image"], status: "active" });
    expect(readSkillFile(app, "draw", "SKILL.md")).toContain("license: MIT");
    expect((await pending()).map((n) => n.title)).toEqual(["技能「draw」更新了"]);

    // The owner edited it on the web: the review's text waits as a proposal that says why, nothing is replaced, no notice.
    await saveSkill(app, { name: "notes", description: "做法", body: "助手写的" }, "agent");
    expect(await skillEditedByOwner(app, "notes")).toBe(false);
    await saveSkillFile(app, "notes", "SKILL.md", "---\nname: notes\ndescription: 做法\n---\n\n本人改过的\n");
    expect(await skillEditedByOwner(app, "notes")).toBe(true);
    const held = await change("notes", "复盘想换成的");
    expect(held.isError).toBe(false);
    expect(held.text).toContain("没有直接换成这一版");
    expect(readSkill(app, "notes").body).toBe("本人改过的");
    expect(await proposal("改 notes")).toMatchObject({ status: "pending", reason: "这个技能你自己改过，没有直接换，等你定。\n\n两次被纠正" });
    expect(await pending()).toHaveLength(1);
    expect((await pendingProfileProposals(app, "owner")).map((p) => p.title)).toEqual(["改 notes"]);
    // Two wins in replay do not replace it either; the owner's 采纳 does.
    const id = (await all<{ id: string }>(app.db, "select id from profile_proposals where title = '改 notes'"))[0].id;
    for (const n of [1, 2]) await run(app.db, "insert into replay_effects(id, replay_id, target_kind, target_id, effect, note, status, at) values(?,?,?,?,?,?,?,?)", `fx${n}`, `rp${n}`, "skill", `proposal:${id}`, "helped", "", "applied", new Date().toISOString());
    let adopted = false;
    await decideSkill(app, `proposal:${id}`, "rp2", () => { adopted = true; });
    expect(adopted).toBe(false);
    expect(readSkill(app, "notes").body).toBe("本人改过的");

    // Edited in the folder without a commit: the owner's too. Switching on and off is not writing it.
    await saveSkill(app, { name: "by-hand", description: "做法", body: "助手写的" }, "agent");
    setSkillStatus(app, "by-hand", "draft", "agent");
    setSkillStatus(app, "by-hand", "active", "user");
    expect(await skillEditedByOwner(app, "by-hand")).toBe(false);
    writeFileSync(file("by-hand"), "---\nname: by-hand\ndescription: 做法\n---\n\n在文件夹里改的\n");
    expect(await skillEditedByOwner(app, "by-hand")).toBe(true);

    // Taking an agent's change back restores an earlier text: whose it is goes by who wrote that one.
    for (const [name, actor] of [["mine", "user"], ["its", "agent"]] as const) {
      await saveSkill(app, { name, description: "做法", body: "原来的" }, actor);
      await tool(await ctxFor(), "save_skill", { name, description: "做法", body: "助手改的", attach: false });
      expect(await skillEditedByOwner(app, name)).toBe(false);
      await click((await pending()).find((n) => n.title.includes(`「${name}」`))!.askId!);
      expect(readSkill(app, name).body).toBe("原来的");
      expect(await skillEditedByOwner(app, name)).toBe(actor === "user");
    }
  });

  it("puts a skill the assistant distilled itself in use at once: told later after a nightly tidy-up, only on the web when the owner is in the conversation; marked with who made it", async () => {
    // A nightly tidy-up (做梦): nobody is there, so the owner hears about it with the day's digest.
    const dream: ToolContext = { ...await ctxFor({}, "dream"), role: "dreamer" };
    expect(await tool(dream, "save_skill", { name: "pool-check", description: "连接池报错时照着查", body: "先看连接数，再看慢查询。", attach: false, change_reason: "这个目录里三条经验说的是同一套查法" })).toContain("已经生效");
    expect(readSkill(app, "pool-check").status).toBe("active");
    const [told] = await pending();
    expect(told).toMatchObject({ title: "新建了技能「pool-check」", urgency: "later", held: 1 });
    expect(told.body).toContain("（夜间整理（做梦）时提炼的）");
    expect((await skillMarks(app)).get("pool-check")).toMatchObject({ by: { key: "dream", name: "做梦" }, asked: false, verb: "created", daysLeft: 7, askId: told.askId });

    // In a conversation with the owner, the assistant's own idea: said in the reply, kept on the web, no card.
    const conv = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    const m = await addMessage(app, conv.id, "user", "这类周报以后都这么写吧");
    const chat = () => ctxFor({ conversationId: conv.id, messageIds: [m] });
    await tool(await chat(), "save_skill", { name: "weekly-note", description: "写周报的做法", body: "先列事实，再写结论。", attach: false });
    const quiet = (await pending()).find((n) => n.title.includes("weekly-note"))!;
    expect(quiet).toMatchObject({ title: "新建了技能「weekly-note」", urgency: "silent" });
    expect(quiet.held).toBeFalsy();
    expect((await skillMarks(app)).get("weekly-note")).toMatchObject({ by: { key: "chat", name: "对话里的助手" }, asked: false, verb: "created" });
    // A background write an hour later is not folded into a notice that never went out.
    await tool({ ...await ctxFor({}, "dream"), role: "dreamer" }, "save_skill", { name: "weekly-note", description: "写周报的做法", body: "先列事实，再写结论，最后列下周计划。", attach: false });
    expect((await pending()).filter((n) => n.title.includes("weekly-note")).map((n) => n.urgency).sort()).toEqual(["later", "silent"]);
    expect((await skillMarks(app)).get("weekly-note")).toMatchObject({ by: { key: "dream" }, verb: "changed" });

    // The owner sees the mark in the list of skills; a member does not. Written over by hand: no mark.
    await createUser(app, { id: "member", name: "成员", role: "member" });
    const tokens = { owner: await createApiToken(app, "owner", "t-owner"), member: await createApiToken(app, "member", "t-member") };
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const list = async (who: keyof typeof tokens) => (await server.inject({ url: "/api/skills", headers: { authorization: `Bearer ${tokens[who]}` } })).json() as { name: string; mark?: unknown }[];
      expect((await list("owner")).find((x) => x.name === "pool-check")!.mark).toMatchObject({ by: { key: "dream", name: "做梦" }, verb: "created", daysLeft: 7 });
      expect((await list("member")).find((x) => x.name === "pool-check")!.mark).toBeUndefined();
      await saveSkillFile(app, "pool-check", "SKILL.md", "---\nname: pool-check\ndescription: 连接池报错时照着查\n---\n\n本人重写的\n");
      expect((await list("owner")).find((x) => x.name === "pool-check")!.mark).toBeUndefined();
    } finally { await server.close(); }

    // Taken back: the mark is the one of the change whose text is there again; with that one taken back too, the skill is gone.
    await click((await pending()).find((n) => n.title.includes("weekly-note") && n.urgency === "later")!.askId!);
    expect((await skillMarks(app)).get("weekly-note")).toMatchObject({ by: { key: "chat" }, verb: "created" });
    await click(quiet.askId!);
    expect(findSkill(app, "weekly-note")).toBeNull();
    expect((await skillMarks(app)).has("weekly-note")).toBe(false);
  });

  it("leaves what the owner decided alone: a skill switched off, a text in the owner's hand at a nightly tidy-up; adopting a proposal is not writing it", async () => {
    const dream = async (): Promise<ToolContext> => ({ ...await ctxFor({}, "dream"), role: "dreamer" });
    const proposals = (name: string) => all<{ id: string; status: string; target: string; reason: string }>(app.db, "select id, status, target, reason from profile_proposals where json_extract(body,'$.name') = ? order by created_at", name);
    // Switched off by the owner: not rewritten back into use by the assistant's own idea, wherever it had it.
    await saveSkill(app, { name: "paused", description: "做法", body: "旧" }, "agent");
    setSkillStatus(app, "paused", "draft", "user");
    for (const ctx of [await dream(), await ctxFor()]) expect((await callTool(ctx, "save_skill", { name: "paused", description: "做法", body: "新", attach: false })).text).toContain("本人停用了技能 paused");
    expect(readSkill(app, "paused")).toMatchObject({ body: "旧", status: "draft" });
    // The owner asks for it by name in this turn: done as asked, and in use.
    const conv = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    const request = "把 paused 这个技能改成新的做法，然后用起来";
    const m = await addMessage(app, conv.id, "user", request);
    await tool(await ctxFor({ conversationId: conv.id, messageIds: [m] }), "save_skill", { name: "paused", description: "做法", body: "新", attach: false, owner_request: request });
    expect(readSkill(app, "paused")).toMatchObject({ body: "新", status: "active" });
    // A quote the owner did not write is not their word.
    setSkillStatus(app, "paused", "draft", "user");
    expect((await callTool(await ctxFor({ conversationId: conv.id, messageIds: [m] }), "save_skill", { name: "paused", description: "做法", body: "更新", attach: false, owner_request: "本人没说过的话" })).isError).toBe(true);

    // A text the owner wrote by hand: the nightly tidy-up's version waits as one proposal, refined in place.
    await saveSkill(app, { name: "handbook", description: "做法", body: "本人写的" }, "user");
    const held = await tool(await dream(), "save_skill", { name: "handbook", description: "做法", body: "做梦想换成的", agent: "reviewer", change_effect: "以前只写结论 → 现在先列依据。", change_reason: "目录里的经验都先列依据" });
    expect(held).toContain("没有直接换成这一版");
    expect(readSkill(app, "handbook").body).toBe("本人写的");
    await tool(await dream(), "save_skill", { name: "handbook", description: "做法", body: "做梦第二晚想换成的", agent: "reviewer" });
    expect(await proposals("handbook")).toMatchObject([{ status: "pending", target: "reviewer", reason: expect.stringContaining("这个技能你自己改过，没有直接换，等你定。") }]);
    expect((await pending()).filter((n) => n.title.includes("handbook"))).toHaveLength(0);
    // In a conversation the assistant's edit of it goes through as before: the owner reads it in the reply and can take it back.
    await tool(await ctxFor({ conversationId: conv.id, messageIds: [m] }), "save_skill", { name: "handbook", description: "做法", body: "对话里改的", attach: false });
    expect(readSkill(app, "handbook").body).toBe("对话里改的");
    expect(await skillWriter(app, "handbook")).toBe("agent");

    // The owner adopts the proposal: the text is the assistant's, agreed to. Later changes take effect by themselves.
    await saveSkillFile(app, "handbook", "SKILL.md", "---\nname: handbook\ndescription: 做法\n---\n\n本人又改了\n");
    expect(await skillWriter(app, "handbook")).toBe("owner");
    await applyProposal(app, (await proposals("handbook"))[0].id, "owner");
    expect(readSkill(app, "handbook").body).toBe("做梦第二晚想换成的");
    expect(await skillWriter(app, "handbook")).toBe("agent");
    expect(await tool(await dream(), "save_skill", { name: "handbook", description: "做法", body: "采纳以后再改的", attach: false })).toContain("已经生效");
    expect(readSkill(app, "handbook").body).toBe("采纳以后再改的");
    // Switching it off and on, and taking that change back, do not make it the owner's text either.
    setSkillStatus(app, "handbook", "draft", "user");
    setSkillStatus(app, "handbook", "active", "user");
    expect(await skillWriter(app, "handbook")).toBe("agent");
    await click((await pending()).find((n) => n.title.includes("handbook"))!.askId!);
    expect(readSkill(app, "handbook").body).toBe("做梦第二晚想换成的");
    expect(await skillWriter(app, "handbook")).toBe("agent");
    // An adoption made before the commit said so: known by the proposal whose text it is.
    await saveSkill(app, { name: "legacy", description: "做法", body: "以前采纳的做法" }, "user");
    expect(await skillWriter(app, "legacy")).toBe("owner");
    const old = await createProposal(app, { target: "reviewer", kind: "skill", title: "以前的建议", reason: "两次被纠正", content: { name: "legacy", description: "做法", body: "以前采纳的做法" }, runId: null });
    await run(app.db, "update profile_proposals set status = 'applied', resolved_by = 'owner' where id = ?", old);
    expect(await skillWriter(app, "legacy")).toBe("agent");
    // What omem or a plugin put there is nobody's hand.
    writeFileSync(join(app.libraryDir, "_skills", "legacy", "SKILL.md"), "---\nname: legacy\ndescription: 做法\n---\n\n内置的做法\n");
    commitLibrary(app.libraryDir, "omem: add built-in skills legacy");
    expect(await skillWriter(app, "legacy")).toBe("seed");
  });

  it("still opens, keeps and takes back a notice sent when 保留 was an option", async () => {
    const rule = await saveRule(app, { name: "定时检查", description: "旧做法", enabled: true, judge: "code", trigger: { event: "schedule", cron: "0 8 * * *", once: "event", waitMinutes: 0, unless: [] }, conditions: null, actions: [{ type: "notify", urgent: false }] });
    const old = (askId: string) => run(app.db, "update asks set question=?, options=?, ui=null, context=json_remove(context,'$.title','$.notes','$.name','$.notificationId') where id=?",
      "测试这轮的处理：改了 · 规则「定时检查」 · 换时间\n\n原因：换时间\n\n设置\n\n    − trigger.cron: 0 8 * * *", JSON.stringify([{ label: "保留" }, { label: "撤回" }]), askId);
    await tool(await ctxFor(), "save_rule", { id: rule.id, description: "新做法", rule: { trigger: { ...rule.trigger, cron: "0 9 * * *" } } });
    const [n] = await pending();
    expect(n.title).toBe("规则「定时检查」更新了");
    await old(n.askId!);
    const view = (await behaviorChangeView(app, n.askId!))!;
    expect(view).toMatchObject({ title: "测试这轮的处理：改了 · 规则「定时检查」 · 换时间", reason: "换时间", notes: [], undo: 1, target: { name: rule.id } });
    expect(view.files[0].blocks).toEqual(expect.arrayContaining([{ kind: "del", text: "trigger.cron: 0 8 * * *", rewrite: true }, { kind: "add", text: "trigger.cron: 0 9 * * *", rewrite: true }]));
    expect((await pendingActions(app, "owner")).some((p) => p.askId === n.askId)).toBe(false);
    await click(n.askId!, 0);
    expect((await getAsk(app, n.askId!)).result).toBe("已保留这次改动。");
    expect((await findRule(app, rule.id))?.trigger).toMatchObject({ cron: "0 9 * * *" });
    // A later write while the old notice still waits for its time of day goes into it, with its earlier part summed up by the host.
    await run(app.db, "update notifications set read_at=null where id=?", n.id);
    await tool(await ctxFor(), "save_rule", { id: rule.id, description: "新做法", rule: { trigger: { ...rule.trigger, cron: "0 10 * * *" } } });
    const [next] = await pending();
    await old(next.askId!);
    await click(next.askId!, 1);
    expect((await findRule(app, rule.id))?.trigger).toMatchObject({ cron: "0 9 * * *" });
  });

  it("sends one Feishu card with 撤回 only, redraws it for a write within the hour, and starts a new notice after that", async () => {
    testLarkConfig(app).ownerOpenId = "ou_owner";
    app.config.notify.quietStart = app.config.notify.quietEnd;
    const cards: string[] = [], redrawn: string[] = [];
    setLarkClient({ im: { message: {
      create: async (args: { data: { content: string } }) => { cards.push(args.data.content); return { code: 0, data: { message_id: "om_change" } }; },
      patch: async (args: { data: { content: string } }) => { redrawn.push(args.data.content); return { code: 0 }; },
    } } });
    // The channel that redraws a card whose ask changed (registered once for the file: this test is the last).
    registerLarkAsks(app, () => "ou_owner");
    const outlet = larkNotificationOutlet(app);
    const stop = addNotificationSink((n) => outlet.push(n));
    try {
      await tool(await ctxFor(), "save_skill", { name: "project-a", description: "做法", body: "核对", attach: false, change_effect: "写结论前先核对一遍数字。" });
      expect(cards).toHaveLength(0);
      expect(await releaseLater(app, new Date(), { now: true })).toBe(1);
      await vi.waitFor(() => expect(cards[0]).toContain("撤回"));
      expect(cards[0]).toContain("新建了技能「project-a」");
      expect(cards[0]).toContain("写结论前先核对一遍数字。");
      expect(cards[0]).not.toMatch(/保留|现在的全文/);
      // 撤回 is for when something is wrong: a quiet button, not the highlighted one.
      expect(cards[0]).toContain('"type":"default"');
      expect(cards[0]).not.toContain('"type":"primary"');
      const [n] = await pending();
      // Already in Feishu: the same card says the rest, no second message.
      await tool(await ctxFor(), "save_skill", { name: "project-a", description: "做法", body: "核对两遍", attach: false, change_effect: "核对改成两遍。" });
      await vi.waitFor(() => expect(redrawn.at(-1)).toContain("核对改成两遍。"));
      expect(redrawn.at(-1)).toContain("撤回");
      expect(cards).toHaveLength(1);
      expect(await pending()).toMatchObject([{ askId: n.askId, id: n.id, title: "新建了技能「project-a」" }]);
      // Past the hour it is news of its own.
      await run(app.db, "update asks set context=json_set(context,'$.notes[0].at',?) where id=?", new Date(Date.now() - 2 * 3600_000).toISOString(), n.askId!);
      await tool(await ctxFor(), "save_skill", { name: "project-a", description: "做法", body: "核对三遍", attach: false });
      expect((await pending()).map((x) => x.title).sort()).toEqual(["技能「project-a」更新了", "新建了技能「project-a」"].sort());
      await click((await pending()).find((x) => x.title.includes("更新了"))!.askId!);
      expect(readSkill(app, "project-a").body).toBe("核对两遍");
      await handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: "om_change" }, action: { value: { action: "ask:0" } } } as never);
      await vi.waitFor(async () => expect((await getAsk(app, n.askId!)).result).toBe("本人撤回了这次改动。"));
      expect(findSkill(app, "project-a")).toBeNull();
      // Left alone for its days: the card closes as kept, not as something that stopped working.
      await tool(await ctxFor(), "save_skill", { name: "project-b", description: "做法", body: "核对", attach: false, change_effect: "发之前先看一遍。" });
      expect(await releaseLater(app, new Date(), { now: true })).toBe(1);
      await vi.waitFor(() => expect(cards).toHaveLength(2));
      expect(await settleOldChanges(app, Date.now() + 8 * 86400_000)).toBe(1);
      await vi.waitFor(() => expect(redrawn.at(-1)).toContain("已保留：过了 7 天没有撤回"));
      expect(redrawn.at(-1)).not.toMatch(/已失效|"tag":"button"/);
      expect(findSkill(app, "project-b")).not.toBeNull();
    } finally { stop(); setLarkClient(null); }
  });
});
