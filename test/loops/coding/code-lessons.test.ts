import { seqMap } from "../../../src/core/seq.ts";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import "../../../src/kernel/agent/jobs.ts";
import { checkLessons, lessonHits, lessonsText, listLessons, previousLessonMaterial, proposeLesson, removeLesson, saveLesson, titleCloseness } from "../../../src/loops/coding/code-lessons.ts";
import { repoLessonsForTask } from "../../../src/loops/coding/injection.ts";
import { settleContextState } from "../../../src/kernel/modules/context-state.ts";
import { reviewContext, leadTask } from "../../../src/loops/coding/review/review-chain.ts";
import { recordReview, roundFindings } from "../../../src/loops/coding/review/review.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { __testHandlers, addRunEvent, createRun, runUser, getRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { releaseBackgroundSessions } from "../../../src/kernel/agent/session/background-sessions.ts";
import { peerWorkspace } from "../../../src/loops/coding/peer-code.ts";
import { peerReviewTask } from "../../../src/loops/coding/review/review-chain.ts";
import { ruleDispute, settleTask, taskReview } from "../../../src/loops/coding/code-loop.ts";
import { listTasks, taskForFinding, taskText, updateTask } from "../../../src/loops/coding/tasks/code-tasks.ts";
import { codeChainFor } from "../../../src/loops/coding/tasks/code-chain.ts";
import { addMessage, createThread } from "../../../src/kernel/agent/session/threads.ts";
import { all, one, run, dbLater } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId } from "../../../src/core/users.ts";
import { setSandboxSupportForTests } from "../../../src/kernel/agent/sandbox/sandbox.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp } from "../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
const appFor = async () => { const app = await testApp(); apps.push(app); await createSpace(app, { id: "demo", name: "示例商城", kind: "repo" }); await createSpace(app, { id: "other", name: "示例仓库乙", kind: "repo" }); return app; };
afterEach(async () => {
  setSandboxSupportForTests(undefined);
  await releaseBackgroundSessions();
  for (const app of apps.splice(0)) {
    const home = resolve(app.home);
    if (!home.startsWith(resolve(tmpdir()) + sep) || !home.split(sep).at(-1)?.startsWith("omem-test-")) throw new Error("unexpected test home");
    const slot = join(home, "workspaces", "demo", "1");
    if (existsSync(slot)) execFileSync("git", ["-C", join(home, "repo"), "worktree", "remove", "--force", slot], { windowsHide: true });
    app.db.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
const convention = "查询材料时必须同时限定仓库空间";
const code = (app: Awaited<ReturnType<typeof testApp>>, space = "demo", extra = {}) => createRun(app, { userId: "owner", kind: "code", spaceId: space, title: "示例退款改造", input: { task: "修复退款", repos: [space], ...extra } });
async function finding(app: Awaited<ReturnType<typeof testApp>>, id: string, title = "查询材料时没有限定空间", state = "accepted", file = "src/store.ts") {
  await recordReview(app, { codeRunId: id, round: 1, check: "reviewer", verdict: "changes_requested", summary: "发现问题", findings: [{ severity: "major", title, file, detail: "需要限定空间", suggestion: "加空间条件", evidence: [], confidence: "high" }] });
  const f = (await roundFindings(app, id, 1))[0];
  await run(app.db, "update review_findings set state=? where id=?", state, f.id);
  return f.id;
}
function repo(app: Awaited<ReturnType<typeof testApp>>) {
  const dir = join(app.home, "repo"); mkdirSync(dir);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { cwd: dir, encoding: "utf8", windowsHide: true }).trim();
  git("init", "-q", "-b", "main");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "refund.ts"), "const unsafe = 0;\n");
  git("add", "."); git("commit", "-qm", "initial");
  return { dir, git, base: git("rev-parse", "HEAD") };
}

