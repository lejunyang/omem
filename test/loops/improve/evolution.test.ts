import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { actOnEvolution, evolutionDetail, listEvolution, readChange, reviseTopic } from "../../../src/loops/improve/evolution.ts";
import { createProposal } from "../../../src/context/profiles/proposals/store.ts";
import { loadRole } from "../../../src/kernel/agent/run/runner.ts";
import { findSkill, saveSkill } from "../../../src/kernel/agent/prompt/specs.ts";
import { renderMessages } from "../../../src/kernel/agent/session/sessions.ts";
import { addMessage, createThread, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { run } from "../../../src/core/db.ts";
import { saveRole } from "../../../src/kernel/identity/permissions.ts";
import { profileProposalKind } from "../../../src/context/profiles/proposals/provider.ts";
import { addIgnoreRule, listIgnoreRules } from "../../../src/kernel/asks/notify-lessons.ts";
import { createApiToken, createUser, personalSpaceId } from "../../../src/core/users.ts";
import { newId, now } from "../../../src/core/util.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp } from "../../helpers.ts";

describe("进化: one list of what changed how the assistant works", () => {
  let app: Awaited<ReturnType<typeof testApp>>;
  beforeEach(async () => { app = await testApp(); }, 45_000);
  afterEach(() => app.db.close());
  const ctxFor = async (kind: Parameters<typeof createRun>[1]["kind"], input: Record<string, unknown> = {}): Promise<ToolContext> =>
    ({ userId: "owner", app, runId: (await createRun(app, { userId: "owner", kind, title: "测试这轮的处理", input, spaceId: "personal" })).id, actor: "agent", spaceId: "personal", spaces: null, tools: null });

  it("brings every source to one shape, opens an entry with its runs and replays, and acts on it through its source", async () => {
    // A review's skill change (in use at once), a chat's edit of a skill, a waiting prompt proposal, a skill proposal with a replay, a rung change, an ignore rule.
    const review = await ctxFor("profile-review", { target: "reviewer" });
    await callTool(review, "propose_profile_change", { target: "reviewer", kind: "skill", title: "Go 评审清单", reason: "两次漏了 err 检查", skill: { name: "go-review", description: "评审 Go 改动", body: "1. 每个 err 都要处理" },
      change_effect: "评审 Go 改动时先过一遍 err 检查清单。", change_reason: "两次评审漏了没处理的 err" });
    await saveSkill(app, { name: "notes", description: "记笔记", body: "旧做法" }, "user");
    await callTool(await ctxFor("ask"), "save_skill", { name: "notes", description: "记笔记", body: "新做法", attach: false, change_effect: "以前按时间记 → 现在按主题记。" });
    const prompt = await createProposal(app, { target: "reviewer", kind: "prompt", title: "先报阻塞问题", reason: "本人两次纠正", content: { prompt: "按约定评审。阻塞问题放最前面。" }, runId: review.runId });
    const tried = await createProposal(app, { target: "assistant", kind: "skill", title: "回答前核对", reason: "反复使用", content: { name: "audit", description: "退款核对", body: "先查材料" }, runId: (await ctxFor("ask")).runId });
    const base = (await ctxFor("ask")).runId!, replay = newId("rp");
    await run(app.db, "insert into replays(id, signal, axis, variant, as_of, base_run_id, status, verdict, judge, at) values(?,?,?,?,?,?,?,?,?,?)", replay, "correction", "K1", JSON.stringify({ candidateId: `proposal:${tried}`, question: "退款到账要几天" }), now(), base, "done", "win", JSON.stringify({ reason: "加上技能后引了材料" }), now());
    await run(app.db, "insert into replay_effects(id, replay_id, target_kind, target_id, effect, note, status, at) values(?,?,?,?,?,?,?,?)", newId("fx"), replay, "skill", `proposal:${tried}`, "helped", "", "applied", now());
    await run(app.db, "insert into audit_events(at, actor, action, target, detail) values(?,?,?,?,?)", now(), "owner", "mention-reply.demote", "lark:group", JSON.stringify({ runId: base }));
    const rule = await addIgnoreRule(app, "owner", "构建成功的例行通知不用提醒", "构建成功");

    const { entries, summary, days } = await listEvolution(app);
    expect(days).toBe(30);
    expect(summary).toEqual({ applied: 4, undone: 0, pending: 2 });
    const of = (prefix: string, name?: string) => entries.find((e) => e.id.startsWith(prefix) && (!name || e.object.name === name))!;
    expect(of("change:", "go-review")).toMatchObject({ by: { key: "review", name: "复盘" }, object: { type: "skill", label: "技能", link: "#/agents?tab=skills&name=go-review" }, state: "applied", actions: ["undo"], daysLeft: 7,
      effect: expect.stringContaining("err 检查清单"), reason: "两次评审漏了没处理的 err（对「reviewer」最近工作的复盘）", runs: [review.runId], compare: expect.stringMatching(/^#\/ui\//) });
    expect(of("change:", "notes")).toMatchObject({ by: { key: "chat" }, state: "applied", effect: "以前按时间记 → 现在按主题记。" });
    expect(of(`proposal:${prompt}`)).toMatchObject({ by: { key: "review" }, object: { type: "profile", label: "提示词", name: "reviewer", link: "#/agents?tab=agents&role=reviewer" }, state: "pending", actions: ["adopt", "reject"], daysLeft: 14 });
    expect(of(`proposal:${tried}`)).toMatchObject({ by: { key: "chat" }, object: { type: "skill", name: "audit" }, tally: { wins: 1, losses: 0 } });
    expect(of("reply-level:")).toMatchObject({ by: { key: "feedback" }, object: { label: "代你回复的档位", name: "群里找你的人" }, effect: expect.stringContaining("退回草稿"), runs: [base] });
    expect(of("notify-rule:")).toMatchObject({ effect: "这类通知不再推到飞书：构建成功的例行通知不用提醒", actions: ["undo"] });
    // The review's own applied proposal is not listed twice.
    expect(entries.filter((e) => e.object.name === "go-review")).toHaveLength(1);
    // The same list, narrowed to one profile or one skill.
    expect((await listEvolution(app, { profile: "reviewer" })).entries.map((e) => e.id.split(":")[0]).sort()).toEqual(["change", "proposal"]);
    expect((await listEvolution(app, { skill: "audit" })).entries.map((e) => e.id)).toEqual([`proposal:${tried}`]);

    // Opened: the proposal in full, the runs behind it, and each replay as sample, two answers, verdict.
    expect(await evolutionDetail(app, `proposal:${tried}`)).toMatchObject({ proposal: { kind: "skill", content: { name: "audit" } }, runs: [{ kind: "ask" }],
      replays: [{ id: replay, axis: "K1", verdict: "win", question: "退款到账要几天", baseRunId: base, reason: "加上技能后引了材料" }] });
    await expect(() => evolutionDetail(app, "proposal:none")).rejects.toThrow("没有这条记录");

    // Acting goes through each source's own handling.
    await expect(actOnEvolution(app, `proposal:${prompt}`, "undo", "owner")).rejects.toThrow("不能这样处理");
    await actOnEvolution(app, of("change:", "go-review").id, "undo", "owner");
    expect(findSkill(app, "go-review")).toBeNull();
    await actOnEvolution(app, `proposal:${prompt}`, "reject", "owner");
    await actOnEvolution(app, `proposal:${tried}`, "adopt", "owner");
    expect(findSkill(app, "audit")).toMatchObject({ status: "active" });
    await actOnEvolution(app, `notify-rule:${rule.id}`, "undo", "owner");
    expect(await listIgnoreRules(app, "owner")).toHaveLength(0);
    const after = await listEvolution(app);
    expect(after.summary).toEqual({ applied: 3, undone: 1, pending: 0 });
    expect(after.entries.find((e) => e.id === `proposal:${prompt}`)).toMatchObject({ state: "rejected", actions: [] });
  });

  it("隐藏个人空间时，列表、直链和操作都不能读出那次运行的建议", async () => {
    const userId = (await createUser(app, { id: "member", name: "成员" })).id;
    const spaceId = personalSpaceId(userId);
    const source = await createRun(app, { userId, kind: "ask", title: "私人草稿", spaceId, input: { spaces: [spaceId] } });
    const id = "proposal:" + await createProposal(app, { target: "reviewer", kind: "prompt", title: "私人建议",
      reason: "从个人空间整理", content: { prompt: "检查证据及上下文，先报告阻塞问题。" }, runId: source.id });
    expect((await evolutionDetail(app, id)).entry.runs).toEqual([source.id]);
    await expect(actOnEvolution(app, id, "reject", userId)).rejects.toMatchObject({ status: 403 });
    app.config.members.ownerSeesPersonal = false;
    expect((await listEvolution(app)).entries.map(e => e.id)).not.toContain(id);
    await expect(() => evolutionDetail(app, id)).rejects.toThrow("没有这条记录");
    await expect(actOnEvolution(app, id, "adopt", "owner")).rejects.toMatchObject({ status: 404 });
    app.config.members.ownerSeesPersonal = true;
    expect((await evolutionDetail(app, id)).entry.state).toBe("pending");
  });

  it("is the owner's: a member is refused", async () => {
    await createUser(app, { id: "member", name: "成员", role: "member" });
    const tokens = { owner: await createApiToken(app, "owner", "t-owner"), member: await createApiToken(app, "member", "t-member") };
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const get = (who: keyof typeof tokens, url: string) => server.inject({ url, headers: { authorization: `Bearer ${tokens[who]}` } });
      expect((await get("member", "/api/evolution")).statusCode).toBe(403);
      expect((await get("owner", "/api/evolution?days=7")).json()).toMatchObject({ days: 7, entries: [], summary: { applied: 0, undone: 0, pending: 0 } });
    } finally { await server.close(); }
  });

  /** A conversation the owner opened from one entry (POST /api/ask `evolution`), and a run of it. */
  const followUp = async (entry: string) => {
    const thread = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
    await addMessage(app, thread.id, "user", "把第二步改掉", null, { evolution: { id: entry, ...await reviseTopic(app, entry, "owner") } });
    return { thread, ctx: () => ctxFor("ask", { conversationId: thread.id }) };
  };

  it("接着改: a change made in the conversation opened from an entry is a new entry linked to it, with its own 撤回", async () => {
    await saveSkill(app, { name: "notes", description: "记笔记", body: "旧做法" }, "user");
    await callTool(await ctxFor("ask"), "save_skill", { name: "notes", description: "记笔记", body: "按主题记", attach: false, change_effect: "以前按时间记 → 现在按主题记。" });
    const first = (await listEvolution(app)).entries.find((e) => e.object.name === "notes")!;
    expect(first).toMatchObject({ revise: true, follows: null, followedBy: [] });

    // What the assistant is told with the owner's message: which thing, what it did, where the rest is read.
    const { thread, ctx } = await followUp(first.id);
    const told = await renderMessages(await threadMessages(app, thread.id, { limit: 5 }), app);
    expect(told).toContain("把第二步改掉");
    expect(told).toContain("技能「notes」");
    expect(told).toContain(`read_change("${first.id}")`);
    expect(told).toContain("以前按时间记 → 现在按主题记。");
    const read = await callTool(await ctx(), "read_change", { id: first.id });
    expect(read.text).toContain("- 旧做法");
    expect(read.text).toContain("+ 按主题记");

    // Within the hour a write to the same skill would be folded into the first notice; one asked for from that entry is not.
    await callTool(await ctx(), "save_skill", { name: "notes", description: "记笔记", body: "按主题记，每条带日期", attach: false, change_effect: "每条笔记带上日期。" });
    let list = (await listEvolution(app)).entries.filter((e) => e.object.name === "notes");
    expect(list).toHaveLength(2);
    const next = list.find((e) => e.id !== first.id)!;
    expect(next).toMatchObject({ effect: "每条笔记带上日期。", state: "applied", actions: ["undo"], follows: { id: first.id, what: "技能「notes」" }, followedBy: [] });
    expect(list.find((e) => e.id === first.id)).toMatchObject({ follows: null, followedBy: [{ id: next.id, state: "applied" }] });
    expect(await readChange(app, next.id)).toContain(first.id);
    // One more write in the same conversation goes into the follow-up's own notice.
    await callTool(await ctx(), "save_skill", { name: "notes", description: "记笔记", body: "按主题记，每条带日期和来源", attach: false, change_effect: "还带上来源。" });
    list = (await listEvolution(app)).entries.filter((e) => e.object.name === "notes");
    expect(list).toHaveLength(2);
    // A change to something else in that conversation continues nothing.
    await callTool(await ctx(), "save_skill", { name: "other", description: "别的", body: "别的做法", attach: false });
    expect((await listEvolution(app)).entries.find((e) => e.object.name === "other")).toMatchObject({ follows: null });
    // Taking the follow-up back leaves the first change in use.
    await actOnEvolution(app, next.id, "undo", "owner");
    expect(findSkill(app, "notes")!.body).toBe("按主题记");
    expect((await listEvolution(app)).entries.find((e) => e.id === next.id)).toMatchObject({ state: "undone", revise: false });
    // What the assistant has no tool for is not offered.
    const rule = await addIgnoreRule(app, "owner", "构建成功的例行通知不用提醒", "构建成功");
    expect((await listEvolution(app)).entries.find((e) => e.id === `notify-rule:${rule.id}`)).toMatchObject({ revise: false });
    await expect(() => reviseTopic(app, `notify-rule:${rule.id}`, "owner")).rejects.toThrow("不能接着改");
  });

  it("成员只改获准草稿，提议版本变化后旧对话不能覆盖，采纳仍需人确认", async () => {
    const userId = "writer", spaceId = personalSpaceId(userId);
    const permissions = ["agents.manage", "profiles.changes.view", "profiles.proposals.edit"];
    const role = { id: "profile-writer", scope: "global" as const, name: "档案编辑" };
    await saveRole(app, { ...role, permissions });
    await createUser(app, { id: userId, name: "小林", role: role.id });
    const thread = await createThread(app, { userId, spaceId, channel: "web" });
    const ask = await createRun(app, { kind: "ask", title: "改档案", userId, spaceId, input: { conversationId: thread.id } });
    const ctx: ToolContext = { app, userId, runId: ask.id, spaceId, spaces: [spaceId], actor: "agent", tools: null };
    const draft = { target: "reviewer", kind: "prompt" as const, title: "调整顺序", reason: "读起来更方便" };
    const other = await createProposal(app, { ...draft, content: { prompt: "原稿" }, runId: null });
    const id = await createProposal(app, { ...draft, content: { prompt: "自己提出的版本" }, runId: ask.id });
    expect(id).not.toBe(other);
    const caller = { userId, runId: null };
    const own = await profileProposalKind.read(app, id, caller);
    expect(own.originView).toMatchObject({ revision: "draft" });
    expect(own.diff).toMatchObject([{ before: null, after: "自己提出的版本" }]);
    await saveRole(app, { ...role, permissions: ["profiles.changes.view", "profiles.proposals.edit"] });
    expect((await profileProposalKind.read(app, id, caller)).originView).not.toHaveProperty("revision");
    await expect(reviseTopic(app, "proposal:" + id, userId)).rejects.toMatchObject({ status: 403 });
    await saveRole(app, { ...role, permissions });
    const read = (id: string) => callTool(ctx, "read_change", { id: "proposal:" + id });
    expect((await read(id)).text).toContain("自己提出的版本");
    expect((await read(other)).isError).toBe(true);
    await expect(reviseTopic(app, "proposal:" + other, userId)).rejects.toMatchObject({ status: 404 });
    await saveRole(app, { ...role, permissions: [...permissions, "profiles.proposals.decide"] });
    expect((await read(other)).text).toContain("原稿");
    const entry = "proposal:" + other;
    const revise = () => callTool(ctx, "revise_proposal", { id: other, prompt: "修改后的正文" });
    expect((await revise()).isError).toBe(true);
    const before = await profileProposalKind.read(app, other, caller);
    expect(before.originView).toMatchObject({ revision: "draft" });
    const topic = await reviseTopic(app, entry, userId, before.proposal.version);
    await addMessage(app, thread.id, "user", "先写问题", null, { userId, evolution: { id: entry, ...topic } });
    const reply = await revise();
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain("确认后生效");
    const revised = await profileProposalKind.read(app, other, caller);
    expect(revised.proposal.state).toBe("pending");
    expect(revised.proposal.version).not.toBe(before.proposal.version);
    await expect(reviseTopic(app, entry, userId, before.proposal.version)).rejects.toMatchObject({ status: 409 });
    expect(revised.diff).toMatchObject([{ after: "修改后的正文" }]);
    expect((await revise()).isError).toBe(true);
    await saveRole(app, { ...role, permissions });
    expect((await read(other)).isError).toBe(true);
    await expect(profileProposalKind.adopt!(app, revised.proposal, caller)).rejects.toMatchObject({ status: 404 });
  });

  it("接着改 on a waiting proposal: the version asked for takes effect as a change, and the proposal gives way to it", async () => {
    const review = await ctxFor("profile-review", { target: "reviewer" });
    const prompt = await createProposal(app, { target: "reviewer", kind: "prompt", title: "先报阻塞问题", reason: "本人两次纠正", content: { prompt: "按约定评审。阻塞问题放最前面。" }, runId: review.runId });
    const skill = await createProposal(app, { target: "assistant", kind: "skill", title: "回答前核对", reason: "反复使用", content: { name: "audit", description: "退款核对", body: "先查材料" }, runId: review.runId });
    expect((await evolutionDetail(app, `proposal:${prompt}`)).compare).toMatchObject([{ name: "提示词", status: "changed" }]);
    expect((await evolutionDetail(app, `proposal:${skill}`)).compare).toMatchObject([{ name: "技能正文", status: "added", blocks: [{ kind: "add", text: "先查材料" }] }]);
    expect(await readChange(app, `proposal:${prompt}`)).toContain("阻塞问题放最前面");

    // Only in the conversation the owner opened from that proposal.
    expect((await callTool(await ctxFor("ask"), "revise_proposal", { id: prompt, prompt: "按约定评审。" })).text).toContain("接着改");
    const a = await followUp(`proposal:${prompt}`);
    expect(await renderMessages(await threadMessages(app, a.thread.id, { limit: 5 }), app)).toContain(`revise_proposal("${prompt}"`);
    expect((await callTool(await a.ctx(), "revise_proposal", { id: skill, prompt: "x" })).text).toContain("接着改");
    const done = await callTool(await a.ctx(), "revise_proposal", { id: prompt, prompt: "按约定评审。阻塞问题放最前面，其余按文件顺序。", change_effect: "评审结论先写阻塞问题，其余按文件顺序。", change_reason: "你说其余的按文件顺序" });
    expect(done.isError).toBeFalsy();
    expect(loadRole("reviewer", app).body).toContain("其余按文件顺序");
    let entries = (await listEvolution(app)).entries;
    const change = entries.find((e) => e.id.startsWith("change:") && e.object.name === "reviewer")!;
    expect(change).toMatchObject({ state: "applied", actions: ["undo"], effect: "评审结论先写阻塞问题，其余按文件顺序。", follows: { id: `proposal:${prompt}`, state: "superseded" } });
    expect(entries.find((e) => e.id === `proposal:${prompt}`)).toMatchObject({ state: "superseded", actions: [], revise: false, followedBy: [{ id: change.id }] });
    // Once is all: the proposal is closed.
    expect((await callTool(await a.ctx(), "revise_proposal", { id: prompt, prompt: "再改" })).text).toContain("已经处理过");

    // A skill proposal: the assistant saves the text the owner asked for with save_skill, and the proposal gives way the same.
    const b = await followUp(`proposal:${skill}`);
    expect((await callTool(await b.ctx(), "revise_proposal", { id: skill, prompt: "x" })).text).toContain("save_skill");
    await callTool(await b.ctx(), "save_skill", { name: "audit", description: "退款核对", body: "先查材料，再对金额", agent: "assistant", change_effect: "回答退款前先查材料再对金额。" });
    entries = (await listEvolution(app)).entries;
    expect(entries.find((e) => e.id === `proposal:${skill}`)).toMatchObject({ state: "superseded", followedBy: [{ what: "技能「audit」" }] });
    expect((await listEvolution(app)).summary.pending).toBe(0);
  });

  it("a member cannot open a conversation from an entry", async () => {
    await createUser(app, { id: "member", name: "成员", role: "member" });
    const token = await createApiToken(app, "member", "t-member");
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const r = await server.inject({ method: "POST", url: "/api/ask", headers: { authorization: `Bearer ${token}` }, payload: { text: "改一下", evolution: "change:none" } });
      expect(r.statusCode).toBe(403);
    } finally { await server.close(); }
  });
});
