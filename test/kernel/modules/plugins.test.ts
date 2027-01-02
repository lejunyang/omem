import { seqEach } from "../../../src/core/seq.ts";
import { describe, expect, it, vi } from "vitest";
import { deleteAgentSpec, findAgentSpec, listAgentSpecs, listSkills, readRaw, saveAgentSpec } from "../../../src/kernel/agent/prompt/specs.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { contextToolNames } from "../../../src/kernel/tools/catalog.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { mergeLibrary } from "../../../src/kernel/peers/pull.ts";
import { prepareRun } from "../../../src/kernel/agent/run/runner.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { listRules } from "../../../src/loops/rules/store.ts";
import { savePluginSettings } from "../../../src/kernel/modules/plugins/settings.ts";
import { addMember, createApiToken, createUser } from "../../../src/core/users.ts";
import { createSpace, findSpace, relateSpaces, updateSpace } from "../../../src/core/spaces.ts";
import { createSession, pluginContext, sessionView, submitBlock } from "../../../src/kernel/modules/plugins/catalog/blocks.ts";
import { describePlugin, getPlugin, loadPlugins, setPluginEnabled, setPluginIcon } from "../../../src/kernel/modules/plugins/registry.ts";
import { pluginStore } from "../../../src/kernel/modules/plugins/store.ts";
import { webLink } from "../../../src/core/util.ts";
import { levelOf, nextRating, normalize, pickFromBank, practiceProfile, snapshot, wordAccuracy, type BankEntry } from "../../../plugins/english/learner.ts";
import { commitLibrary, ensureLibraryRepo } from "../../../src/core/git.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startServer } from "../../../src/app/http/server.ts";
import { sqliteOnly, testApp } from "../../helpers.ts";

async function englishApp() {
  const app = await testApp();
  await loadPlugins(app, undefined, manifest => manifest.id === "english");
  return app;
}

/** A plugin session with a turn of the tutor in it (no real agent: the run row is enough for tools). */
async function tutorTurn(app: Awaited<ReturnType<typeof englishApp>>) {
  const { id: conversationId } = await createSession(app, { plugin: "english", agent: "english-tutor", spaceId: "english", userId: "owner" });
  const runId = `r_${Math.random().toString(36).slice(2, 10)}`;
  await run(app.db, "insert into runs(id,kind,space_id,status,title,input,created_at,lane) values(?,?,?,?,?,?,?,?)", runId, "ask", "english", "running", "t", JSON.stringify({ conversationId }), new Date().toISOString(), conversationId);
  const spec = findAgentSpec(app, "english-tutor")!;
  const ctx = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId, spaceId: "english", spaces: ["english"], tools: new Set(spec.tools), actor: "agent", spec: spec.name, plugin: spec.plugin })))!;
  return { conversationId, runId, ctx };
}

const quiz = {
  title: "餐厅点餐 · 第 1 组",
  items: [
    { type: "choice", prompt: "想打包时说：", options: ["for here", "to go", "take over"], answer: 1, skill: "vocab", level: "A2", points: ["phrase:to-go"], explanation: "to go = 带走" },
    { type: "cloze", text: "Could I get the ___, please?", answer: ["check", "bill"], skill: "vocab", level: "A2", points: ["word:bill"] },
    { type: "dictation", audio: { text: "I'd like it medium rare." }, skill: "listening", level: "B1", points: ["phrase:medium-rare"] },
    { type: "translate", direction: "zh-en", prompt: "这道菜辣吗？", reference: "Is this dish spicy?", skill: "translation", level: "A2", points: ["word:spicy"] },
  ],
};