describe("repository lessons", () => {
  it("validates text, Unicode regexp source, plain relative globs and repository spaces", async () => {
    const app = await appFor();
    for (const text of ["太短", "字".repeat(201)]) await expect(() => saveLesson(app, "demo", { text })).rejects.toThrow();
    for (const pattern of ["[", "a".repeat(201), "(?i)query", "\\u{110000}"]) await expect(() => saveLesson(app, "demo", { text: convention, pattern })).rejects.toThrow();
    for (const paths of ["../secret", "/root/*", "src/**,{x,y}", "src/**;exit", "src/**,,test/**"]) await expect(() => saveLesson(app, "demo", { text: convention, paths })).rejects.toThrow();
    await expect(() => saveLesson(app, "personal", { text: convention })).rejects.toThrow("仓库空间");
    const l = await saveLesson(app, "demo", { text: convention, pattern: "unsafe", paths: "src/**/*.ts, test/?.ts" });
    expect(l.state).toBe("on");
    await removeLesson(app, "demo", l.id); expect(await listLessons(app, "demo")).toEqual([]);
  });
  it("merges normalized text and pattern, deduplicates by delegation, and announces only once", async () => {
    const app = await appFor(), first = await code(app), second = await code(app);
    const a = await proposeLesson(app, "review-lead", { space: "demo", text: convention, pattern: "unsafe", runId: first.id });
    expect(a).toMatchObject({ state: "proposed", reason: expect.stringContaining("只有一次交办") });
    const round2 = await code(app, "demo", { continueFrom: first.id });
    expect((await proposeLesson(app, "review-lead", { space: "demo", text: convention + "。", runId: round2.id })).evidence).toHaveLength(1);
    const b = await proposeLesson(app, "coach", { space: "demo", text: "所有查询都需要在材料上限定空间", pattern: "unsafe", runId: second.id });
    expect(b).toMatchObject({ id: a.id, state: "on", announced: 1 });
    expect(b.evidence).toHaveLength(2);
    await proposeLesson(app, "coach", { space: "demo", text: convention, runId: second.id });
    const notes = await all<{ urgency: string; body: string }>(app.db, "select json_extract(context, '$.urgency') as urgency,body from notifications where title='仓库学到一条约定'");
    expect(notes).toHaveLength(1); expect(notes[0]).toMatchObject({ urgency: "later", body: expect.stringContaining("两次交办") });
  });
  it("respects auto:false, owner-off, and manual owner-on", async () => {
    const app = await appFor(), a = await code(app), b = await code(app);
    app.config.review.lessons = { auto: false, max: 30 };
    const l = await proposeLesson(app, "coach", { space: "demo", text: convention, runId: a.id });
    expect((await proposeLesson(app, "coach", { space: "demo", text: convention, runId: b.id })).state).toBe("proposed");
    expect(await all(app.db, "select id from notifications")).toHaveLength(0);
    await saveLesson(app, "demo", { ...l, state: "off" }); app.config.review.lessons.auto = true;
    expect((await proposeLesson(app, "coach", { space: "demo", text: convention, runId: b.id })).state).toBe("off");
    await saveLesson(app, "demo", { ...l, state: "on" });
    app.config.review.lessons.auto = false;
    expect((await proposeLesson(app, "coach", { space: "demo", text: convention, runId: a.id })).state).toBe("on");
  });
  it("resolves finding evidence to roots and refuses foreign-space findings and write scopes", async () => {
    const app = await appFor(), a = await code(app), b = await code(app, "other"), f = await finding(app, a.id), foreign = await finding(app, b.id);
    const review = await createRun(app, { userId: await runUser(app, a.id), kind: "review", spaceId: "demo", title: "评审", input: { codeRunId: a.id }, parentId: a.id });
    expect((await proposeLesson(app, "review-lead", { space: "demo", text: convention, findings: [f], runId: review.id })).evidence).toEqual([{ run: a.id, finding: f }]);
    await expect(() => proposeLesson(app, "coach", { space: "demo", text: convention, findings: [foreign] })).rejects.toThrow("不属于");
    const multi = await code(app, "demo", { repos: ["demo", "other"] });
    const qualified = await finding(app, multi.id, "查询没有空间", "accepted", "other/src/store.ts");
    await expect(() => proposeLesson(app, "coach", { space: "demo", text: convention, findings: [qualified] })).rejects.toThrow("不属于");

    const ctx: ToolContext = { userId: "owner", app, runId: review.id, spaceId: "demo", spaces: ["demo", "other"], writable: ["other"], tools: new Set(["propose_repo_lesson"]), actor: "agent", role: "review-lead" };
    expect((await callTool(ctx, "propose_repo_lesson", { space: "demo", text: convention })).isError).toBe(true);
    ctx.writable = ["demo"];
    expect((await callTool(ctx, "propose_repo_lesson", { space: "demo", text: convention, findings: [f] })).isError).toBe(false);
    expect((await callTool(ctx, "propose_repo_lesson", { space: "other", text: convention })).isError).toBe(true);
  });
  it("puts what the owner asks for in conversation in force at once, in their words, and nobody else's", async () => {
    const app = await appFor();
    await createUser(app, { id: "member", name: "小林" });
    const turn = async (text: string, userId = "owner", meta: Record<string, unknown> = {}): Promise<ToolContext> => {
      const chat = await createThread(app, { userId, channel: "web", spaceId: personalSpaceId(userId) });
      const ask = await createRun(app, { userId, kind: "ask", title: "对话", spaceId: personalSpaceId(userId), input: { conversationId: chat.id, messageIds: [await addMessage(app, chat.id, "user", text, null, { userId, ...meta })] } });
      return { userId, app, runId: ask.id, spaceId: "demo", spaces: null, tools: new Set(["propose_repo_lesson"]), actor: "agent", role: "assistant" };
    };
    const propose = async (ctx: ToolContext, args: object) => { const r = await callTool(ctx, "propose_repo_lesson", { space: "demo", ...args }); return { ...r, json: r.isError ? null : JSON.parse(r.text) }; };
    app.config.review.lessons = { auto: false, max: 30 };
    const words = "这种监听以后别再写了，直接在事件里调用", text = "不要为了触发某个功能加监听：在引起变化的事件里直接调用";
    // Copied a little loosely: spacing and punctuation do not matter, the words do.
    const first = await propose(await turn(`改得不对。${words}。`), { text, owner_request: "这种监听以后别再写了 直接在事件里调用" });
    expect(first.json).toMatchObject({ state: "on", evidence: 1 });
    expect(await listLessons(app, "demo")).toMatchObject([{ id: first.json.id, text, state: "on", created_by: "owner", evidence: [{ note: expect.stringContaining("本人说：这种监听") }] }]);
    expect(await all(app.db, "select id from notifications")).toHaveLength(0);
    expect(await lessonsText(app, ["demo"])).toContain(text);
    // Not said this turn, or said by somebody else in it: not their word for it.
    const other = "接口地址从统一的常量文件里取，不要写死";
    for (const ctx of [await turn("看看这个改动"), await turn("接口地址以后不要写死", "owner", { speaker: { name: "小王" } })])
      expect(await propose(ctx, { text: other, owner_request: "接口地址以后不要写死", same_as: "none" })).toMatchObject({ isError: true, text: expect.stringContaining("照抄本人这一轮说过") });
    // A member's word is a proposal.
    await addMember(app, "demo", "member", "editor");
    await run(app.db, "update spaces set root_path = ? where id = 'demo'", app.home);
    setSandboxSupportForTests({ ok: true });
    const asked = await propose(await turn("接口地址以后不要写死", "member"), { text: other, owner_request: "接口地址以后不要写死", same_as: "none" });
    expect(asked.json, asked.text).toMatchObject({ state: "proposed" });
    // The owner takes back what they turned off, in new words; nobody else does.
    await saveLesson(app, "demo", { ...(await listLessons(app, "demo")).find(l => l.id === first.json.id)!, state: "off" });
    expect((await proposeLesson(app, "coach", { space: "demo", text, runId: (await code(app)).id })).state).toBe("off");
    const again = await propose(await turn("还是不要加监听，除非数据来自别的页面"), { text: "不要为了触发某个功能加监听，数据来自别的页面时除外", owner_request: "还是不要加监听", same_as: first.json.id });
    expect(again.json).toMatchObject({ id: first.json.id, state: "on", text: "不要为了触发某个功能加监听，数据来自别的页面时除外" });
    // More in force than are handed on: some would reach nobody.
    app.config.review.lessons.max = 1;
    const late = await propose(await turn("以后提示文案都放进多语言文件"), { text: "提示文案放进多语言文件，不要直接写在组件里", owner_request: "以后提示文案都放进多语言文件", same_as: "none" });
    expect(late.json).toMatchObject({ state: "on", warning: expect.stringContaining("带不上") });
  });
  it("asks which convention a new one restates, and adds the evidence of a reworded one to it", async () => {
    const app = await appFor(), a = await code(app), b = await code(app);
    const first = await proposeLesson(app, "review-lead", { space: "demo", text: convention, runId: a.id });
    expect(first.state).toBe("proposed");
    const reworded = "读材料的语句要带上所在的仓库空间，不要全库扫";
    await expect(() => proposeLesson(app, "review-lead", { space: "demo", text: reworded, runId: b.id })).rejects.toThrow(`lesson:${first.id}（待启用）：${convention}`);
    expect(await listLessons(app, "demo")).toHaveLength(1);
    expect(await proposeLesson(app, "review-lead", { space: "demo", text: reworded, runId: b.id, sameAs: `lesson:${first.id}` })).toMatchObject({ id: first.id, text: convention, state: "on" });
    expect((await proposeLesson(app, "review-lead", { space: "demo", text: "写入材料后必须更新对应的搜索索引", runId: b.id, sameAs: "none" })).state).toBe("proposed");
    await expect(() => proposeLesson(app, "review-lead", { space: "demo", text: reworded, runId: b.id, sameAs: "lesson0missing" })).rejects.toThrow("没有这条仓库约定");
  });
  it("takes a reason about the convention to set aside a finding that cites it, whoever sets it aside", async () => {
    const app = await appFor(), l = await saveLesson(app, "demo", { text: convention }), off = await saveLesson(app, "demo", { text: "写入材料后必须更新对应的搜索索引", state: "off" });
    const work = await code(app, "demo", { taskMode: true });
    await setRunOutput(app, work.id, { reviewPlan: { checks: ["reviewer"], maxRounds: 6, metrics: {}, reasons: [] } });
    const raise = (title: string, evidence: string[], detail = "") => ({ severity: "minor" as const, title, detail, suggestion: "", evidence, confidence: "high" as const });
    await recordReview(app, { codeRunId: work.id, round: 1, check: "reviewer", verdict: "approved", summary: "", findings: [raise("查询没有限定空间", [`lesson:${l.id}`]), raise("同一个问题的另一处", [], `见 lesson:${l.id}`), raise("没有更新索引", [`lesson:${off.id}`])] });
    const [breaks, twin, closed] = await roundFindings(app, work.id, 1);
    // The lists that leave the evidence out say which convention it is.
    expect(await leadTask(app, await getRun(app, work.id), { checks: ["reviewer"], maxRounds: 2, reasons: [], metrics: {} } as never, "材料", [], "")).toContain(`违反约定 lesson:${l.id}] 查询没有限定空间`);
    const lead: ToolContext = { userId: "owner", app, runId: work.id, spaceId: "demo", spaces: null, tools: null, actor: "agent", role: "review-lead" };
    const rule = (rulings: object[]) => callTool(lead, "rule_review", { rulings, verdict: "approve", summary: "只剩写法问题" });
    const rest = [{ id: twin.id, decision: "accept" }, { id: closed.id, decision: "reject", note: "只是写法偏好" }];
    for (const decision of ["reject", "defer"]) {
      const refused = await rule([{ id: breaks.id, decision, note: "只是写法偏好，不影响功能" }, ...rest]);
      expect(refused).toMatchObject({ isError: true, text: expect.stringContaining(convention) });
    }
    // Merged into one that is turned down goes with it.
    expect((await rule([{ id: closed.id, decision: "reject", note: "只是写法偏好" }, { id: breaks.id, decision: "merge", into: closed.id }, { id: twin.id, decision: "accept" }])).isError).toBe(true);
    expect((await rule([{ id: breaks.id, decision: "reject", note: `lesson:${l.id} 说的是查询，这里只读一条已知编号的记录` }, ...rest])).isError).toBe(false);
    // The fix it became: neither the assistant nor a dispute drops it as a matter of taste. The owner's word is enough.
    const task = await taskForFinding(app, work.id, twin, "review-lead");
    expect(await taskText(app, task)).toContain(`违反约定 lesson:${l.id}`);
    await expect(() => settleTask(app, work.id, task.seq, { action: "later", text: "只是写法偏好", ownerWords: false }, "assistant")).rejects.toThrow(convention);
    await updateTask(app, work.id, task.seq, { state: "disputed" });
    await expect(() => ruleDispute(app, work.id, task.seq, { decision: "coder", note: "不影响功能" })).rejects.toThrow(convention);
    await updateTask(app, work.id, task.seq, { state: "assistant" });
    await settleTask(app, work.id, task.seq, { action: "later", text: "先不改", ownerWords: true }, "owner");
    expect((await listTasks(app, work.id)).find(t => t.seq === task.seq)).toMatchObject({ state: "wontdo", answer: "先不改" });
  });
  it("supplies similar accepted history across delegations only, with existing lessons and bounded lines", async () => {
    const app = await appFor(), old = await code(app), current = await code(app), other = await code(app, "other");
    const accepted = await finding(app, old.id), nowId = await finding(app, current.id);
    const foreign = await finding(app, other.id);
    const rejectedRun = await code(app), rejected = await finding(app, rejectedRun.id, "查询材料时没有限定空间", "rejected");
    const currentFinding = await roundFindings(app, current.id, 1);
    const material = await previousLessonMaterial(app, "demo", current.id, currentFinding);
    const review = await getRun(app, current.id), scope = ["other", "demo", "demo"];
    let reads = 0;
    const oldSections = await seqMap(scope, repo => previousLessonMaterial(app, repo, current.id, currentFinding));
    expect(await repoLessonsForTask(app, review, { repos: () => { reads++; return scope; }, root: current.id, findings: currentFinding }))
      .toBe(oldSections.filter(Boolean).join("\n\n"));
    expect(reads).toBe(1);
    expect(await repoLessonsForTask(app, review, { repos: () => ["demo"], root: current.id, findings: currentFinding })).toBe(material);
    expect(material).toContain(`#${accepted}：`); expect(material).not.toContain(`#${nowId}：`); expect(material).not.toContain(`#${foreign}：`); expect(material).not.toContain(`#${rejected}：`);
    expect(titleCloseness("查询材料时没有限定空间", "查询材料时没有限定空间")).toBe(1);
    expect(titleCloseness("查询缺少空间范围", "查询缺少空间条件", "src/a.ts", "src/b.ts")).toBeGreaterThan(titleCloseness("查询缺少空间范围", "查询缺少空间条件"));
    expect(titleCloseness("输入校验", "消息路由", "src/a.ts", "src/b.ts")).toBeLessThan(.45);
    expect(await previousLessonMaterial(app, "other", other.id, currentFinding)).toBe("");
    await run(app.db, "update review_findings set decision='fix' where id=?", rejected);
    expect(await previousLessonMaterial(app, "demo", current.id, currentFinding)).toContain(`#${rejected}：`);
    await run(app.db, "update reviews set created_at='2000-01-01' where id = (select review_id from review_findings where id=?)", accepted);
    expect(await previousLessonMaterial(app, "demo", current.id, currentFinding)).not.toContain(`#${accepted}：`);
    const l = await saveLesson(app, "demo", { text: convention, state: "proposed" });
    expect((await previousLessonMaterial(app, "demo", current.id, Array(100).fill(currentFinding[0]))).split("\n").length).toBeLessThan(40);
    expect(await previousLessonMaterial(app, "demo", current.id, [])).toContain(`lesson:${l.id}`);
    const plan = { checks: ["reviewer"], maxRounds: 2, reasons: [], metrics: {} } as unknown as Parameters<typeof leadTask>[2];
    await setRunOutput(app, current.id, { worktrees: [{ space: "demo", path: app.home, base: "", branch: "main" }] });
    expect(await leadTask(app, await getRun(app, current.id), plan, "材料", [])).toContain("这个仓库以往采纳过的同类问题");
  });
  it("checks only added lines, honors globs, and increments hits", async () => {
    const app = await appFor(), r = repo(app);
    const l = await saveLesson(app, "demo", { text: convention, pattern: "unsafe", paths: "src/**/*.ts" });
    writeFileSync(join(r.dir, "refund.ts"), "const unsafe = 0;\nconst safe = 1;\n");
    mkdirSync(join(r.dir, "src", "nested"));
    writeFileSync(join(r.dir, "src", "nested", "new.ts"), "unsafe();\n+++unsafe();\n");
    r.git("add", "."); r.git("commit", "-qm", "change");
    const hits = await lessonHits(app, "demo", r.dir, r.base, "HEAD");
    expect(hits.map(h => [h.file, h.line])).toEqual([["src/nested/new.ts", 1], ["src/nested/new.ts", 2]]);
    expect((await listLessons(app, "demo"))[0]).toMatchObject({ hits: 2, last_hit_at: expect.any(String) });
    await saveLesson(app, "demo", { ...l, paths: null });
    expect((await lessonHits(app, "demo", r.dir, r.base, "HEAD")).some(h => h.file === "refund.ts")).toBe(false);
  });
  it("caps added lines, line length and hits, skips large and binary files", async () => {
    const app = await appFor(), r = repo(app);
    await saveLesson(app, "demo", { text: convention, pattern: "unsafe" });
    writeFileSync(join(r.dir, "a.ts"), "unsafe();\n".repeat(5010));
    writeFileSync(join(r.dir, "large.ts"), "unsafe".repeat(70000));
    writeFileSync(join(r.dir, "binary.ts"), Buffer.from("unsafe\0unsafe"));
    r.git("add", "."); r.git("commit", "-qm", "large additions");
    expect(await lessonHits(app, "demo", r.dir, r.base, "HEAD")).toHaveLength(20);
    const base = r.git("rev-parse", "HEAD");
    writeFileSync(join(r.dir, "a.ts"), "safe();\n");
    writeFileSync(join(r.dir, "large.ts"), "unsafe".repeat(80000));
    writeFileSync(join(r.dir, "binary.ts"), Buffer.from("unsafe\0changed"));
    writeFileSync(join(r.dir, "length.ts"), "x".repeat(500) + "unsafe\n");
    r.git("add", "."); r.git("commit", "-qm", "line cap");
    expect(await lessonHits(app, "demo", r.dir, base, "HEAD")).toEqual([]);
    const base2 = r.git("rev-parse", "HEAD");
    writeFileSync(join(r.dir, "a.ts"), "safe();\n".repeat(5001));
    writeFileSync(join(r.dir, "z.ts"), "unsafe();\n");
    r.git("add", "."); r.git("commit", "-qm", "round cap");
    expect(await lessonHits(app, "demo", r.dir, base2, "HEAD")).toEqual([]);
  });
  it("merges lesson failures into the existing check, even without a command", async () => {
    const app = await appFor(), r = repo(app); await saveLesson(app, "demo", { text: convention, pattern: "unsafe" });
    writeFileSync(join(r.dir, "new.ts"), "unsafe();\n"); r.git("add", "."); r.git("commit", "-qm", "change");
    const c = await checkLessons(app, "demo", r.dir, r.base, "HEAD", { command: "npm test", code: 0, output: "Tests passed", ms: 1 });
    expect(c).toMatchObject({ command: "npm test", code: 1, output: expect.stringContaining("Tests passed") }); expect(c!.output).toContain("学到的约定（宿主按新增的行检查）");
    expect(await checkLessons(app, "demo", r.dir, r.base, "HEAD", null)).toMatchObject({ command: "学到的约定", code: 1 });
    expect(await checkLessons(app, "other", r.dir, r.base, "HEAD", null)).toBeNull();
  });
  it("bounds expensive model regexps without blocking the host", async () => {
    const app = await appFor(), r = repo(app);
    await saveLesson(app, "demo", { text: convention, pattern: "(a+)+$" });
    writeFileSync(join(r.dir, "new.ts"), "a".repeat(499) + "!\n"); r.git("add", "."); r.git("commit", "-qm", "change");
    const result = await checkLessons(app, "demo", r.dir, r.base, "HEAD", null);
    // The host could not finish its own check: said in the output, but not a failure the coder is sent back for.
    expect(result).toMatchObject({ code: 0, output: expect.stringContaining("模式检查超时") });
    expect(result!.output).toContain("不算检查失败");
    // With a check that passed, it stays passed.
    const passed = await checkLessons(app, "demo", r.dir, r.base, "HEAD", { command: "npm test", code: 0, output: "ok", ms: 1 });
    expect(passed).toMatchObject({ command: "npm test", code: 0 });
  });
  it("hands on conventions to reviewers, orders by hits, respects max, and counts only own lesson refs", async () => {
    const app = await appFor(), r = repo(app), root = await code(app);
    const a = await saveLesson(app, "demo", { text: convention }), b = await saveLesson(app, "demo", { text: "写入材料后必须更新对应的搜索索引" }), foreign = await saveLesson(app, "other", { text: convention });
    await recordReview(app, { codeRunId: root.id, round: 1, check: "reviewer", verdict: "changes_requested", summary: "缺少约定", findings: [{ severity: "major", title: "没有限定空间", detail: `违反 lesson:${a.id} 和 lesson:${foreign.id}`, evidence: [`lesson:${a.id}`], suggestion: "修复", confidence: "high" }] });
    expect((await listLessons(app, "demo")).find(l => l.id === a.id)?.hits).toBe(1); expect((await listLessons(app, "other"))[0].hits).toBe(0);
    app.config.review.lessons = { auto: true, max: 1 };
    expect(await lessonsText(app, ["demo"])).toContain(a.id); expect(await lessonsText(app, ["demo"])).not.toContain(b.id);
    const wt = { space: "demo", path: r.dir, base: r.base, branch: "main", commits: true };
    await setRunOutput(app, root.id, { worktrees: [wt], repos: [{ space: "demo", diffStat: "", diffBytes: 0, check: null }] });
    const work = await getRun(app, root.id);
    const repos = ["demo", "personal", "demo"];
    const oldBlock = await lessonsText(app, repos);
    expect(await repoLessonsForTask(app, work, { repos })).toBe(oldBlock);
    const enabled = (await reviewContext(app, root.id)).reviewTask;
    expect(enabled).toContain(oldBlock);
    expect(enabled).not.toContain(`lesson:${foreign.id}`);
    settleContextState({ modules: [], off: [], disabled: ["repo-lessons"] });
    try {
      expect(await repoLessonsForTask(app, work, { repos })).toBe("");
      // The original history function would throw before querying findings for a missing repository.
      await expect(() => previousLessonMaterial(app, "missing", root.id, [])).rejects.toThrow();
      expect(await repoLessonsForTask(app, work, { repos: () => ["missing"], root: root.id, findings: [] })).toBe("");
      expect((await reviewContext(app, root.id)).reviewTask).toBe(enabled.replace(`${oldBlock}\n\n`, ""));
    } finally {
      settleContextState({ modules: [], off: [], disabled: [] });
    }
    expect((await reviewContext(app, root.id)).reviewTask).toBe(enabled);
  });
  it("never touches storage for either task block while the kind or its module is off", async () => {
    const app = await appFor(), work = await code(app);
    // Catch even an eager lookup of the run identity or repository before the renderer is selected.
    const noStorage = new Proxy(app, { get(target, key, receiver) {
      if (key === "db") throw new Error("unexpected storage read");
      return Reflect.get(target, key, receiver);
    } });
    const modules = [{ id: "coding", label: "编码" }];
    try {
      for (const [off, disabled] of [[[], ["repo-lessons"]], [["coding"], []]]) {
        settleContextState({ modules, off, disabled });
        expect(await repoLessonsForTask(noStorage, work, { repos: ["demo"] })).toBe("");
        expect(await repoLessonsForTask(noStorage, work, { repos: () => { throw new Error("unexpected worktree lookup"); }, root: work.id, findings: [] })).toBe("");
      }
    } finally {
      settleContextState({ modules: [], off: [], disabled: [] });
    }
    await expect(() => repoLessonsForTask(noStorage, work, { repos: ["demo"] })).rejects.toThrow("unexpected storage read");
  });
  it("carries a lesson failure through taskReview to the next coder task", async () => {
    const app = await appFor(), r = repo(app), root = await code(app, "demo", { taskMode: true, maxRounds: 1 });
    const l = await saveLesson(app, "demo", { text: convention, pattern: "unsafe" });
    writeFileSync(join(r.dir, "new.ts"), "unsafe();\n"); r.git("add", "."); r.git("commit", "-qm", "change");
    const check = await checkLessons(app, "demo", r.dir, r.base, "HEAD", null);
    await setRunOutput(app, root.id, { repos: [{ space: "demo", check, diffStat: "", diffBytes: 0 }], worktrees: [{ space: "demo", path: r.dir, branch: "main", base: r.base }] });
    await taskReview(app, root.id, { runId: root.id, signal: new AbortController().signal, event: () => {} });
    const failure = (await listTasks(app, root.id)).find(t => t.title === "检查没通过")!;
    expect(failure).toBeTruthy(); expect(await taskText(app, failure)).toContain(`lesson:${l.id}`);
    expect(await taskText(app, failure)).toContain("new.ts:1");
    expect((await reviewContext(app, root.id)).reviewTask).toContain(check!.output);
  });
  it("curates lessons through the owner's API with validation", async () => {
    const app = await appFor(), server = await startServer(app, { port: 0, quiet: true });
    try {
      const created = await server.inject({ method: "POST", url: "/api/spaces/demo/lessons", payload: { text: convention, pattern: "unsafe", paths: "src/**/*.ts" } });
      expect(created.statusCode).toBe(200); const l = created.json(); expect(l.state).toBe("on");
      const url = `/api/spaces/demo/lessons/${l.id}`;
      expect((await server.inject({ method: "PUT", url, payload: { ...l, state: "off" } })).statusCode).toBe(200);
      expect((await server.inject({ method: "GET", url: "/api/spaces/demo/lessons" })).json()[0].state).toBe("off");
      expect((await server.inject({ method: "POST", url: "/api/spaces/personal/lessons", payload: { text: convention } })).statusCode).toBe(400);
      expect((await server.inject({ method: "DELETE", url })).statusCode).toBe(200);
      expect((await server.inject({ method: "GET", url: "/api/spaces/demo/lessons" })).json()).toEqual([]);
    } finally { await server.close(); }
  });
  it("hands an outside coder the conventions and checks its committed hand-in through the code handler", async () => {
    const app = await appFor(), r = repo(app), root = await code(app, "demo", { peerCoder: { caller: "paired-demo" } });
    await run(app.db, "update spaces set root_path=? where id='demo'", r.dir);
    const l = await saveLesson(app, "demo", { text: convention, pattern: "unsafe" });
    const wt = { space: "demo", path: r.dir, branch: "main", base: r.base, start: r.base, commits: true };
    await setRunOutput(app, root.id, { worktrees: [wt], verdict: "awaiting-peer-code", lessonBases: { demo: r.base } });
    await run(app.db, "update runs set status='done' where id=?", root.id);
    expect(await peerWorkspace(app, root.id, "paired-demo", { action: "brief" })).toContain(`lesson:${l.id}`);
    await peerWorkspace(app, root.id, "paired-demo", { action: "write", path: "new.ts", content: "unsafe();\n" });
    // An outside coder may commit before handing in: the saved round base must survive that.
    r.git("add", "."); r.git("commit", "-qm", "change");
    const finished = await peerWorkspace(app, root.id, "paired-demo", { action: "finish", summary: "完成退款修改", review: "peer" });
    const id = /轮 (\S+)：/.exec(finished)![1];
    await run(app.db, "update runs set status='running' where id=?", id);
    await __testHandlers.get("code")!({ app, run: await getRun(app,id), signal: new AbortController().signal, event: (type,data) => dbLater(() => addRunEvent(app,id,type,data)), output: data => setRunOutput(app,id,data) });
    const check = ((await getRun(app,id)).output.repos as { check: { code: number; output: string } }[])[0].check;
    expect(check.code).toBe(1); expect(check.output).toContain("new.ts:1");
    await run(app.db, "update runs set status='done' where id=?", id);
    const material = await peerReviewTask(app, id, "paired-demo");
    expect(material).toContain(`lesson:${l.id}`); expect(material).toContain(check.output);
  });
  // Windows retains ACP child working directories after close; the host integration above runs everywhere.
  it.skipIf(process.platform === "win32")("drives a real fake-ACP coding round: coder conventions, host failed Check and reviewer material", async () => {
    const app = await appFor(), r = repo(app), log = join(app.home, "coder.jsonl");
    await run(app.db, "update spaces set root_path=? where id='demo'", r.dir);
    await saveLesson(app, "demo", { text: "编码结束后不得新增名为 round 的导出变量", pattern: "export const round" });
    app.config.agents.profiles.push({ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "review", FAKE_CODER_LOG: log }, idleTimeoutMs: 60000 });
    app.config.agents.default = "fake";
    app.config.agents.design.mode = "never";
    app.config.agents.autoAdvance.codeRounds = 1;
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const t = await createThread(app, { channel: "web", spaceId: "demo", userId: "owner" });
      const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "demo", title: "交办", input: { conversationId: t.id } });
      const root = await createRun(app, { userId: await runUser(app, ask.id), kind: "code", spaceId: "demo", title: "示例退款", input: { task: "修复退款", repos: ["demo"] }, parentId: ask.id });
      await codeChainFor(app, root);
      await run(app.db, "update runs set status='running' where id=?", root.id);
      await __testHandlers.get("code")!({ app, run: await getRun(app, root.id), signal: new AbortController().signal, event: (type,data) => dbLater(() => addRunEvent(app, root.id, type, data)), output: data => setRunOutput(app, root.id, data) });
      expect(readFileSync(log, "utf8")).toContain("这个仓库学到的约定");
      const check = ((await getRun(app, root.id)).output.repos as { check: { code: number; output: string } }[])[0].check;
      expect(check.code).toBe(1); expect(check.output).toContain("学到的约定（宿主按新增的行检查）");
      expect((await reviewContext(app, root.id)).reviewTask).toContain(check.output);
      expect(await one(app.db, "select 1 from run_events where run_id=? and type='check'", root.id)).toBeTruthy();
    } finally { await server.close(); }
  }, 180000);
});
