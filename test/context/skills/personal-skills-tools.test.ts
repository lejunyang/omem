import { describe, expect, it } from "vitest";
import { evolutionDetail, listEvolution } from "../../../src/loops/improve/evolution.ts";
import { findPersonalSkill, personalSkillByAgent, personalSkillLines, savePersonalSkill } from "../../../src/context/skills/personal-skills.ts";
import { applyProposal, rejectProposal } from "../../../src/context/profiles/proposals/apply.ts";
import { createProposal } from "../../../src/context/profiles/proposals/store.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { personalSkillUse } from "../../../src/context/skills/skill-promote.ts";
import { findSkill, saveSkill, spaceSkillNames } from "../../../src/kernel/agent/prompt/specs.ts";
import { addMessage, createThread } from "../../../src/kernel/agent/session/threads.ts";
import { callTool, issueToolToken, revokeToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { all, one } from "../../../src/core/db.ts";
import { fileHistory } from "../../../src/core/git.ts";
import { setAssist } from "../../../src/kernel/identity/member-assist.ts";
import { createSpace, getSpace, updateSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, OWNER, personalSpaceId, removeMember, setUserRole } from "../../../src/core/users.ts";
import { contentVersion, recordChoice } from "../../../src/context/items/choices.ts";
import { importText } from "../../../src/context/sources/import.ts";
import type { App } from "../../../src/core/app.ts";
import { assignRun, releaseAssignment } from "../../../src/kernel/identity/run-subjects.ts";
import { prepareRun } from "../../../src/kernel/agent/run/prepare.ts";
import { loadSkillGroups, saveSkillGroups } from "../../../src/context/skills/skill-groups.ts";
import { createRecording, getRecording } from "../../../src/adapters/remote/recording/recordings.ts";
import { prepareSkillVectors, suggestSkills } from "../../../src/context/skills/skill-suggest.ts";
import { setEmbedderForTests } from "../../../src/context/search/vectors/embeddings.ts";
import { fakeEmbedder, testApp } from "../../helpers.ts";

/** 小王 and 小林, members; 小王 edits 项目 A, nobody but the owner reads 项目 B. Everyone may have skills of their own. */
async function team() {
  const app = await testApp();
  await createUser(app, { name: "小王", id: "xiaowang", role: "member" });
  await createUser(app, { name: "小林", id: "xiaolin", role: "member" });
  await createSpace(app, { id: "proj", name: "项目 A" });
  await createSpace(app, { id: "other", name: "项目 B" });
  await addMember(app, "proj", "xiaowang", "editor");
  await setAssist(app, { defaults: { skills: true } });
  return app;
}

/** A tool context for one run of `userId`: their own turn in a conversation (they said something), or a run nobody spoke in. */
async function ctxFor(app: App, userId: string, opts: { spoke?: boolean } = {}) {
  const space = personalSpaceId(userId);
  const thread = await createThread(app, { spaceId: space, channel: "web", userId });
  const said = opts.spoke === false ? [] : [await addMessage(app, thread.id, "user", "把刚才整理周报的步骤存成我的技能", null, userId === OWNER ? {} : { userId })];
  const r = await createRun(app, { kind: "ask", spaceId: space, title: "对话", userId, input: { conversationId: thread.id, messageIds: said, ...(userId === OWNER ? {} : { userId }) } });
  return (await toolContextForToken(app, issueToolToken({ runId: r.id, spaceId: space, spaces: null, tools: null, actor: "agent", userId })))!;
}
const weekly = { name: "weekly", description: "整理周报", body: "先按项目分段，再列风险。" };
const notices = async (app: App, userId: string) => (await all<{ title: string }>(app.db, "select title from notifications where user_id = ? order by at", userId)).map((n) => n.title);

describe("personal skills in tools", () => {
  it("saves a member's skill as their own in their conversation, and only their runs read it", async () => {
    const app = await team();
    const wang = await ctxFor(app, "xiaowang");
    const saved = await callTool(wang, "save_skill", { ...weekly, change_effect: "以后写周报照这个顺序。" });
    expect(saved.isError, saved.text).toBe(false);
    expect(saved.text).toContain("小王自己的技能 weekly");
    expect(findSkill(app, "weekly")).toBeNull();
    expect(findPersonalSkill(app, "xiaowang", "weekly")).toMatchObject({ body: weekly.body, status: "active" });
    expect(personalSkillByAgent(app, "xiaowang", "weekly")).toBe(true);
    expect(fileHistory(app.libraryDir, "_users/xiaowang/skills/weekly/SKILL.md", 1)[0].message).toBe("agent: create personal skill weekly for xiaowang");
    expect(await notices(app, "xiaowang")).toEqual(["新建了你的个人技能「weekly」"]);
    expect(await notices(app, OWNER)).toEqual([]);

    expect((await callTool(wang, "list_skills", {})).text).toContain("- weekly（个人）：整理周报");
    const read = await callTool(wang, "read_skill", { name: "weekly" });
    expect(read.text).toContain("# weekly（个人技能）");
    expect(read.text).toContain(weekly.body);
    // Reading it in a run counts once for that run.
    await callTool(wang, "read_skill", { name: "weekly" });
    expect((await personalSkillUse(app, "xiaowang", "weekly", 14)).runs).toBe(1);
    expect(await personalSkillLines(app, "xiaowang")).toBe("- weekly：整理周报");

    for (const other of ["xiaolin", OWNER]) {
      const ctx = await ctxFor(app, other);
      expect((await callTool(ctx, "list_skills", {})).text).not.toContain("weekly");
      const r = await callTool(ctx, "read_skill", { name: "weekly" });
      expect(r.isError).toBe(true);
      expect(r.text).toContain("没有名为 weekly 的技能");
    }
  });

  it("为成员办事只用双方能读的团队技能，切回本人或只借登录保留本人范围", async ({ onTestFinished }) => {
    const app = await team();
    const member = "xiaowang";
    const runId = (await createRun(app, { kind: "agent", title: "核对周报", userId: OWNER, spaceId: "proj" })).id;
    onTestFinished(() => { releaseAssignment(runId); app.db.close(); });
    const ctx = { app, userId: OWNER, runId, actor: "agent" as const, spaceId: "proj", spaces: null, tools: null };
    const read = (name: string, file?: string) => callTool(ctx, "read_skill", { name, file });
    const list = (group?: string) => callTool(ctx, "list_skills", { group, include_drafts: true });
    const privateFile = "references/checks.md", script = "scripts/check.txt";
    for (const [user, name] of [[OWNER, "owner-guide"], [member, "member-guide"]])
      savePersonalSkill(app, user, { ...weekly, name, files: { [privateFile]: "个人参考" } }, "user");
    await saveSkill(app, { ...weekly, files: { "references/readme.md": "团队说明", [script]: "内部步骤" } }, "user");
    for (const name of ["hidden-report", "report-draft", "retired-report"])
      await saveSkill(app, { ...weekly, name, status: name === "report-draft" ? "draft" : "active" }, "user");
    await updateSpace(app, "proj", { settings: { skills: ["weekly"] } });
    await updateSpace(app, "other", { settings: { skills: ["hidden-report"] } });
    const group = "reports";
    saveSkillGroups(app, { groups: { reports: { enabled: true, description: "也含 hidden-report" } }, skills: {
      weekly: { group }, "hidden-report": { group }, "report-draft": { group }, "retired-report": { group, enabled: false },
    } });
    const direct = await ctxFor(app, member);
    expect((await callTool(direct, "read_skill", { name: "member-guide", file: privateFile })).text).toBe("个人参考");
    expect((await callTool(direct, "read_skill", { name: "owner-guide" })).isError).toBe(true);
    const own = (await list()).text;
    expect(own).toContain("owner-guide");
    expect((await read("weekly", script)).text).toBe("内部步骤");

    await assignRun(app, runId, member, true);
    for (const text of [(await list()).text, (await list(group)).text, (await read(group)).text]) {
      expect(text).not.toMatch(/owner-guide|member-guide|hidden-report|report-draft|retired-report/);
      expect(text).not.toContain(app.libraryDir);
      expect(text).toContain("reports");
    }
    expect((await list(group)).text).toContain("weekly");
    expect((await read("weekly", "references/readme.md")).text).toBe("团队说明");
    expect((await read("weekly", "SKILL.md")).text).toContain(weekly.body);
    expect((await read("weekly", script)).isError).toBe(true);
    expect((await read("weekly")).text).not.toContain(script);
    for (const name of ["owner-guide", "member-guide", "hidden-report", "report-draft", "retired-report"]) {
      expect((await read(name)).isError, name).toBe(true);
      expect((await read(name, privateFile)).isError, name).toBe(true);
    }
    // An approval or omem_call cannot turn a shared run into either person's own conversation.
    for (const scope of [undefined, "personal", "team"])
      expect((await callTool({ ...ctx, approved: true }, "save_skill", { ...weekly, name: "new-guide", scope })).isError).toBe(true);
    expect((await callTool(ctx, "omem_call", { tool: "save_skill", args: { ...weekly, scope: "team", body: "改掉原文" } })).isError).toBe(true);
    expect((await callTool({ ...ctx, approved: true }, "share_skill", { name: "owner-guide", to: "all", note: "团队版" })).isError).toBe(true);
    expect(findSkill(app, "weekly")?.body).toBe(weekly.body);
    expect(findSkill(app, "new-guide")).toBeNull();
    expect(findSkill(app, "owner-guide")).toBeNull();
    for (const user of [OWNER, member]) expect(findPersonalSkill(app, user, "new-guide")).toBeNull();

    await removeMember(app, "proj", member);
    expect((await read("weekly")).isError).toBe(true);
    await setAssist(app, { people: { [member]: { skills: false } } });
    expect((await callTool(ctx, "save_skill", weekly)).deniedCapability).toBe("skills.own");
    await assignRun(app, runId, member, false);
    expect((await list()).text).toBe(own);
    expect((await read("weekly", script)).text).toBe("内部步骤");
    await assignRun(app, runId, member, true);
    const pending = read("owner-guide");
    releaseAssignment(runId);
    expect((await pending).isError).toBe(true);
    expect((await list()).text).toBe(own);
    await assignRun(app, runId, null);
    expect((await read("owner-guide", privateFile)).text).toBe("个人参考");
  });

  it("为有管理权的成员改团队技能时仍受本轮范围限制，批量改动和个人录制不例外", async ({ onTestFinished }) => {
    const app = await team();
    const member = "xiaowang";
    await setUserRole(app, member, "admin");
    const runId = (await createRun(app, { kind: "agent", title: "整理技能", userId: OWNER, spaceId: "proj" })).id;
    onTestFinished(() => { releaseAssignment(runId); app.db.close(); });
    const ctx = { app, userId: OWNER, runId, actor: "agent" as const, spaceId: "proj", spaces: ["proj"], tools: null };
    await saveSkill(app, weekly, "user");
    await saveSkill(app, { ...weekly, name: "other-report" }, "agent");
    const proposal = await createProposal(app, {
      target: "assistant", kind: "skill", title: "调整顺序", reason: "复盘",
      content: { ...weekly, name: "review-guide", body: "只有本人能看的提议" }, runId: null,
    });
    const readChange = () => callTool(ctx, "read_change", { id: "proposal:" + proposal });
    await updateSpace(app, "other", { settings: { skills: ["other-report"] } });
    saveSkillGroups(app, { groups: { reports: { enabled: true } }, skills: {
      weekly: { group: "reports" }, "other-report": { group: "reports" },
    } });
    const rec = await createRecording(app, { id: "sample-rec", kind: "desktop", goal: "周报", target: "示例", dir: app.home, conversationId: null, userId: OWNER });
    await assignRun(app, runId, member, true);
    const save = (extra: Record<string, unknown>) => callTool(ctx, "save_skill", { ...weekly, body: "更新后", ...extra });
    expect((await save({ name: "other-report" })).isError).toBe(true);
    expect((await readChange()).isError).toBe(true);
    const proposed = await callTool(ctx, "propose_profile_change", {
      target: "reviewer", kind: "skill", title: "调整顺序", reason: "复盘",
      skill: { ...weekly, name: "other-report", body: "改动" },
    });
    expect(proposed.isError, proposed.text).toBe(true);
    expect((await save({ scope: "personal" })).isError).toBe(true);
    expect((await save({ from_recording: rec.id })).isError).toBe(true);
    expect((await save({ files: { "browser/steps.json": "{}" } })).text).toContain("个人录制");
    expect((await getRecording(app, rec.id)).skill).toBeNull();
    const change = { name: "weekly", purpose: "汇总" };
    for (const args of [
      { skills: [change, { name: "other-report", enabled: false }] },
      { skills: [change], groups: [{ id: "reports", enabled: false }] },
    ]) expect((await callTool(ctx, "organize_skills", args)).isError).toBe(true);
    expect(loadSkillGroups(app).skills.weekly.purpose).toBeUndefined();
    expect(loadSkillGroups(app).groups.reports.enabled).toBe(true);
    expect(findSkill(app, "other-report")?.body).toBe(weekly.body);
    expect((await save({ scope: "team" })).isError).toBe(false);
    expect(findSkill(app, "weekly")?.body).toBe("更新后");
    expect((await callTool(ctx, "organize_skills", { skills: [change] })).isError).toBe(false);
    expect(loadSkillGroups(app).skills.weekly.purpose).toBe("汇总");
    await assignRun(app, runId, member, false);
    expect((await readChange()).text).toContain("只有本人能看的提议");
    expect((await save({ name: "recorded-guide", from_recording: rec.id })).isError).toBe(false);
    expect((await getRecording(app, rec.id)).skill).toBe("recorded-guide");
  });

  it("准备运行前已切到为成员做时，技能目录和空间挂载也取交集", async ({ onTestFinished }) => {
    const app = await team();
    app.baseUrl = "http://127.0.0.1:1";
    const runId = (await createRun(app, { kind: "agent", title: "整理周报", userId: OWNER, spaceId: "personal" })).id;
    onTestFinished(() => { releaseAssignment(runId); app.db.close(); });
    await saveSkill(app, weekly, "user");
    await saveSkill(app, { ...weekly, name: "closed-team", description: "核对退款金额和分摊清单" }, "user");
    await saveSkill(app, { ...weekly, name: "old-guide", status: "draft" }, "user");
    saveSkillGroups(app, { groups: { reports: { enabled: true, description: "包含 old-guide" } }, skills: {
      weekly: { group: "reports" }, "old-guide": { group: "reports" },
    } });
    await updateSpace(app, "personal", { settings: { skills: ["closed-team"] } });
    savePersonalSkill(app, OWNER, { ...weekly, name: "owner-guide" }, "user");
    savePersonalSkill(app, "xiaowang", { ...weekly, name: "member-guide" }, "user");
    const system = async (forMember: boolean) => {
      await assignRun(app, runId, "xiaowang", forMember);
      const prep = await prepareRun(app, { actor: { role: "assistant" }, spaceId: "personal", runId });
      try { return prep.system; } finally { await revokeToolToken(prep.token); }
    };
    const assigned = await system(true);
    expect(assigned).toContain("reports");
    expect(assigned).not.toMatch(/owner-guide|member-guide|closed-team|old-guide/);
    const loan = await system(false);
    expect(loan).toContain("closed-team");
    expect(loan).toContain("old-guide");
    expect(loan).toContain("owner-guide");
    expect(loan).not.toContain("member-guide");

    app.config.embeddings.provider = "local";
    setEmbedderForTests(fakeEmbedder());
    onTestFinished(() => setEmbedderForTests(null));
    expect(await prepareSkillVectors(app)).toBe(true);
    const query = { sourceSpace: "personal", text: "核对退款金额和分摊清单" };
    expect((await suggestSkills(app, query)).map(hit => hit.name)).toContain("closed-team");
    await assignRun(app, runId, "xiaowang", true);
    const prep = await prepareRun(app, { actor: { role: "assistant" }, spaceId: "personal", runId });
    try {
      expect(prep.skillSuggest?.outside).toContain("closed-team");
      expect((await suggestSkills(app, { ...query, outside: prep.skillSuggest?.outside })).map(hit => hit.name)).not.toContain("closed-team");
    } finally { await revokeToolToken(prep.token); }
  });

  it("leaves a background run, a member without the switch and extra attachments out", async () => {
    const app = await team();
    const quiet = await callTool(await ctxFor(app, "xiaowang", { spoke: false }), "save_skill", weekly);
    expect(quiet.isError).toBe(true);
    expect(quiet.text).toContain("自己的对话里");
    const attached = await callTool(await ctxFor(app, "xiaowang"), "save_skill", { ...weekly, agent: "reviewer" });
    expect(attached.text).toContain("个人技能不挂档案");
    const script = await callTool(await ctxFor(app, "xiaowang"), "save_skill", { ...weekly, files: { "run.sh": "echo hi" } });
    expect(script.text).toContain("references/ 下的 Markdown");
    expect(findPersonalSkill(app, "xiaowang", "weekly")).toBeNull();

    // The owner took 建自己的技能 back from 小林: no save, and what she had is no longer loaded.
    savePersonalSkill(app, "xiaolin", weekly, "user");
    await setAssist(app, { people: { xiaolin: { skills: false } } });
    const lin = await ctxFor(app, "xiaolin");
    const denied = await callTool(lin, "save_skill", { ...weekly, name: "daily" });
    expect(denied.isError).toBe(true);
    expect(findPersonalSkill(app, "xiaolin", "daily")).toBeNull();
    expect(await personalSkillLines(app, "xiaolin")).toBe("");
    expect((await callTool(lin, "list_skills", {})).text).not.toContain("weekly");
  });

  it("does not write again by itself a skill its person threw away", async () => {
    const app = await team();
    await callTool(await ctxFor(app, "xiaowang"), "save_skill", weekly);
    // What DELETE /api/my/skills/:name records for one the assistant wrote.
    await recordChoice(app, { userId: "xiaowang", kind: "skill", target: "personal:weekly", version: contentVersion(weekly.body), choice: "drop", via: "web" });
    const again = await callTool(await ctxFor(app, "xiaowang"), "save_skill", weekly);
    expect(again.isError).toBe(true);
    expect(again.text).toContain("一个月内不要自己再存同样的");
    const asked = await callTool(await ctxFor(app, "xiaowang"), "save_skill", { ...weekly, owner_request: "把刚才整理周报的步骤存成我的技能" });
    expect(asked.isError, asked.text).toBe(false);
  });

  it("offers a skill to a space: checked, proposed, adopted under another name, the person's copy gone", async () => {
    const app = await team();
    const wang = await ctxFor(app, "xiaowang");
    await callTool(wang, "save_skill", weekly);

    const far = await callTool(wang, "share_skill", { name: "weekly", to: "other", note: "组里都这么写" });
    expect(far.text).toContain("没有可以提过去的空间 other");
    const mine = await importText(app, personalSpaceId("xiaowang"), { title: "我的周报", text: "上周做了什么" });
    const cited = await callTool(wang, "share_skill", { name: "weekly", to: "proj", body: `照 [样例](src:${mine.id}#L1-L1) 写。`, note: "组里都这么写" });
    expect(cited.isError).toBe(true);
    expect(cited.text).toContain(`src:${mine.id}`);
    const quiet = await callTool(await ctxFor(app, "xiaowang", { spoke: false }), "share_skill", { name: "weekly", to: "proj", note: "组里都这么写" });
    expect(quiet.text).toContain("自己的对话里");

    const shared = await importText(app, "proj", { title: "周报模板", text: "项目、进展、风险" });
    const ok = await callTool(wang, "share_skill", { name: "weekly", to: "proj", body: `照 [模板](src:${shared.id}#L1-L1) 写：先按项目分段，再列风险。`, note: "组里都这么写" });
    expect(ok.isError, ok.text).toBe(false);
    const p = (await one<{ id: string; kind: string; status: string; reason: string }>(app.db, "select id, kind, status, reason from profile_proposals"))!;
    expect(p).toMatchObject({ kind: "share", status: "pending", reason: "组里都这么写" });
    expect(await notices(app, OWNER)).toEqual(["小王 想把自己的技能「weekly」提给空间「项目 A」"]);
    // Still theirs until someone adopts it.
    expect(findPersonalSkill(app, "xiaowang", "weekly")).not.toBeNull();
    expect(findSkill(app, "weekly")).toBeNull();

    const entry = (await listEvolution(app)).entries.find((e) => e.id === `proposal:${p.id}`)!;
    expect(entry).toMatchObject({ state: "pending", revise: false, actions: ["adopt", "reject"], object: { type: "skill", label: "提给团队的技能", name: "weekly" } });
    expect(entry.effect).toContain("小王 自己的技能，提给空间「项目 A」");
    expect((await evolutionDetail(app, entry.id)).proposal).toMatchObject({ kind: "share", content: { from: "xiaowang", to: "proj" } });

    await applyProposal(app, p.id, "owner", { name: "team-weekly" });
    expect(findSkill(app, "team-weekly")?.body).toContain("先按项目分段");
    expect(spaceSkillNames((await getSpace(app, "proj")).settings)).toEqual(["team-weekly"]);
    expect(findPersonalSkill(app, "xiaowang", "weekly")).toBeNull();
    expect(await notices(app, "xiaowang")).toContain("你提给团队的技能「team-weekly」被采纳了");
    expect(fileHistory(app.libraryDir, "_skills/team-weekly/SKILL.md", 1)[0].message).toContain(`adopt proposal ${p.id}`);
  });

  it("tells the person when their offer is declined, and moves at once what someone who manages skills offers", async () => {
    const app = await team();
    const wang = await ctxFor(app, "xiaowang");
    await callTool(wang, "save_skill", weekly);
    await callTool(wang, "share_skill", { name: "weekly", to: "all", note: "大家都要写周报" });
    const p = (await one<{ id: string }>(app.db, "select id from profile_proposals where kind = 'share'"))!;
    await rejectProposal(app, p.id, "owner", "先在项目 A 里用一阵");
    expect(await notices(app, "xiaowang")).toContain("你提给团队的技能「weekly」没有被采纳");
    expect((await one<{ body: string }>(app.db, "select body from notifications where user_id = 'xiaowang' and title like '%没有被采纳'"))!.body).toContain("先在项目 A 里用一阵");
    expect(findPersonalSkill(app, "xiaowang", "weekly")).not.toBeNull();

    const owner = await ctxFor(app, OWNER);
    await callTool(owner, "save_skill", { name: "retro", description: "复盘怎么开", body: "先列事实。", scope: "personal" });
    expect(findSkill(app, "retro")).toBeNull();
    const moved = await callTool(owner, "share_skill", { name: "retro", to: "all", note: "给大家用" });
    expect(moved.text).toContain("已经是全库的团队技能");
    expect(findSkill(app, "retro")?.body).toBe("先列事实。");
    expect(findPersonalSkill(app, OWNER, "retro")).toBeNull();
  });

  it("keeps a member's change to a team skill as a proposal", async () => {
    const app = await team();
    await saveSkill(app, { name: "release", description: "发版步骤", body: "先打标签。" }, "user");
    const wang = await ctxFor(app, "xiaowang");
    const made = await callTool(wang, "save_skill", { name: "brand-new", description: "新做法", body: "一二三", scope: "team" });
    expect(made.isError).toBe(true);
    expect(made.text).toContain("scope=personal");
    const r = await callTool(wang, "save_skill", { name: "release", description: "发版步骤", body: "先打标签，再发公告。", scope: "team", change_effect: "发版后多一步发公告。" });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain("没有直接改");
    expect(findSkill(app, "release")?.body).toBe("先打标签。");
    const p = (await one<{ id: string; kind: string; target: string }>(app.db, "select id, kind, target from profile_proposals"))!;
    expect(p).toMatchObject({ kind: "skill", target: "assistant" });
    expect(await notices(app, OWNER)).toEqual(["小王 想改团队技能「release」"]);
    expect((await listEvolution(app)).entries.find((e) => e.id === `proposal:${p.id}`)!.effect).toContain("小王 提的改动");

    await applyProposal(app, p.id, "owner");
    expect(findSkill(app, "release")?.body).toBe("先打标签，再发公告。");
    expect(await notices(app, "xiaowang")).toContain("你对团队技能「release」提的改动被采纳了");
  });

  it("reads a skill mounted on a space only where that space is read", async () => {
    const app = await team();
    await saveSkill(app, { name: "a-way", description: "项目 A 的做法", body: "甲" }, "user");
    await saveSkill(app, { name: "b-way", description: "项目 B 的做法", body: "乙" }, "user");
    await updateSpace(app, "proj", { settings: { ...(await getSpace(app, "proj")).settings, skills: ["a-way"] } });
    await updateSpace(app, "other", { settings: { ...(await getSpace(app, "other")).settings, skills: ["b-way"] } });
    const wang = await ctxFor(app, "xiaowang");
    expect((await callTool(wang, "read_skill", { name: "a-way" })).text).toContain("甲");
    const hidden = await callTool(wang, "read_skill", { name: "b-way" });
    expect(hidden.isError).toBe(true);
    expect(hidden.text).toContain("没有名为 b-way 的技能");
    expect((await callTool(wang, "list_skills", {})).text).not.toContain("b-way");
    expect((await callTool(await ctxFor(app, OWNER), "read_skill", { name: "b-way" })).text).toContain("乙");
  });
});