describe("plugins", () => {
  it("loads the English plugin: its space, skill and agent, which shows up like any profile", async () => {
    const app = await englishApp();
    expect(await findSpace(app, "english")).toMatchObject({ kind: "learning" });
    expect(listSkills(app).map((s) => s.name)).toContain("english-item-writing");
    const spec = findAgentSpec(app, "english-tutor")!;
    expect(spec).toMatchObject({ plugin: "english", space: "english", skills: ["english-item-writing", "english-speaking"] });
    expect(spec.tools).toEqual(expect.arrayContaining(["english_quiz", "english_grade", "english_snapshot", "plugin_query", "plugin_put", "recall", "remember"]));
    expect(listAgentSpecs(app).map((s) => s.name)).toContain("english-tutor");
    expect(getPlugin("english").tools.find((t) => t.name === "english_snapshot")?.page).toBe(true);
    // The owner's edit becomes a library copy that keeps the plugin scope; it cannot be deleted while it is the plugin's own.
    expect(() => deleteAgentSpec(app, "english-tutor")).toThrow(/插件自带/);
    expect(readRaw(app, "agent", "english-tutor")).toMatch(/plugin: english/);
    saveAgentSpec(app, { name: "english-tutor", description: "我的英语陪练" }, "user");
    expect(findAgentSpec(app, "english-tutor")).toMatchObject({ description: "我的英语陪练", plugin: "english" });
    deleteAgentSpec(app, "english-tutor");
    expect(findAgentSpec(app, "english-tutor")!.description).not.toBe("我的英语陪练");
  });

  it("refreshes seeded tutor skills on upgrade and preserves an edited copy", async () => {
    const app = await englishApp();
    ensureLibraryRepo(app.libraryDir);
    const skill = (name: string) => join(app.libraryDir, "_skills", name, "SKILL.md");
    writeFileSync(skill("english-item-writing"), "old writing guide\n");
    writeFileSync(skill("english-speaking"), "old speaking guide\n");
    commitLibrary(app.libraryDir, "omem: add skills of plugin english: english-item-writing, english-speaking");
    writeFileSync(skill("english-speaking"), "my speaking guide\n");
    await setPluginEnabled(app, "english", false);
    await setPluginEnabled(app, "english", true);
    expect(readFileSync(skill("english-item-writing"), "utf8")).toContain("材料题");
    expect(readFileSync(skill("english-speaking"), "utf8")).toBe("my speaking guide\n");
    // The edited copy is remembered by content, so the next reload does not ask git about it again…
    const kept = async () => JSON.parse((await one<{ value: string }>(app.db, "select value from kv where key = 'plugin_skills_kept:english'"))!.value);
    expect(Object.keys(await kept())).toContain("english-speaking");
    await setPluginEnabled(app, "english", false);
    await setPluginEnabled(app, "english", true);
    expect(readFileSync(skill("english-speaking"), "utf8")).toBe("my speaking guide\n");
    // …and a change to either copy asks again: put back as omem wrote it, the copy follows the plugin.
    writeFileSync(skill("english-speaking"), "old speaking guide\n");
    await setPluginEnabled(app, "english", false);
    await setPluginEnabled(app, "english", true);
    expect(readFileSync(skill("english-speaking"), "utf8")).not.toBe("old speaking guide\n");
    expect(Object.keys(await kept())).not.toContain("english-speaking");
  });

  it("a quiz goes to the page without its answers; a submission is graded, recorded and reaches the tutor", async () => {
    const app = await englishApp();
    const { conversationId, ctx } = await tutorTurn(app);
    const bad = await callTool(ctx, "english_quiz", { ...quiz, items: [{ ...quiz.items[0], answer: 5 }] });
    expect(bad).toMatchObject({ isError: true });
    expect(bad.text).toMatch(/超出了选项范围/);
    const shown = await callTool(ctx, "english_quiz", { ...quiz, items: [
      { ...quiz.items[0], points: ["phrase:to-go", " PHRASE:TO-GO "] }, ...quiz.items.slice(1),
    ] });
    expect(shown.isError).toBe(false);
    const env = getPlugin("english").env;
    const view = await sessionView(app, env, conversationId, "owner");
    expect(view.busy).toBe("running");
    const block = view.blocks[0];
    expect(block.status).toBe("open");
    expect(JSON.stringify(block.data)).not.toMatch(/"answer"|reference|带走/);
    expect(block.data.items.map((i: { id: string }) => i.id)).toEqual(["q1", "q2", "q3", "q4"]);

    const r = await submitBlock(app, env, { blockId: block.id, userId: "owner", answers: { q1: 1, q2: "Bill", q3: "I like it medium rare", q4: "Is the dish spicy?" } });
    const items = (r.result as { items: { id: string; correct: boolean | null; pending: boolean; score: number | null }[] }).items;
    expect(items.map((i) => [i.id, i.correct])).toEqual([["q1", true], ["q2", true], ["q3", false], ["q4", null]]);
    expect(items[2].score).toBe(0.8);
    await expect(submitBlock(app, env, { blockId: block.id, userId: "owner", answers: {} })).rejects.toThrow(/提交过/);
    const msg = (await one<{ text: string; meta: string }>(app.db, "select text, meta from messages where conversation_id = ? and role = 'user' order by created_at desc limit 1", conversationId))!;
    expect(JSON.parse(msg.meta)).toMatchObject({ submission: block.id });
    expect(msg.text).toMatch(/^【提交】餐厅点餐 · 第 1 组：判过分的 3 题对 2 题，1 题待你评分/);
    expect(msg.text).toContain(`english_grade(block_id="${block.id}")`);
    // The default way to get sets is the bank: the tutor comments and restocks instead of handing in the next one.
    expect(msg.text).toMatch(/不要用 english_quiz 出下一组。题库现在 0 题，用 english_bank_add 补到约 24 题/);
    expect(r.runId).toBeTruthy();
    // Submitted, the page may see the answers.
    expect((await sessionView(app, env, conversationId, "owner")).blocks[0].data.items[0].answer).toBe(1);

    const graded = await callTool(ctx, "english_grade", { block_id: block.id, grades: [{ item_id: "q4", score: 0.9, feedback: "很好，this dish 更贴切", error_tags: ["article"] }, { item_id: "q3", feedback: "I'd 的 'd 要听出来" }] });
    expect(graded.text).toMatch(/都评完了/);
    const store = pluginStore(app, "english", "owner", "english");
    expect(await store.get("attempts", `${block.id}:q4`)).toMatchObject({ score: 0.9, correct: true, errorTags: ["article"] });
    const s = await snapshot(store);
    expect(s.total).toBe(4);
    expect(await store.get("points", "phrase:to-go")).toMatchObject({ seen: 1, correct: 1, streak: 1 });
    expect(s.skills.find((k) => k.skill === "translation")!.attempts).toBe(1);
    expect(s.weak.map((w) => w.point)).toContain("phrase:medium-rare");
    expect(s.errors).toEqual([{ tag: "article", count: 1 }]);
    const reads = vi.spyOn(store, "list");
    const profile = await practiceProfile(store);
    expect(reads.mock.calls.map(([collection]) => collection)).toEqual(["points"]);
    reads.mockRestore();
    expect(profile.weak).toEqual(s.weak);
    expect(profile.due).toEqual(s.due);
    expect(profile.skills).toEqual(s.skills.map(({ last7, before, ...skill }) => skill));
    const snap = await callTool(ctx, "english_snapshot", {});
    expect(snap.text).toMatch(/作答 4 题/);
  });

  it("a block handed in outside the plugin's page (a Feishu chat) opens a session there and gives a link; plugin records only in a plugin's run", async () => {
    const app = await englishApp();
    await run(app.db, "insert into conversations(id,space_id,channel,title,created_at,updated_at) values('c_lark','personal','lark','',?,?)", new Date().toISOString(), new Date().toISOString());
    await run(app.db, "insert into runs(id,kind,space_id,status,title,input,created_at) values('r_web','ask','personal','running','t',?,?)", JSON.stringify({ conversationId: "c_lark" }), new Date().toISOString());
    const lark = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: "r_web", spaceId: "english", spaces: null, tools: null, actor: "agent", spec: "english-tutor", plugin: "english" })))!;
    app.config.webUrl = "http://192.0.2.10:4317/";
    const moved = await callTool(lark, "english_quiz", quiz);
    const session = (await one<{ id: string; title: string; settings: string }>(app.db, "select id, title, settings from conversations where channel = 'plugin:english'"))!;
    expect(moved.text).toContain(`http://192.0.2.10:4317/#/plugin/english?session=${session.id}`);
    expect(session).toMatchObject({ title: quiz.title });
    expect(JSON.parse(session.settings)).toEqual({ spec: "english-tutor" });
    expect((await sessionView(app, getPlugin("english").env, session.id, "owner")).blocks).toHaveLength(1);
    const assistant = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: "r_web", spaceId: "personal", spaces: null, tools: null, actor: "agent" })))!;
    expect((await callTool(assistant, "plugin_query", { collection: "attempts" })).text).toMatch(/只在插件的 Agent 运行里可用/);
    const { ctx } = await tutorTurn(app);
    expect((await callTool(ctx, "plugin_put", { collection: "notes", key: "goal", data: { text: "雅思 7" } })).text).toMatch(/已写入 notes\/goal/);
    expect((await callTool(ctx, "plugin_query", { collection: "notes", key: "goal" })).text).toContain("雅思 7");
    expect(await all(app.db, "select id from plugin_records where collection = 'notes'")).toEqual([{ id: "english:owner:notes:goal" }]);
  });

  it("插件成员在自己的插件任务里按空间读写，重名键不能跨空间覆盖", async () => {
    const app = await englishApp(), userId = "learner", spaceId = "english";
    await createUser(app, { id: userId, name: "小林" });
    await addMember(app, spaceId, userId, "editor");
    const spec = findAgentSpec(app, "english-tutor")!;
    const thread = await createSession(app, { plugin: "english", agent: spec.name, userId, spaceId });
    const job = await createRun(app, { kind: "ask", userId, spaceId, title: "学习记录", input: { conversationId: thread.id } });
    const ctx = { app, runId: job.id, userId, spaceId, spaces: [spaceId], actor: "agent" as const, tools: new Set(spec.tools),
      plugin: "english", spec: spec.name };
    const query = (key?: string) => callTool(ctx, "plugin_query", { collection: "notes", key });
    const put = (key: string) => callTool(ctx, "plugin_put", { collection: "notes", key, data: { text: "本人的进度" } });
    const foreign = pluginStore(app, "english", userId, "personal-learner");
    await foreign.put("notes", "other", { text: "其他空间" });
    await pluginStore(app, "english", "owner", spaceId).put("notes", "goal", { text: "其他人的进度" });
    expect((await contextToolNames(ctx)).has("plugin_query")).toBe(true);
    expect((await contextToolNames({ ...ctx, plugin: undefined })).has("plugin_query")).toBe(false);
    expect((await callTool({ ...ctx, spec: "assistant" }, "plugin_query", { collection: "notes" })).isError).toBe(true);
    const saved = await put("goal");
    expect(saved.isError, saved.text).toBe(false);
    expect((await query()).text).toContain("本人的进度");
    expect((await query()).text).not.toMatch(/其他空间|其他人的进度/);
    expect((await query("other")).text).not.toContain("其他空间");
    expect((await put("other")).isError).toBe(true);
    expect(await foreign.get("notes", "other")).toEqual({ text: "其他空间" });
    await addMember(app, spaceId, userId, "reader");
    expect((await put("goal")).isError).toBe(true);
    expect((await query("goal")).text).toContain("本人的进度");
    app.config.plugins.disabled.push("english");
    expect((await query()).isError).toBe(true);
  });

  it("the page API: sessions of this plugin only, page tools only, built pages served for a sandboxed frame", async () => {
    const app = await englishApp();
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      expect((await server.inject({ url: "/api/plugins" })).json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: "english", agents: [expect.objectContaining({ name: "english-tutor" })], page: expect.objectContaining({ title: "英语练习" }) })]));
      const s = (await server.inject({ method: "POST", url: "/api/plugins/english/sessions", payload: {} })).json() as { id: string };
      expect((await server.inject({ url: `/api/plugins/english/sessions/${s.id}` })).json()).toMatchObject({ agent: "english-tutor", spaceId: "english", blocks: [], busy: null });
      expect((await server.inject({ url: "/api/plugins/english/sessions/c_nope" })).statusCode).toBe(404);
      expect((await server.inject({ method: "POST", url: "/api/plugins/english/sessions", payload: { agent: "assistant" } })).statusCode).toBe(400);
      const snap = await server.inject({ method: "POST", url: "/api/plugins/english/call/english_snapshot", payload: { format: "json" } });
      expect(JSON.parse(snap.json().text)).toMatchObject({ total: 0, skills: expect.any(Array) });
      expect((await server.inject({ method: "POST", url: "/api/plugins/english/call/english_grade", payload: {} })).statusCode).toBe(403);
      expect((await server.inject({ method: "POST", url: "/api/plugins/english/call/remember", payload: {} })).statusCode).toBe(403);
      expect((await server.inject({ url: "/api/plugins/nope/sessions" })).statusCode).toBe(404);
      expect((await server.inject({ url: "/plugins/english/..%2F..%2Fpackage.json" })).statusCode).toBe(404);
      const page = await server.inject({ url: "/plugins/english/" });
      // A clean source checkout may not have built the page yet.
      if (page.statusCode === 200) expect(page.headers["access-control-allow-origin"]).toBe("*");
    } finally {
      await server.close();
    }
  });

  it("settings: declared in the manifest, defaults filled in, checked on save, read by the plugin", async () => {
    const app = await englishApp();
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const loans = "/api/plugins/english/loans";
      await createUser(app, { id: "borrower", name: "小林" });
      const headers = { authorization: "Bearer " + await createApiToken(app, "borrower", "test") };
      for (const method of ["GET", "PUT", "POST"] as const)
        expect((await server.inject({ method, url: method === "POST" ? loans + "/preview" : loans, headers })).statusCode).toBe(403);
      const policy = { fallback: "allow", groups: [{ name: "报表", values: ["sales.orders"] }],
        rules: [{ subject: "guests", target: "*", match: "keyword", group: "报表", action: "approve" }] };
      expect((await server.inject({ method: "PUT", url: loans, payload: { ...policy, groups: [] } })).statusCode).toBe(400);
      expect((await server.inject({ method: "PUT", url: loans, payload: policy })).statusCode).toBe(200);
      expect((await server.inject({ url: loans })).json().policy).toMatchObject(policy);
      const preview = await server.inject({ method: "POST", url: loans + "/preview", payload: {
        policy, guest: "*", target: "tool:english_snapshot", text: "select count(*) from sales.orders",
      } });
      expect(preview.json()).toMatchObject({ action: "approve", rules: [1] });
      const got = (await server.inject({ url: "/api/plugins/english/settings" })).json();
      expect(got.values).toEqual({ source: "bank", quizSize: "8", voice: "en-US", rate: "1", dailyGoal: 30, materialSpaces: [] });
      expect(got.fields.map((f: { key: string }) => f.key)).toEqual(["source", "quizSize", "voice", "rate", "dailyGoal", "materialSpaces"]);
      expect((await server.inject({ method: "PUT", url: "/api/plugins/english/settings", payload: { quizSize: "7" } })).statusCode).toBe(400);
      expect((await server.inject({ method: "PUT", url: "/api/plugins/english/settings", payload: { dailyGoal: 1 } })).statusCode).toBe(400);
      expect((await server.inject({ method: "PUT", url: "/api/plugins/english/settings", payload: { nope: 1 } })).statusCode).toBe(400);
      const saved = (await server.inject({ method: "PUT", url: "/api/plugins/english/settings", payload: { source: "tutor", dailyGoal: "40" } })).json();
      expect(saved.values).toMatchObject({ source: "tutor", dailyGoal: 40, quizSize: "8" });
      // Agents cannot reach the settings through plugin records.
      const { ctx } = await tutorTurn(app);
      expect((await callTool(ctx, "plugin_query", { collection: "_settings" })).isError).toBe(true);
      expect((await callTool(ctx, "english_snapshot", {})).text).toMatch(/出题方式 陪练现出.*每天目标 40 题/);
    } finally {
      await server.close();
    }
  });

  it("a plugin tool saves its own settings through ctx.saveSettings, checked like the settings page", async () => {
    const app = await englishApp();
    const ctx = await pluginContext(app, getPlugin("english").env, { userId: "owner", spaceId: "english", runId: null, actor: "agent" });
    await expect(ctx.saveSettings({ quizSize: "7" })).rejects.toThrow(/不合适/);
    await expect(ctx.saveSettings({ nope: 1 })).rejects.toThrow(/没有设置项/);
    expect(await ctx.saveSettings({ dailyGoal: 40 })).toMatchObject({ dailyGoal: 40, source: "bank" });
    expect(ctx.settings()).toMatchObject({ dailyGoal: 40 });
    expect(await ctx.saveSettings({ dailyGoal: null })).toMatchObject({ dailyGoal: 30 });
    // Kept per person: a member's change does not touch the owner's values.
    await createUser(app, { id: "bob", name: "Bob" });
    await (await pluginContext(app, getPlugin("english").env, { userId: "bob", spaceId: "english", runId: null, actor: "agent" })).saveSettings({ dailyGoal: 50 });
    expect(ctx.settings()).toMatchObject({ dailyGoal: 30 });
  });

  it("limits tutor material tools to the selected readable spaces and keeps their writes in English", async () => {
    const app = await englishApp();
    app.baseUrl = "http://127.0.0.1:1";
    const spec = findAgentSpec(app, "english-tutor")!;
    const fields = getPlugin("english").manifest.settings;
    const save = (ids: string[]) => savePluginSettings(app, "english", fields, "owner", "english", { materialSpaces: ids });
    const turn = async () => (await toolContextForToken(app, (await prepareRun(app, { actor: { spec }, runId: null, spaceId: "english" })).token))!;
    const source = async (spaceId: string) => (await upsertSource(app, { spaceId, kind: "note", title: "行程", uri: "note:itinerary", text: "Choose a return date." })).id;
    await createSpace(app, { id: "notes", name: "关联笔记", kind: "project" });
    await relateSpaces(app, "english", "notes", { origin: "owner" });
    const selected = await source("personal"), own = await source("english"), related = await source("notes");
    const initial = await turn();
    expect((await callTool(initial, "list_sources", {})).isError).toBe(false);
    expect((await callTool(initial, "read_source", { source: own })).text).toContain("Choose a return date.");
    expect((await callTool(initial, "search", { query: "return", kinds: ["sources"] })).text).toContain(related);
    await expect(() => save(["missing"])).rejects.toThrow("不可选");
    const member = await createUser(app, { name: "学习者" });
    await expect(() => savePluginSettings(app, "english", fields, member.id, "english", { materialSpaces: ["personal"] })).rejects.toThrow("不可选");
    await save(["personal"]);
    const ctx = await turn();
    expect(ctx.writable).toEqual(["english"]);
    await createSpace(app, { id: "overlay", name: "分支索引", kind: "worktree" });
    await updateSpace(app, "overlay", { settings: { repo: "personal" } });
    expect((await callTool(ctx, "read_source", { source: await source("overlay") })).isError).toBe(true);
    expect((await callTool(ctx, "search", { space: "personal", query: "return", branch: "sample" })).isError).toBe(true);
    expect((await callTool(ctx, "read_source", { source: selected })).text).toContain("Choose a return date.");
    expect((await callTool(ctx, "read_source", { source: own })).text).toContain("Choose a return date.");
    expect((await callTool(ctx, "list_sources", { space: "english", recent_days: 1 })).text).toContain(own);
    expect((await callTool(ctx, "search", { query: "return", space: "english" })).text).toContain(own);
    expect((await callTool(ctx, "read_source", { source: related })).isError).toBe(true);
    expect((await callTool(ctx, "search", { query: "return", kinds: ["sources"] })).text).toContain(selected);
    expect((await callTool(ctx, "remember", { space: "personal", kind: "preference", content: "学习者更喜欢用英文安排短途旅行。" })).isError).toBe(true);
    await save([]);
    expect((await callTool(ctx, "list_sources", { recent_days: 1 })).text).toContain(own);
    expect((await callTool(ctx, "read_source", { source: related })).isError).toBe(false);
    expect((await callTool(ctx, "read_source", { source: selected })).isError).toBe(true);
  });

  it("keeps verified citations and bilingual points, and drops invalid quiz and bank citations with a reason", async () => {
    const app = await englishApp();
    const { ctx, conversationId } = await tutorTurn(app);
    const { env, manifest } = getPlugin("english");
    await createSpace(app, { id: "notes", name: "笔记", kind: "project" });
    await savePluginSettings(app, "english", manifest.settings, "owner", "english", { materialSpaces: ["notes"] });
    const source = async (spaceId: string) => (await upsertSource(app, { spaceId, uri: "packing", title: "打包笔记", kind: "note", text: "收拾剩下的饭菜。\n想请店员打包。" })).id;
    const id = await source("english"), other = await source("personal");
    const material = { ref: `src:${id}#L2-L2`, title: "打包笔记", summary: "请店员打包。" };
    const expression = { zh: "打包", en: "to go" };
    const items = [
      { ...quiz.items[0], material: { ...material, title: "标题以材料为准" }, expression },
      ...["bad", "src:missing#L1-L1", `src:${id}#L2-L1`, `src:${id}#L1-L3`, `src:${other}#L1-L1`].map(ref => ({ ...quiz.items[1], material: { ...material, ref } })),
      { ...quiz.items[2], material: { title: "缺少引用" } },
    ];
    for (const tool of ["english_bank_add", "english_quiz"]) {
      const out = await callTool(ctx, tool, { title: "打包", items });
      expect(out.isError, out.text).toBe(false);
      expect(out.text).toContain("去掉 6 处");
    }
    const store = pluginStore(app, "english", "owner", "english");
    expect((await store.list<BankEntry>("bank")).filter(r => r.data.item.material)).toHaveLength(1);
    const block = (await sessionView(app, env, conversationId, "owner")).blocks[0];
    expect(block.data.items[0].material).toEqual(material);
    expect(block.data.items[0]).not.toHaveProperty("expression");
    expect(block.data.items.slice(1).every((it: { material?: unknown }) => !it.material)).toBe(true);
    await submitBlock(app, env, { userId: "owner", blockId: block.id, answers: { q1: 0 } });
    expect(await store.get("points", "phrase:to-go")).toMatchObject({ lastCorrect: false, expression: { ...expression, material } });
    expect((await snapshot(store)).recentMaterials).toMatchObject([{ sourceId: id, ...material }]);
  });

  // What is tested is how a pull rewrites the citation; the local-citation path is the test above.
  it.skipIf(sqliteOnly("设备间拉取按 SQLite 文件打包、合并"))("keeps a pulled single-line chat citation when opening and answering a bank quiz", async () => {
    const app = await englishApp();
    const peer = await testApp();
    await createSpace(peer, { id: "english", name: "英语", kind: "learning" });
    const chat = { spaceId: "english", kind: "chat" as const, uri: "chat:packing", title: "点餐讨论" };
    const line = "请帮我把剩下的饭菜打包。";
    const remote = (await upsertSource(peer, { ...chat, text: line })).id;
    const local = (await upsertSource(app, { ...chat, text: [...Array.from({ length: 7 }, (_, i) => `讨论 ${i + 1}`), line].join("\n") })).id;
    const material = { ref: `src:${remote}#L1-L1`, title: chat.title, summary: "请店员打包。" };
    const expression = { zh: "打包", en: "to go" };
    const remoteBank = pluginStore(peer, "english", "owner", "english");
    const items = [{ ...quiz.items[0], material, expression }, ...quiz.items.slice(1), ...quiz.items.slice(1, 3)];
    await seqEach(items, (item, i) => remoteBank.put("bank", `q${i}`, { item, scene: "点餐", addedAt: new Date().toISOString() }));
    peer.db.close();
    await mergeLibrary(app, peer.home);
    const store = pluginStore(app, "english", "owner", "english");
    expect(await store.get("bank", "q0")).toMatchObject({ item: { material: { ref: `src:${local}#L8` } } });

    const { manifest, env } = getPlugin("english");
    await savePluginSettings(app, "english", manifest.settings, "owner", "english", { materialSpaces: ["english"], quizSize: "6" });
    const { conversationId, ctx } = await tutorTurn(app);
    const opened = await callTool(ctx, "english_next", { session_id: conversationId, scene: "点餐" });
    expect(opened.isError, opened.text).toBe(false);
    const block = (await sessionView(app, env, conversationId, "owner")).blocks[0];
    const question = block.data.items.find((it: { type: string }) => it.type === "choice");
    const canonical = { ...material, ref: `src:${local}#L8-L8` };
    expect(question.material).toEqual(canonical);
    await submitBlock(app, env, { userId: "owner", blockId: block.id, answers: { [question.id]: 1 } });
    expect(await store.get("points", "phrase:to-go")).toMatchObject({ expression: { ...expression, material: canonical } });
  });

  it("imports a disabled morning lesson rule, updates the same day's bank and opens the notified lesson", async () => {
    const app = await englishApp();
    const { ctx, conversationId } = await tutorTurn(app);
    const { env, manifest } = getPlugin("english");
    expect((await listRules(app)).find(rule => rule.origin?.plugin === "english")).toMatchObject({
      enabled: false, trigger: { event: "schedule", cron: "0 8 * * *" }, actions: [{ type: "agent", spec: "english-tutor", task: expect.stringContaining("notify") }],
    });
    const expr = { zh: "留出时间", en: "leave time for" };
    // Fall-back makes 1 November 25 hours long. There should still be 14 distinct local dates.
    const trend = await snapshot(pluginStore(app, "english", "owner", "english"), Date.parse("2026-11-02T04:30:00Z"), "America/New_York");
    expect(trend.daily.slice(-2).map(d => d.date)).toEqual(["2026-10-31", "2026-11-01"]);
    expect(new Set(trend.daily.map(d => d.date)).size).toBe(14);
    const lesson = { theme: "留出时间", expressions: [expr], quiz, speaking: { scene: "和同事安排一次试用" } };
    const first = await callTool(ctx, "english_lesson", lesson);
    expect(first.isError, first.text).toBe(false);
    const store = pluginStore(app, "english", "owner", "english");
    expect(await store.count("bank")).toBe(4);
    const date = (await store.list("lessons"))[0].key;
    const link = `#/plugin/english?lesson=${date}`;
    expect(first.text).toContain(link);
    expect((await callTool(ctx, "notify", { title: lesson.theme, body: "今天练习安排时间。", link })).isError).toBe(false);
    expect(await all(app.db, "select link from notifications where link=?", link)).toEqual([{ link }]);
    const id = (await upsertSource(app, { spaceId: "english", kind: "doc", uri: "schedule", title: "安排", text: "预留答疑时间。" })).id;
    await savePluginSettings(app, "english", manifest.settings, "owner", "english", { materialSpaces: ["english"] });
    expect((await callTool(ctx, "list_sources", { recent_days: 2 })).text).toContain(id);
    const material = { ref: `src:${id}#L1-L1`, title: "安排", summary: "要留出答疑时间。" };
    const update = await callTool(ctx, "english_lesson", { ...lesson, expressions: [{ ...expr, material }], speaking: { ...lesson.speaking, material }, quiz: { ...quiz, items: [{ ...quiz.items[0], material }] } });
    expect(update.isError, update.text).toBe(false);
    expect(await store.count("lessons")).toBe(1);
    expect(await store.list("bank")).toMatchObject([{ key: `${date}:1`, data: { lessonDate: date, item: { material } } }]);
    expect(await store.get("lessons", date)).toMatchObject({ expressions: [{ ...expr, material }], speaking: { material } });
    const bad = await callTool(ctx, "english_lesson", { ...lesson, quiz: { ...quiz, items: [{ ...quiz.items[0], answer: 99 }] } });
    expect(bad.isError).toBe(true);
    expect(await store.count("bank")).toBe(1);
    const snap = JSON.parse((await callTool(ctx, "english_snapshot", { format: "json" })).text);
    expect(snap.todayLesson).toEqual({ date, ready: true, theme: lesson.theme, link });
    // The page's lesson card: the lesson without its questions or answers.
    const page = { app, runId: null, spaceId: "english", spaces: null, tools: new Set(["english_lesson_get"]), actor: "user" as const, userId: "owner", plugin: "english" };
    const card = JSON.parse((await callTool(page, "english_lesson_get", {})).text);
    expect(card).toMatchObject({ today: date, lesson: { date, theme: lesson.theme, expressions: [{ ...expr, material }], speaking: { material }, items: 1 } });
    expect(JSON.stringify(card)).not.toContain("answer");
    expect(JSON.parse((await callTool(page, "english_lesson_get", { date: "2000-01-02" })).text).lesson).toBeNull();
    const drawn = JSON.parse((await callTool(ctx, "english_next", { session_id: conversationId, lessonDate: date })).text);
    expect(drawn).toMatchObject({ drawn: true, bank: 0 });
    expect((await sessionView(app, env, conversationId, "owner")).blocks[0].data.items[0].material).toEqual(material);
    for (let i = 0; i < 300; i++) await store.put("bank", `ordinary-${i}`, { item: quiz.items[0], scene: "点餐" });
    await store.put("bank", "2000-01-01:1", { item: quiz.items[0], lessonDate: "2000-01-01", scene: "点餐" });
    expect((await callTool(ctx, "english_lesson", lesson)).isError).toBe(false);
    expect(await store.get("bank", "2000-01-01:1")).toBeNull();
    expect(await store.count("bank")).toBe(304);
    expect((await callTool(ctx, "english_lesson", lesson)).isError).toBe(false);
    expect(await store.count("bank")).toBe(304);
  });

  it("questions and views in a plugin session are its page's blocks: a form is checked and answered, a view is only shown", async () => {
    const app = await englishApp();
    const { conversationId, ctx, runId } = await tutorTurn(app);
    const env = getPlugin("english").env;
    expect((await callTool(ctx, "ask_user", { question: "目标", fields: [{ id: "a", label: "A", type: "choice", options: ["x"] }], wait_seconds: 0 })).isError).toBe(true);
    await callTool(ctx, "ask_user", { question: "这周的目标", fields: [{ id: "scene", label: "想练的场景", type: "multi", options: ["点餐", "面试", "邮件"], required: true }, { id: "minutes", label: "每天几分钟", type: "number", min: 5 }, { id: "mood", label: "信心", type: "scale" }], wait_seconds: 0 });
    expect((await callTool(ctx, "show", { components: [{ type: "chart", title: "近 3 天", labels: ["一", "二"], series: [{ name: "题数", values: [1, 2, 3] }] }] })).text).toMatch(/要一样多/);
    await callTool(ctx, "show", { title: "进展", components: [{ type: "chart", title: "近 3 天", labels: ["一", "二", "三"], series: [{ name: "题数", values: [4, 0, 8] }] }] });
    const [form, chart] = (await sessionView(app, env, conversationId, "owner")).blocks;
    expect([form.kind, form.status, chart.kind, chart.status]).toEqual(["ask", "open", "view", "shown"]);
    expect(chart).toMatchObject({ runId, data: { title: "进展" } });
    await expect(submitBlock(app, env, { blockId: form.id, userId: "owner", answers: { value: { minutes: "20" } } })).rejects.toThrow(/还没填：想练的场景/);
    await expect(submitBlock(app, env, { blockId: form.id, userId: "owner", answers: { value: { scene: ["面试", "不存在"] } } })).rejects.toThrow(/不在选项里：不存在/);
    await expect(submitBlock(app, env, { blockId: form.id, userId: "owner", answers: { value: { scene: ["面试"], minutes: 3 } } })).rejects.toThrow(/不能小于 5/);
    expect((await sessionView(app, env, conversationId, "owner")).blocks[0].status).toBe("open");
    const r = await submitBlock(app, env, { blockId: form.id, userId: "owner", answers: { value: { scene: ["邮件", "面试"], minutes: "20", mood: 4 } } });
    expect((r.result as { answer: string }).answer).toBe("- 想练的场景：面试、邮件\n- 每天几分钟：20\n- 信心：4 / 5");
    const done = (await sessionView(app, env, conversationId, "owner")).blocks[0];
    expect([done.status, done.answers]).toEqual(["submitted", { scene: ["面试", "邮件"], minutes: 20, mood: 4 }]);
    await expect(submitBlock(app, env, { blockId: chart.id, userId: "owner", answers: {} })).rejects.toThrow(/没有内容块/);
  });

  it("nav icons: the manifest's name or .svg, and the owner's choice over it", async () => {
    const app = await testApp();
    const dir = join(app.home, "plugins", "drawn");
    mkdirSync(join(dir, "web"), { recursive: true });
    writeFileSync(join(dir, "plugin.yaml"), ["id: drawn", "name: 画", "icon: web-icon.svg", "page: { title: 画 }"].join("\n"));
    await loadPlugins(app);
    expect((await describePlugin(getPlugin("english"))).icon).toBe("languages");
    expect((await describePlugin(getPlugin("drawn"))).icon).toBe("/plugins/drawn/web-icon.svg");
    expect(await setPluginIcon(app, "drawn", "notebook")).toMatchObject({ icon: "notebook", iconChosen: true });
    expect(app.config.plugins.icons).toEqual({ drawn: "notebook" });
    await expect(() => setPluginIcon(app, "drawn", "../x.svg")).rejects.toThrow();
    expect(await setPluginIcon(app, "drawn", "")).toMatchObject({ icon: "/plugins/drawn/web-icon.svg", iconChosen: false });
  });

  it("a plugin in the data directory: declarations and skills, the default page; its code waits for trust", async () => {
    const app = await testApp();
    const dir = join(app.home, "plugins", "journal");
    mkdirSync(join(dir, "agents"), { recursive: true });
    mkdirSync(join(dir, "skills", "journal-style"), { recursive: true });
    writeFileSync(join(dir, "plugin.yaml"), "id: journal\nname: 日记\nagents: [coach]\nskills: [journal-style]\ntools: [recall]\npage: { title: 日记 }\n");
    writeFileSync(join(dir, "agents", "coach.md"), "---\ndescription: 陪本人写日记\n---\n\n每天问本人三个问题。\n");
    writeFileSync(join(dir, "skills", "journal-style", "SKILL.md"), "---\nname: journal-style\ndescription: 日记的问法\n---\n\n先问今天最好的事。\n");
    writeFileSync(join(dir, "server.ts"), "throw new Error('must not run')\n");
    await loadPlugins(app);
    const p = getPlugin("journal");
    expect(p.source).toBe("data");
    expect(p.trust).toBe("required");
    expect(findAgentSpec(app, "journal-coach")!.tools.sort()).toEqual(["ask_user", "plugin_put", "plugin_query", "recall", "show", "wait_answer"]);
    expect(listSkills(app).map((s) => s.name)).toContain("journal-style");
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const listed = (await server.inject({ url: "/api/plugins" })).json() as { id: string; source: string; page: unknown }[];
      expect(listed.find((x) => x.id === "journal")).toMatchObject({ source: "data", trust: "required", page: { title: "日记", own: false, built: false } });
    } finally {
      await server.close();
    }
  });

  it("the question bank: the tutor stocks it, the next set is drawn at once and weak points come first", async () => {
    const app = await englishApp();
    const { conversationId, ctx } = await tutorTurn(app);
    const one_ = (n: number, point: string, scene = "餐厅点餐") => ({ type: "cloze", text: `Item ${n} ___.`, answer: ["x"], skill: "vocab", level: "A2", points: [point] });
    const added = await callTool(ctx, "english_bank_add", { scene: "餐厅点餐", items: Array.from({ length: 10 }, (_, i) => one_(i, `word:w${i}`)) });
    expect(added.text).toMatch(/题库现在 10 题/);
    const page = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: null, spaceId: "english", spaces: null, tools: new Set(["english_next"]), actor: "user", plugin: "english" })))!;
    expect(JSON.parse((await callTool(page, "english_next", { session_id: conversationId, scene: "面试" })).text)).toEqual({ drawn: false, bank: 10 });
    const drawn = JSON.parse((await callTool(page, "english_next", { session_id: conversationId, scene: "餐厅点餐" })).text);
    expect(drawn).toMatchObject({ drawn: true, bank: 2 });
    const block = (await sessionView(app, getPlugin("english").env, conversationId, "owner")).blocks.find((b) => b.id === drawn.blockId)!;
    expect(block.data.title).toBe("餐厅点餐（题库）");
    expect(block.data.items).toHaveLength(8);
    expect(JSON.stringify(block.data)).not.toContain('"answer"');
    // Someone else's session is not a place to draw into, and the bank keeps its questions.
    await callTool(ctx, "english_bank_add", { scene: "", items: Array.from({ length: 8 }, (_, i) => one_(i, `word:v${i}`)) });
    expect((await callTool(page, "english_next", { session_id: "c_nope" })).text).toMatch(/没有这个会话/);
    expect(await pluginStore(app, "english", "owner", "english").count("bank")).toBe(10);

    const bank = (pts: string[]) => pts.map((p, i) => ({ key: `k${i}`, data: { item: { type: "cloze", skill: "vocab", level: "B1", points: [p] }, scene: "", addedAt: `2026-10-0${i + 1}` } as BankEntry }));
    const snap = { ...await snapshot(pluginStore(app, "english", "owner", "x")), weak: [{ point: "word:late", seen: 3, accuracy: 0.3, lastScore: 0, lastAt: "", errors: {} }] };
    expect(pickFromBank(bank(["word:a", "word:b", "word:late"]), snap, { size: 1 })!.map((e) => e.data.item.points[0])).toEqual(["word:late"]);
    expect(pickFromBank(bank(["word:a"]), snap, { size: 2 })).toBeNull();
    // Translations wait for the tutor's grading: at most a quarter of a set while other questions are left.
    const typed = (type: string, p: string) => bank([1, 2, 3, 4].map((i) => `word:${p}${i}`)).map((e) => ({ key: `${p}${e.key}`, data: { ...e.data, item: { ...e.data.item, type } } }));
    const drawnTypes = pickFromBank([...typed("translate", "t"), ...typed("cloze", "c"), ...typed("choice", "h")], snap, { size: 8 })!.map((e) => e.data.item.type);
    expect(drawnTypes).toHaveLength(8);
    expect(drawnTypes.filter((t) => t === "translate")).toHaveLength(2);
    expect(drawnTypes).toEqual([...drawnTypes].sort((a, b) => ["choice", "cloze", "dictation", "translate"].indexOf(a) - ["choice", "cloze", "dictation", "translate"].indexOf(b)));
  });

  it("page links become absolute with the web address, so they open from Feishu", () => {
    expect(webLink({ config: {} }, "#/plugin/english")).toBe("#/plugin/english");
    expect(webLink({ config: { webUrl: "https://omem.example.com//" } }, "#/runs/r1")).toBe("https://omem.example.com/#/runs/r1");
    expect(webLink({ config: { webUrl: "https://omem.example.com" } }, "https://other.example.com/x")).toBe("https://other.example.com/x");
  });

  it("learner arithmetic: answers compared loosely, dictation by words, ratings move with difficulty", () => {
    expect(normalize("  I’d like THE bill. ")).toBe("i'd like the bill");
    expect(wordAccuracy("I'd like it medium rare.", "i'd like it medium rare")).toBe(1);
    expect(wordAccuracy("I'd like it medium rare.", "I like it medium rare")).toBe(0.8);
    expect(wordAccuracy("one two", "")).toBe(0);
    expect(levelOf(1000)).toBe("B1");
    expect(levelOf(600)).toBe("A1");
    expect(levelOf(2000)).toBe("C2");
    expect(nextRating(1000, "B1", 1)).toBe(1016);
    expect(nextRating(1000, "C2", 1)).toBeGreaterThan(nextRating(1000, "A1", 1));
    expect(nextRating(1000, "A1", 0)).toBeLessThan(nextRating(1000, "C2", 0));
  });
});
