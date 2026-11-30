import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRun } from "../src/agents/runs.ts";
import { actOnEvolution, evolutionDetail, listEvolution } from "../src/agents/evolution.ts";
import { createProposal } from "../src/agents/proposals.ts";
import { findSkill, saveSkill } from "../src/agents/specs.ts";
import { callTool, type ToolContext } from "../src/agents/tools.ts";
import { run } from "../src/core/db.ts";
import { addIgnoreRule, listIgnoreRules } from "../src/core/notify-lessons.ts";
import { createApiToken, createUser } from "../src/core/users.ts";
import { newId, now } from "../src/core/util.ts";
import { startServer } from "../src/server/http.ts";
import { testApp } from "./helpers.ts";

describe("进化: one list of what changed how the assistant works", () => {
  let app: ReturnType<typeof testApp>;
  beforeEach(() => { app = testApp(); }, 45_000);
  afterEach(() => app.db.close());
  const ctxFor = (kind: Parameters<typeof createRun>[1]["kind"], input: Record<string, unknown> = {}): ToolContext =>
    ({ app, runId: createRun(app, { kind, title: "测试这轮的处理", input, spaceId: "personal" }).id, actor: "agent", spaceId: "personal", spaces: null, tools: null });

  it("brings every source to one shape, opens an entry with its runs and replays, and acts on it through its source", async () => {
    // A review's skill change (in use at once), a chat's edit of a skill, a waiting prompt proposal, a skill proposal with a replay, a rung change, an ignore rule.
    const review = ctxFor("profile-review", { target: "reviewer" });
    await callTool(review, "propose_profile_change", { target: "reviewer", kind: "skill", title: "Go 评审清单", reason: "两次漏了 err 检查", skill: { name: "go-review", description: "评审 Go 改动", body: "1. 每个 err 都要处理" },
      change_effect: "评审 Go 改动时先过一遍 err 检查清单。", change_reason: "两次评审漏了没处理的 err" });
    saveSkill(app, { name: "notes", description: "记笔记", body: "旧做法" }, "user");
    await callTool(ctxFor("ask"), "save_skill", { name: "notes", description: "记笔记", body: "新做法", attach: false, change_effect: "以前按时间记 → 现在按主题记。" });
    const prompt = createProposal(app, { target: "reviewer", kind: "prompt", title: "先报阻塞问题", reason: "本人两次纠正", content: { prompt: "按约定评审。阻塞问题放最前面。" }, runId: review.runId });
    const tried = createProposal(app, { target: "assistant", kind: "skill", title: "回答前核对", reason: "反复使用", content: { name: "audit", description: "退款核对", body: "先查原件" }, runId: ctxFor("ask").runId });
    const base = ctxFor("ask").runId!, replay = newId("rp");
    run(app.db, "insert into replays(id, signal, axis, variant, as_of, base_run_id, status, verdict, judge, at) values(?,?,?,?,?,?,?,?,?,?)", replay, "correction", "K1", JSON.stringify({ candidateId: `proposal:${tried}`, question: "退款到账要几天" }), now(), base, "done", "win", JSON.stringify({ reason: "加上技能后引了原件" }), now());
    run(app.db, "insert into replay_effects(id, replay_id, target_kind, target_id, effect, note, status, at) values(?,?,?,?,?,?,?,?)", newId("fx"), replay, "skill", `proposal:${tried}`, "helped", "", "applied", now());
    run(app.db, "insert into audit_events(at, actor, action, target, detail) values(?,?,?,?,?)", now(), "owner", "mention-reply.demote", "lark:group", JSON.stringify({ runId: base }));
    const rule = addIgnoreRule(app, "构建成功的例行通知不用提醒", "构建成功");

    const { entries, summary, days } = listEvolution(app);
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
    expect(listEvolution(app, { profile: "reviewer" }).entries.map((e) => e.id.split(":")[0]).sort()).toEqual(["change", "proposal"]);
    expect(listEvolution(app, { skill: "audit" }).entries.map((e) => e.id)).toEqual([`proposal:${tried}`]);

    // Opened: the proposal in full, the runs behind it, and each replay as sample, two answers, verdict.
    expect(evolutionDetail(app, `proposal:${tried}`)).toMatchObject({ proposal: { kind: "skill", content: { name: "audit" } }, runs: [{ kind: "ask" }],
      replays: [{ id: replay, axis: "K1", verdict: "win", question: "退款到账要几天", baseRunId: base, reason: "加上技能后引了原件" }] });
    expect(() => evolutionDetail(app, "proposal:none")).toThrow("没有这条记录");

    // Acting goes through each source's own handling.
    await expect(actOnEvolution(app, `proposal:${prompt}`, "undo")).rejects.toThrow("不能这样处理");
    await actOnEvolution(app, of("change:", "go-review").id, "undo");
    expect(findSkill(app, "go-review")).toBeNull();
    await actOnEvolution(app, `proposal:${prompt}`, "reject");
    await actOnEvolution(app, `proposal:${tried}`, "adopt");
    expect(findSkill(app, "audit")).toMatchObject({ status: "active" });
    await actOnEvolution(app, `notify-rule:${rule.id}`, "undo");
    expect(listIgnoreRules(app)).toHaveLength(0);
    const after = listEvolution(app);
    expect(after.summary).toEqual({ applied: 3, undone: 1, pending: 0 });
    expect(after.entries.find((e) => e.id === `proposal:${prompt}`)).toMatchObject({ state: "rejected", actions: [] });
  });

  it("is the owner's: a member is refused", async () => {
    createUser(app, { id: "member", name: "成员", role: "member" });
    const tokens = { owner: createApiToken(app, "owner", "t-owner"), member: createApiToken(app, "member", "t-member") };
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const get = (who: keyof typeof tokens, url: string) => server.inject({ url, headers: { authorization: `Bearer ${tokens[who]}` } });
      expect((await get("member", "/api/evolution")).statusCode).toBe(403);
      expect((await get("owner", "/api/evolution?days=7")).json()).toMatchObject({ days: 7, entries: [], summary: { applied: 0, undone: 0, pending: 0 } });
    } finally { await server.close(); }
  });
});
