import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerAsk, getAsk, listAsks } from "../src/agents/asks.ts";
import { createRun } from "../src/agents/runs.ts";
import { findSkill, readAgentSpec, readSkill, readSkillFile, saveAgentSpec, saveSkill, saveSkillFile, setSkillStatus, skillEditedByOwner } from "../src/agents/specs.ts";
import { decideSkill } from "../src/agents/replay-skills.ts";
import { commitLibrary } from "../src/core/git.ts";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { addMessage, createThread, threadMessages } from "../src/agents/threads.ts";
import { callTool, type ToolContext } from "../src/agents/tools.ts";
import { roleOverlay } from "../src/agents/builtin-roles.ts";
import { getContext, saveContext } from "../src/channels/listen.ts";
import { playbookOf } from "../src/channels/listen-cases.ts";
import { addNotificationSink, listNotifications, releaseLater } from "../src/core/notify.ts";
import { larkNotificationOutlet } from "../src/channels/lark-bot.ts";
import { handleCardAction } from "../src/channels/lark-actions.ts";
import { registerLarkAsks } from "../src/channels/lark-asks.ts";
import { setLarkClient } from "../src/channels/lark-send.ts";
import { findRule, saveRule } from "../src/rules/store.ts";
import { behaviorChangeView, recentChanges, settleOldChanges } from "../src/agents/behavior-changes.ts";
import { adoptPendingReviewSkills, createProposal } from "../src/agents/proposals.ts";
import { pendingActions, pendingProfileProposals } from "../src/items/pending.ts";
import { all, run } from "../src/core/db.ts";
import { createApiToken, createUser } from "../src/core/users.ts";
import { startServer } from "../src/server/http.ts";
import { testApp } from "./helpers.ts";

describe("Agent behavior changes", () => {
  let app: ReturnType<typeof testApp>;
  beforeEach(() => { app = testApp(); app.config.notify.laterTimes = ["18:00"]; }, 45_000);
  afterEach(() => app.db.close());
  const notices = () => listNotifications(app).filter((n) => n.askId && getAsk(app, n.askId).handler === "behavior-change");
  const pending = () => notices().filter((n) => getAsk(app, n.askId!).status === "pending");
  const ctxFor = (input: Record<string, unknown> = {}, kind: Parameters<typeof createRun>[1]["kind"] = "ask"): ToolContext => ({ app, runId: createRun(app, { kind, title: "测试这轮的处理", input, spaceId: "personal" }).id, actor: "agent", spaceId: "personal", spaces: null, tools: null });
  /** The one thing a notice offers: 撤回. */
  const click = (askId: string, choice = 0, by = "owner") => answerAsk(app, askId, { choice, by });
  const tool = async (ctx: ToolContext, name: string, args: object) => {
    const result = await callTool(ctx, name, args);
    expect(result.isError, result.text).toBe(false);
    return result.text;
  };

  it("folds a second write into the same notice: what differs first, why, one link, and 撤回 restores the earliest bytes", async () => {
    saveSkill(app, { name: "project-a", description: "做法", body: "保持不变\n\n起初写法", files: { "references/a.md": "旧附件" } }, "user");
    const conv = createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    const request = "把技能 project-a 改成先核对再写结论";
    const m = addMessage(app, conv.id, "user", request);
    const args = { name: "project-a", description: "做法", attach: false, owner_request: request, change_reason: "检查放在结论前" };
    await tool(ctxFor({ conversationId: conv.id, messageIds: [m] }), "save_skill", { ...args, change_effect: "以前先写结论再核对 → 现在先核对两处数字再写结论。", body: "保持不变\n\n中间写法", files: { "references/a.md": "中间附件" } });
    const firstAsk = pending()[0].askId;
    await tool(ctxFor({ conversationId: conv.id, messageIds: [m] }), "save_skill", { ...args, change_effect: "- 核对不过时停下来问你，不再自己猜。", body: "保持不变\n\n最终写法", files: { "references/b.md": "新附件" } });
    const [n] = pending();
    expect(pending()).toHaveLength(1);
    expect(n.askId).toBe(firstAsk);
    expect(n).toMatchObject({ urgency: "later", held: 1, title: "按你说的改了技能「project-a」" });
    const paragraphs = n.body.split("\n\n");
    // The first sentence is what will differ: a digest of the day can take it as it is.
    expect(paragraphs[0]).toBe("以前先写结论再核对 → 现在先核对两处数字再写结论。");
    expect(paragraphs[1]).toBe(`为什么改：检查放在结论前（你说的“${request}”）`);
    expect(paragraphs[2]).toBe("之后又改了 1 次：\n- 核对不过时停下来问你，不再自己猜（检查放在结论前）");
    expect(paragraphs[3]).toBe(`已经生效，不用处理；觉得不对 7 天内可以撤回。[看完整对照](#/ui/${n.askId})`);
    expect(n.body).not.toMatch(/现在的全文|\d+ 段|个文件|测试这轮的处理|起初写法|references/);
    // Nothing waits on the owner: not a question in a conversation, not in “等你处理”.
    expect(listAsks(app)).toHaveLength(0);
    expect((await pendingActions(app, "owner")).some((p) => p.askId === n.askId)).toBe(false);
    expect(getAsk(app, n.askId!).options).toEqual([{ label: "撤回", style: "default" }]);
    const view = behaviorChangeView(app, n.askId!)!;
    expect(view).toMatchObject({ runs: 2, undo: 0, notes: [{ effect: "以前先写结论再核对 → 现在先核对两处数字再写结论。", reason: "检查放在结论前" }, { effect: "核对不过时停下来问你，不再自己猜。" }] });
    expect(JSON.stringify(view.files)).toContain("起初写法");
    expect(JSON.stringify(view.files)).not.toContain("中间写法");
    await expect(click(n.askId!, 0, "member")).rejects.toThrow("只有本人");
    await expect(click(n.askId!, 1)).rejects.toThrow("没有这个选项");
    await click(n.askId!);
    expect(readSkill(app, "project-a").body).toContain("起初写法");
    expect(readSkillFile(app, "project-a", "references/a.md")).toBe("旧附件");
    expect(readSkill(app, "project-a").files).not.toContain("references/b.md");
    expect(threadMessages(app, conv.id).filter((m) => m.meta.behaviorReverted)).toMatchObject([{ text: expect.stringContaining("本人撤回了这次改动") }]);
    expect(releaseLater(app, new Date(), { now: true })).toBe(0);
  });

  it("stands in for an agent that did not say what differs: a new skill's own description, a draft named as one, the rule behind the run", async () => {
    const ctx = ctxFor({ rule: { id: "rule-x", name: "报警处理" } }, "agent");
    await tool(ctx, "save_skill", { name: "alarm-notes", description: "处理某一类报警时照着查：先看最近的发布，再看日志里的第一条错误", body: "## 步骤\n\n先看发布", attach: false, draft: true, change_reason: "同一类报警这周处理了三次，每次都从头查" });
    const [n] = pending();
    expect(n.title).toBe("新建了技能「alarm-notes」");
    expect(n.body.split("\n\n")).toEqual([
      "处理某一类报警时照着查：先看最近的发布，再看日志里的第一条错误。",
      "为什么建：同一类报警这周处理了三次，每次都从头查（规则「报警处理」的一次处理）",
      `现在是草稿、还没用上，不用处理；不想要 7 天内可以撤回。[看完整对照](#/ui/${n.askId})`,
    ]);
    // An hour has not passed: the touch-up goes into the notice of the new skill, which stays “新建了”.
    await tool(ctx, "save_skill", { name: "alarm-notes", description: "处理某一类报警时照着查：先看最近的发布，再看日志里的第一条错误", body: "## 步骤\n\n先看发布\n\n## 失败时\n\n找值班的人", attach: false, draft: true });
    const [merged] = pending();
    expect(pending()).toHaveLength(1);
    expect(merged).toMatchObject({ askId: n.askId, title: "新建了技能「alarm-notes」" });
    expect(merged.body).toContain("之后又改了 1 次：\n- 改到的地方：「失败时」。");
    await click(n.askId!);
    expect(findSkill(app, "alarm-notes")).toBeNull();
    // An answer to the assistant's question is said as that, not as the stored text of the answer.
    const conv = createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    await tool(ctxFor({ conversationId: conv.id, fromAsk: true }), "save_skill", { name: "alarm-notes", description: "做法", body: "核对", attach: false });
    expect(pending()[0].body).toContain("起因：你回答助手的提问之后。");
  });

  it("tracks a skill, role mount, profile edits and skill grouping, but not a manual tool call", async () => {
    const ctx = ctxFor();
    await tool(ctx, "save_skill", { name: "project-a", description: "做法", body: "核对", agent: "assistant" });
    expect(roleOverlay(app, "assistant").skills.add).toContain("project-a");
    expect(pending()).toHaveLength(2);
    expect(pending().find((n) => n.title.includes("角色说明"))!.body.split("\n")[0]).toBe("「assistant」以后可以用技能「project-a」。");
    await tool(ctx, "organize_skills", { skills: [{ name: "project-a", group: "checks" }] });
    await tool(ctx, "save_agent", { name: "test-profile", description: "核对", prompt: "按说明检查", change_effect: "多了一个专门核对的档案。" });
    expect(pending()).toHaveLength(4);
    expect(pending().find((n) => n.title.includes("Agent 档案"))!.body.split("\n")[0]).toBe("多了一个专门核对的档案。");
    for (const keyword of ["技能分组", "角色说明", "Agent 档案", "技能「"]) await click(pending().find((n) => n.title.includes(keyword))!.askId!);
    expect(roleOverlay(app, "assistant").skills.add).not.toContain("project-a");
    expect(findSkill(app, "project-a")).toBeNull();
    await tool({ ...ctx, actor: "user" }, "save_agent", { name: "test-profile", description: "核对", prompt: "由本人保存" });
    expect(pending()).toHaveLength(0);
  });

  it("restores a rule's settings, refuses to overwrite an intervening edit, and lets a change stand after a week", async () => {
    const rule = saveRule(app, { name: "定时检查", description: "旧做法", enabled: true, judge: "code", trigger: { event: "schedule", cron: "0 8 * * *", once: "event", waitMinutes: 0, unless: [] }, conditions: null, actions: [{ type: "notify", urgent: false }] });
    const ctx = ctxFor();
    await tool(ctx, "save_rule", { id: rule.id, description: "新做法", rule: { trigger: { ...rule.trigger, cron: "0 9 * * *" } } });
    const [first] = pending();
    expect(first.body).toContain("定时 0 8 * * * → 0 9 * * *");
    await click(first.askId!);
    expect(findRule(app, rule.id)).toMatchObject({ description: "旧做法", trigger: { cron: "0 8 * * *" } });
    await tool(ctx, "save_rule", { id: rule.id, description: "再改", rule: {} });
    saveRule(app, { ...rule, temporary: undefined, description: "本人后来编辑过" });
    const [second] = pending();
    await expect(click(second.askId!)).rejects.toThrow("后来又改过");
    expect(settleOldChanges(app)).toBe(0);
    expect(settleOldChanges(app, Date.now() + 8 * 86400_000)).toBe(1);
    expect(getAsk(app, second.askId!)).toMatchObject({ status: "cancelled", lapsed: "过了 7 天没有撤回", lapsedAs: "已保留" });
    expect(listNotifications(app).find((n) => n.id === second.id)?.readAt).toBeTruthy();
    expect(findRule(app, rule.id)?.description).toBe("本人后来编辑过");
  });

  it("rolls back watch settings and coach playbooks without touching the watch's history", async () => {
    const watch = saveContext(app, { kind: "place", chats: ["oc_watch"], name: "项目 A", note: "旧说明", knobs: { reply: "none", batchMinutes: 10 } });
    await tool(ctxFor(), "set_chat_watch", { context: watch.id, note: "新版说明", batch_minutes: 2 });
    expect(pending()[0].body.split("\n")[0]).toBe("改了：关注说明 旧说明 → 新版说明；攒几分钟处理一次设为 2。");
    await click(pending()[0].askId!);
    expect(getContext(app, watch.id)).toMatchObject({ note: "旧说明", knobs: { batchMinutes: 10 }, conversationId: watch.conversationId });
    await tool(ctxFor({ contextId: watch.id }, "listen-coach"), "submit_playbook", { scenes: [{ name: "新场景", when: "查到了原因", reply: "yes" }] });
    expect(playbookOf(app, getContext(app, watch.id)!)).toContain("新场景");
    expect(pending()[0].body).toContain("第一次整理出这个关注的处理经验");
    await click(pending()[0].askId!);
    expect(playbookOf(app, getContext(app, watch.id)!)).toBe("");
  });

  it("names where a long text changed without counting paragraphs, links the full comparison, and serves it only to the owner", async () => {
    app.config.webUrl = "https://omem.example.test";
    const section = (i: number, word: string) => `## 第 ${i} 节\n\n${Array.from({ length: 6 }, (_, k) => `- **要点 ${i}.${k}**：${word}这一条的说明写得足够长，看得出是同一段话被改写了`).join("\n\n")}`;
    const doc = (word: string) => Array.from({ length: 9 }, (_, i) => section(i + 1, word)).join("\n\n");
    saveSkill(app, { name: "long-notes", description: "做法", body: `${doc("原先")}\n\ntoken: sk-old-secret`, files: {} }, "user");
    await tool(ctxFor(), "save_skill", { name: "long-notes", description: "做法", body: `${doc("后来")}\n\n## 新加的一节\n\n新的一段。\n\ntoken: sk-new-secret`, attach: false, change_reason: "按最近几次的结果重写", files: { "scripts/check.mjs": "import fs from 'node:fs';\n\nconst port = 1;" } });
    const [n] = pending();
    expect(n.title).toBe("技能「long-notes」更新了");
    expect(n.body.split("\n\n")).toEqual([
      "改到的地方：SKILL.md 的「第 1 节」「第 2 节」「第 3 节」「第 4 节」等 10 处；新加了 scripts/check.mjs。",
      "为什么改：按最近几次的结果重写（你和助手的对话）",
      `已经生效，不用处理；觉得不对 7 天内可以撤回。[看完整对照](#/ui/${n.askId})`,
    ]);
    expect(n.body).not.toMatch(/\d+ 段|个文件|import fs|sk-(old|new)-secret/);
    // The Feishu card links to the web address, once, at the end; its text version starts with the title.
    const ask = getAsk(app, n.askId!);
    expect(ask.question.split("\n\n")[0]).toBe(n.title);
    expect(ask.ui).toMatchObject({ head: { title: n.title } });
    expect(ask.ui!.body!.endsWith(`[看完整对照](https://omem.example.test/#/ui/${n.askId})`)).toBe(true);
    expect(ask.ui!.body!.match(/\]\(/g)).toHaveLength(1);

    createUser(app, { id: "member", name: "成员", role: "member" });
    const tokens = { owner: createApiToken(app, "owner", "t-owner"), member: createApiToken(app, "member", "t-member") };
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const get = (who: keyof typeof tokens, url = `/api/ui/${n.askId}`) => server.inject({ url, headers: { authorization: `Bearer ${tokens[who]}` } });
      expect((await get("member")).statusCode).toBe(404);
      const page = (await get("owner")).json();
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
      // The notification list says which option takes it back.
      const list = (await get("owner", "/api/notifications")).json().notifications;
      expect(list.find((x: { id: string }) => x.id === n.id).behaviorChange).toEqual({ askId: n.askId, undo: 0 });
    } finally { await server.close(); }
  });

  it("says what a rule is now, names its steps, and leaves a long text to the comparison", async () => {
    const long = (tail: string) => `每周四复制上一期周报，按总目录找到它，补上本期的数据、指标和工单，核对每一张图，最后提醒大家。\n\n${tail}`;
    const rule = saveRule(app, { name: "周报", description: "旧", enabled: true, judge: "code", trigger: { event: "schedule", cron: "0 15 * * 4", once: "event", waitMinutes: 0, unless: [] }, conditions: null,
      actions: [{ type: "agent", spec: "assistant", reply: "none", task: long("固定从 11 月 6 日那一期复制。") }, { type: "notify", urgent: false }] });
    await tool(ctxFor(), "save_rule", { id: rule.id, description: "每周四下午写周报，从上一周的正式版复制", rule: { actions: [{ type: "agent", spec: "assistant", reply: "none", task: long("复制紧邻上一周的正式版。") }, { type: "notify", urgent: true }] } });
    const [n] = pending();
    expect(n.body.split("\n")[0]).toBe("现在是：每周四下午写周报，从上一周的正式版复制。改了：说明 旧 → 每周四下午写周报，从上一周的正式版复制；第 1 步的任务；第 2 步的加急 false → true。");
    expect(n.body).not.toContain("[{");
    expect(n.body).not.toContain("每周四复制上一期周报");
    const view = behaviorChangeView(app, n.askId!)!;
    expect(JSON.stringify(view.files)).toContain("actions.1.task: 每周四复制上一期周报");
  });

  it("puts a profile review's skill change in use at once, tells the owner, and takes it back with its mount; other proposals still wait", async () => {
    const proposals = () => all<{ kind: string; status: string; resolved_by: string | null }>(app.db, "select kind, status, resolved_by from profile_proposals order by created_at, id");
    const review = () => ctxFor({ target: "reviewer" }, "profile-review");
    const skill = { name: "go-review", description: "评审 Go 改动", body: "1. 每个 err 都要处理" };
    const args = { target: "reviewer", kind: "skill", title: "Go 评审清单", reason: "评审 Go 改动两次漏了 err 检查 msg:m1", skill,
      change_effect: "评审 Go 改动时先过一遍 err 检查清单。", change_reason: "两次评审漏了没处理的 err" };
    expect(await tool(review(), "propose_profile_change", args)).toContain("已新建并启用，挂到 reviewer");
    expect(findSkill(app, "go-review")).toMatchObject({ status: "active", body: "1. 每个 err 都要处理" });
    expect(roleOverlay(app, "reviewer").skills.add).toContain("go-review");
    expect(proposals()).toEqual([{ kind: "skill", status: "applied", resolved_by: "review" }]);
    expect(pendingProfileProposals(app, "owner")).toHaveLength(0);
    const [n] = pending();
    expect(pending()).toHaveLength(1);
    expect(n).toMatchObject({ urgency: "later", title: "新建了技能「go-review」" });
    expect(n.body).toMatch(/^评审 Go 改动时先过一遍 err 检查清单。\n\n已挂到「reviewer」。\n\n为什么建：两次评审漏了没处理的 err（对「reviewer」最近工作的复盘）/);
    expect(n.body).not.toContain("msg:m1");
    expect(recentChanges(app, { profile: "reviewer" })).toMatchObject([{ askId: n.askId, review: true, state: "open", daysLeft: 7, target: { kind: "skill", name: "go-review" }, effect: expect.stringContaining("err 检查清单"), source: "对「reviewer」最近工作的复盘" }]);
    expect(recentChanges(app, { kind: "skill", id: "go-review" })).toHaveLength(1);
    expect(recentChanges(app, { profile: "coder" })).toHaveLength(0);
    // Taken back: the skill and its mount go, and the same text is not made again.
    await click(n.askId!);
    expect(findSkill(app, "go-review")).toBeNull();
    expect(roleOverlay(app, "reviewer").skills.add).not.toContain("go-review");
    expect(proposals()).toEqual([{ kind: "skill", status: "rejected", resolved_by: "undo" }]);
    expect(recentChanges(app, { kind: "skill" })).toMatchObject([{ state: "undone" }]);
    expect((await callTool(review(), "propose_profile_change", args)).text).toContain("同样的改动不再做");
    // Outside a review, and for a prompt or settings, it is still a proposal the owner answers.
    expect(await tool(ctxFor(), "propose_profile_change", { ...args, skill: { ...skill, name: "go-review-chat" } })).toContain("等本人在 Agent 页确认");
    expect(await tool(review(), "propose_profile_change", { target: "reviewer", kind: "settings", title: "加读会话", reason: "需要读原话", settings: { add_tools: ["read_conversation"] } })).toContain("等本人在 Agent 页确认");
    expect(findSkill(app, "go-review-chat")).toBeNull();
    expect(proposals().filter((p) => p.status === "pending").map((p) => p.kind).sort()).toEqual(["settings", "skill"]);
    // A skill the owner switched off is not rewritten back into use.
    saveSkill(app, { name: "held", description: "做法", body: "旧" }, "user");
    setSkillStatus(app, "held", "draft", "user");
    expect((await callTool(review(), "propose_profile_change", { ...args, title: "改 held", skill: { name: "held", description: "做法", body: "新" } })).text).toContain("本人停用了技能 held");
    expect(readSkill(app, "held").body).toBe("旧");
  });

  it("once, lets the reviews' waiting skill proposals take effect together and says so in one notice", async () => {
    saveAgentSpec(app, { name: "code-review", description: "评审", prompt: "按约定评审。" }, "user");
    const reviewRun = (target: string) => createRun(app, { kind: "profile-review", title: `复盘 ${target}`, input: { target }, spaceId: "personal" }).id;
    const propose = (target: string, title: string, body: string, runId: string | null, name = "refund-check") =>
      createProposal(app, { target, kind: "skill", title, reason: "两次被纠正", content: { name, description: "退款核对", body }, runId });
    const older = propose("reviewer", "退款核对清单", "先查订单", reviewRun("reviewer"));
    run(app.db, "update profile_proposals set created_at = ? where id = ?", new Date(Date.now() - 86400_000).toISOString(), older);
    const newer = propose("code-review", "退款核对加一步对账", "先查订单，再对账", reviewRun("code-review"));
    const chat = propose("reviewer", "对话里提的", "做法", createRun(app, { kind: "ask", title: "对话", input: {}, spaceId: "personal" }).id, "from-chat");
    const prompt = createProposal(app, { target: "code-review", kind: "prompt", title: "先报阻塞问题", reason: "两次纠正", content: { prompt: "按约定评审。阻塞问题放最前面。" }, runId: reviewRun("code-review") });
    expect(adoptPendingReviewSkills(app)).toEqual({ applied: 1, left: 0 });
    expect(readSkill(app, "refund-check")).toMatchObject({ status: "active", body: "先查订单，再对账" });
    expect(roleOverlay(app, "reviewer").skills.add).toContain("refund-check");
    expect(readAgentSpec(app, "code-review").skills).toContain("refund-check");
    const status = (id: string) => all<{ status: string; resolved_by: string | null }>(app.db, "select status, resolved_by from profile_proposals where id = ?", id)[0];
    expect([older, newer, chat, prompt].map(status)).toEqual([{ status: "expired", resolved_by: "superseded" }, { status: "applied", resolved_by: "review" }, { status: "pending", resolved_by: null }, { status: "pending", resolved_by: null }]);
    // One notice for all of them; each change is listed and can be taken back, without a notice of its own.
    const told = listNotifications(app);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ title: "复盘提的 1 条技能改动已经生效", urgency: "later", link: "#/agents?tab=skills" });
    expect(told[0].body).toContain("- 技能「refund-check」：退款核对加一步对账（新技能，挂到 code-review、reviewer）");
    const [row] = recentChanges(app, { kind: "skill" });
    expect(row).toMatchObject({ state: "open", review: true, title: "新建了技能「refund-check」" });
    expect(recentChanges(app, { profile: "reviewer" })).toHaveLength(1);
    expect(adoptPendingReviewSkills(app)).toBeNull();
    await click(row.askId);
    expect(findSkill(app, "refund-check")).toBeNull();
    expect(roleOverlay(app, "reviewer").skills.add).not.toContain("refund-check");
    expect(readAgentSpec(app, "code-review").skills).not.toContain("refund-check");
  });

  it("keeps what a rewrite does not set, and leaves a skill the owner wrote or edited to the owner", async () => {
    const review = () => ctxFor({ target: "reviewer" }, "profile-review");
    const change = (name: string, body: string, title = `改 ${name}`) => callTool(review(), "propose_profile_change", { target: "reviewer", kind: "skill", title, reason: "两次被纠正", skill: { name, description: "做法", body }, change_effect: "以前怎样 → 现在怎样。" });
    const proposal = (title: string) => all<{ status: string; reason: string }>(app.db, "select status, reason from profile_proposals where title = ?", title)[0];
    const file = (name: string) => join(app.libraryDir, "_skills", name, "SKILL.md");
    // A skill that came with fields of its own (as a built-in one does): a review's new text keeps them.
    saveSkill(app, { name: "draw", description: "画图", body: "旧步骤" }, "agent");
    writeFileSync(file("draw"), "---\nname: draw\ndescription: 画图\nrequires:\n  - ai:image\nlicense: MIT\n---\n\n旧步骤\n");
    commitLibrary(app.libraryDir, "omem: add built-in skills draw");
    expect(skillEditedByOwner(app, "draw")).toBe(false);
    expect((await change("draw", "新步骤")).text).toContain("已更新并启用");
    expect(readSkill(app, "draw")).toMatchObject({ body: "新步骤", requires: ["ai:image"], status: "active" });
    expect(readSkillFile(app, "draw", "SKILL.md")).toContain("license: MIT");
    expect(pending().map((n) => n.title)).toEqual(["技能「draw」更新了"]);

    // The owner edited it on the web: the review's text waits as a proposal that says why, nothing is replaced, no notice.
    saveSkill(app, { name: "notes", description: "做法", body: "助手写的" }, "agent");
    expect(skillEditedByOwner(app, "notes")).toBe(false);
    saveSkillFile(app, "notes", "SKILL.md", "---\nname: notes\ndescription: 做法\n---\n\n本人改过的\n");
    expect(skillEditedByOwner(app, "notes")).toBe(true);
    const held = await change("notes", "复盘想换成的");
    expect(held.isError).toBe(false);
    expect(held.text).toContain("没有直接换成这一版");
    expect(readSkill(app, "notes").body).toBe("本人改过的");
    expect(proposal("改 notes")).toMatchObject({ status: "pending", reason: "这个技能你自己改过，没有直接换，等你定。\n\n两次被纠正" });
    expect(pending()).toHaveLength(1);
    expect(pendingProfileProposals(app, "owner").map((p) => p.title)).toEqual(["改 notes"]);
    // Two wins in replay do not replace it either; the owner's 采纳 does.
    const id = all<{ id: string }>(app.db, "select id from profile_proposals where title = '改 notes'")[0].id;
    for (const n of [1, 2]) run(app.db, "insert into replay_effects(id, replay_id, target_kind, target_id, effect, note, status, at) values(?,?,?,?,?,?,?,?)", `fx${n}`, `rp${n}`, "skill", `proposal:${id}`, "helped", "", "applied", new Date().toISOString());
    let adopted = false;
    decideSkill(app, `proposal:${id}`, "rp2", () => { adopted = true; });
    expect(adopted).toBe(false);
    expect(readSkill(app, "notes").body).toBe("本人改过的");

    // Edited in the folder without a commit: the owner's too. Switching on and off is not writing it.
    saveSkill(app, { name: "by-hand", description: "做法", body: "助手写的" }, "agent");
    setSkillStatus(app, "by-hand", "draft", "agent");
    setSkillStatus(app, "by-hand", "active", "user");
    expect(skillEditedByOwner(app, "by-hand")).toBe(false);
    writeFileSync(file("by-hand"), "---\nname: by-hand\ndescription: 做法\n---\n\n在文件夹里改的\n");
    expect(skillEditedByOwner(app, "by-hand")).toBe(true);

    // Taking an agent's change back restores an earlier text: whose it is goes by who wrote that one.
    for (const [name, actor] of [["mine", "user"], ["its", "agent"]] as const) {
      saveSkill(app, { name, description: "做法", body: "原来的" }, actor);
      await tool(ctxFor(), "save_skill", { name, description: "做法", body: "助手改的", attach: false });
      expect(skillEditedByOwner(app, name)).toBe(false);
      await click(pending().find((n) => n.title.includes(`「${name}」`))!.askId!);
      expect(readSkill(app, name).body).toBe("原来的");
      expect(skillEditedByOwner(app, name)).toBe(actor === "user");
    }

    // The one-off adoption goes the same way: the owner's own skill is left waiting, and the notice says so.
    run(app.db, "update profile_proposals set status = 'rejected' where status = 'pending'");
    const waiting = createProposal(app, { target: "reviewer", kind: "skill", title: "存量：改 mine", reason: "两次被纠正", content: { name: "mine", description: "做法", body: "复盘想换成的" }, runId: review().runId });
    expect(adoptPendingReviewSkills(app)).toEqual({ applied: 0, left: 1 });
    expect(readSkill(app, "mine").body).toBe("原来的");
    expect(all<{ status: string; reason: string }>(app.db, "select status, reason from profile_proposals where id = ?", waiting)[0]).toMatchObject({ status: "pending", reason: expect.stringContaining("这个技能你自己改过") });
    expect(listNotifications(app).find((n) => n.title === "复盘提的 1 条技能改动仍等你定")?.body).toContain("- 技能「mine」：这个技能你自己改过，没有直接换，等你定。");
  });

  it("still opens, keeps and takes back a notice sent when 保留 was an option", async () => {
    const rule = saveRule(app, { name: "定时检查", description: "旧做法", enabled: true, judge: "code", trigger: { event: "schedule", cron: "0 8 * * *", once: "event", waitMinutes: 0, unless: [] }, conditions: null, actions: [{ type: "notify", urgent: false }] });
    const old = (askId: string) => run(app.db, "update asks set question=?, options=?, ui=null, context=json_remove(context,'$.title','$.notes','$.name','$.notificationId') where id=?",
      "测试这轮的处理：改了 · 规则「定时检查」 · 换时间\n\n原因：换时间\n\n设置\n\n    − trigger.cron: 0 8 * * *", JSON.stringify([{ label: "保留" }, { label: "撤回" }]), askId);
    await tool(ctxFor(), "save_rule", { id: rule.id, description: "新做法", rule: { trigger: { ...rule.trigger, cron: "0 9 * * *" } } });
    const [n] = pending();
    expect(n.title).toBe("规则「定时检查」更新了");
    old(n.askId!);
    const view = behaviorChangeView(app, n.askId!)!;
    expect(view).toMatchObject({ title: "测试这轮的处理：改了 · 规则「定时检查」 · 换时间", reason: "换时间", notes: [], undo: 1, target: { name: rule.id } });
    expect(view.files[0].blocks).toEqual(expect.arrayContaining([{ kind: "del", text: "trigger.cron: 0 8 * * *", rewrite: true }, { kind: "add", text: "trigger.cron: 0 9 * * *", rewrite: true }]));
    expect((await pendingActions(app, "owner")).some((p) => p.askId === n.askId)).toBe(false);
    await click(n.askId!, 0);
    expect(getAsk(app, n.askId!).result).toBe("已保留这次改动。");
    expect(findRule(app, rule.id)?.trigger).toMatchObject({ cron: "0 9 * * *" });
    // A later write while the old notice still waits for its time of day goes into it, with its earlier part summed up by the host.
    run(app.db, "update notifications set read_at=null where id=?", n.id);
    await tool(ctxFor(), "save_rule", { id: rule.id, description: "新做法", rule: { trigger: { ...rule.trigger, cron: "0 10 * * *" } } });
    const [next] = pending();
    old(next.askId!);
    await click(next.askId!, 1);
    expect(findRule(app, rule.id)?.trigger).toMatchObject({ cron: "0 9 * * *" });
  });

  it("sends one Feishu card with 撤回 only, redraws it for a write within the hour, and starts a new notice after that", async () => {
    app.config.lark.ownerOpenId = "ou_owner";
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
      await tool(ctxFor(), "save_skill", { name: "project-a", description: "做法", body: "核对", attach: false, change_effect: "写结论前先核对一遍数字。" });
      expect(cards).toHaveLength(0);
      expect(releaseLater(app, new Date(), { now: true })).toBe(1);
      await vi.waitFor(() => expect(cards[0]).toContain("撤回"));
      expect(cards[0]).toContain("新建了技能「project-a」");
      expect(cards[0]).toContain("写结论前先核对一遍数字。");
      expect(cards[0]).not.toMatch(/保留|现在的全文/);
      // 撤回 is for when something is wrong: a quiet button, not the highlighted one.
      expect(cards[0]).toContain('"type":"default"');
      expect(cards[0]).not.toContain('"type":"primary"');
      const [n] = pending();
      // Already in Feishu: the same card says the rest, no second message.
      await tool(ctxFor(), "save_skill", { name: "project-a", description: "做法", body: "核对两遍", attach: false, change_effect: "核对改成两遍。" });
      await vi.waitFor(() => expect(redrawn.at(-1)).toContain("核对改成两遍。"));
      expect(redrawn.at(-1)).toContain("撤回");
      expect(cards).toHaveLength(1);
      expect(pending()).toMatchObject([{ askId: n.askId, id: n.id, title: "新建了技能「project-a」" }]);
      // Past the hour it is news of its own.
      run(app.db, "update asks set context=json_set(context,'$.notes[0].at',?) where id=?", new Date(Date.now() - 2 * 3600_000).toISOString(), n.askId!);
      await tool(ctxFor(), "save_skill", { name: "project-a", description: "做法", body: "核对三遍", attach: false });
      expect(pending().map((x) => x.title).sort()).toEqual(["技能「project-a」更新了", "新建了技能「project-a」"].sort());
      await click(pending().find((x) => x.title.includes("更新了"))!.askId!);
      expect(readSkill(app, "project-a").body).toBe("核对两遍");
      await handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: "om_change" }, action: { value: { action: "ask:0" } } } as never);
      await vi.waitFor(() => expect(getAsk(app, n.askId!).result).toBe("本人撤回了这次改动。"));
      expect(findSkill(app, "project-a")).toBeNull();
      // Left alone for its days: the card closes as kept, not as something that stopped working.
      await tool(ctxFor(), "save_skill", { name: "project-b", description: "做法", body: "核对", attach: false, change_effect: "发之前先看一遍。" });
      expect(releaseLater(app, new Date(), { now: true })).toBe(1);
      await vi.waitFor(() => expect(cards).toHaveLength(2));
      expect(settleOldChanges(app, Date.now() + 8 * 86400_000)).toBe(1);
      await vi.waitFor(() => expect(redrawn.at(-1)).toContain("已保留：过了 7 天没有撤回"));
      expect(redrawn.at(-1)).not.toMatch(/已失效|"tag":"button"/);
      expect(findSkill(app, "project-b")).not.toBeNull();
    } finally { stop(); setLarkClient(null); }
  });
});
