import { afterEach, describe, expect, it } from "vitest";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { one, run } from "../../../src/core/db.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { addQuestions, getQuestion, lapseQuestions, listQuestions, nightlyQuestionCandidates, questionCounts, reopenQuestion, updateQuestion } from "../../../src/context/wiki/questions.ts";
import { testApp } from "../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
const fresh = async () => { const app = await testApp(); apps.push(app); return app; };
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
const question = async (app: Awaited<ReturnType<typeof testApp>>, page: string, space = "personal") => (await addQuestions(app, space, page, [{ question: `${page} 的口径是什么？` }], { source: "writer" }))[0];
const reads = (app: Awaited<ReturnType<typeof testApp>>, page: string, n: number, day = new Date().toISOString().slice(0, 10)) => run(app.db, "insert into page_reads(space_id,slug,day,n) values('personal',?,?,?)", page, day, n);

describe("Wiki question backlog selection and lapse", () => {
  it("uses page reads over 30 days first, then importance and age, leaving unread pages for spare budget", async () => {
    const app = await fresh();
    const unseen = await question(app, "unseen"), readLow = await question(app, "read-low"), readOld = await question(app, "read-old"), readRecent = await question(app, "read-recent");
    await updateQuestion(app, unseen, { importance: 3 });
    await updateQuestion(app, readLow, { importance: 1 });
    for (const p of ["read-low", "read-old", "read-recent"]) await reads(app, p, 5);
    await reads(app, "unseen", 500, "2000-01-01");
    await run(app.db, "update wiki_questions set created_at = '2020-01-01' where id = ?", readOld);
    expect((await nightlyQuestionCandidates(app)).map((q) => q.id)).toEqual([readOld, readRecent, readLow, unseen]);
    expect((await getQuestion(app, readOld))?.reads30).toBe(5);
    expect((await listQuestions(app, { spaceId: "personal" })).find((q) => q.id === unseen)?.reads30).toBe(0);
    app.config.wiki.questions.nightly = 3;
    expect((await nightlyQuestionCandidates(app)).map((q) => q.id)).toEqual([readOld, readRecent, readLow]);
  });

  it("comes back to a question an earlier look could not settle a month later, while its page is still read", async () => {
    const app = await fresh();
    const fresh1 = await question(app, "fresh"), stale = await question(app, "stale"), unread = await question(app, "unread"), open = await question(app, "open");
    for (const id of [fresh1, stale, unread]) await updateQuestion(app, id, { status: "needs-owner", note: "材料里没有" });
    const old = new Date(Date.now() - 40 * 86400_000).toISOString();
    await run(app.db, "update wiki_questions set updated_at = ? where id in (?, ?)", old, stale, unread);
    await reads(app, "fresh", 9);
    await reads(app, "stale", 5);
    await reads(app, "open", 5);
    // Looked at lately: not yet. Nobody reads the page: not again. Among equally read pages the one nobody has looked into goes first.
    expect((await nightlyQuestionCandidates(app)).map((q) => q.id)).toEqual([open, stale]);
  });

  it("shares a single nightly cap across spaces, skipping busy and already visited spaces", async () => {
    const app = await fresh();
    for (const id of ["a", "b", "c"]) await createSpace(app, { id, name: `项目 ${id}` });
    for (const id of ["personal", "a", "b", "c"]) for (let i = 0; i < 3; i++) await question(app, `${id}/${i}`, id);
    app.config.wiki.questions.nightly = 4;
    expect(await nightlyQuestionCandidates(app)).toHaveLength(4);
    await createRun(app, { userId: "owner", kind: "wiki-resolve", spaceId: "a", title: "排队" });
    const busy = await createRun(app, { userId: "owner", kind: "wiki-resolve", spaceId: "b", title: "进行中" });
    await run(app.db, "update runs set status = 'running' where id = ?", busy.id);
    const today = await createRun(app, { userId: "owner", kind: "wiki-resolve", spaceId: "c", title: "今夜已查过", input: { nightly: new Date().toISOString().slice(0, 10) } });
    await run(app.db, "update runs set status = 'done' where id = ?", today.id);
    expect((await nightlyQuestionCandidates(app)).map((q) => q.spaceId)).toEqual(["personal", "personal", "personal"]);
    app.config.wiki.questions.nightly = 0;
    expect(await nightlyQuestionCandidates(app)).toEqual([]);
  });

  it("lapses only old open questions with no reads in the expiry window; hides them until filtered and reopens them", async () => {
    const app = await fresh();
    const idle = await question(app, "idle"), recentRead = await question(app, "active"), newQuestion = await question(app, "new"), owner = await question(app, "owner");
    await run(app.db, "update wiki_questions set created_at = '2000-01-01' where id != ?", newQuestion);
    await updateQuestion(app, owner, { status: "needs-owner" });
    await reads(app, "active", 1);
    await reads(app, "idle", 5, "2000-01-01");
    expect(await lapseQuestions(app)).toBe(1);
    expect(await getQuestion(app, idle)).toMatchObject({ status: "lapsed", note: "这页 45 天没有被读到，问题不再追" });
    expect(await lapseQuestions(app)).toBe(0);
    expect((await listQuestions(app, { spaceId: "personal" })).map((q) => q.id)).toEqual(expect.arrayContaining([recentRead, newQuestion, owner]));
    expect((await listQuestions(app, { spaceId: "personal", status: ["lapsed"] })).map((q) => q.id)).toEqual([idle]);
    expect((await questionCounts(app, "personal")).idle).toBeUndefined();
    expect((await reopenQuestion(app, idle))?.status).toBe("open");
    expect((await questionCounts(app, "personal")).idle).toBe(1);
    expect(await reopenQuestion(app, idle)).toBeNull();
    expect(await reopenQuestion(app, "missing")).toBeNull();
  });
  it("each night lapses first, then queues one investigation a space for the pick, once a night", async () => {
    const app = await fresh();
    await createSpace(app, { id: "a", name: "项目 a" });
    const p1 = await question(app, "p1"), p2 = await question(app, "p2"), a1 = await question(app, "a/1", "a"), idle = await question(app, "idle");
    await run(app.db, "update wiki_questions set created_at = '2000-01-01' where id = ?", idle);
    await run(app.db, "update wiki_questions set created_at = ? where id = ?", new Date(Date.now() - 10 * 86400_000).toISOString(), p2);
    await run(app.db, "update wiki_questions set created_at = ? where id = ?", new Date(Date.now() - 5 * 86400_000).toISOString(), a1);
    await reads(app, "p1", 3);
    app.config.wiki.questions.nightly = 2;
    const { resolveNightly } = await import("../../../src/context/wiki/verify.ts");
    // Not writing by itself (wiki.autoWrite): old ones still lapse, nothing is looked into.
    app.config.wiki.autoWrite = false;
    expect(await resolveNightly(app)).toEqual({ lapsed: 1, questions: 0, runs: [] });
    app.config.wiki.autoWrite = true;
    await updateSpace(app, "personal", { settings: { wikiAutoWrite: false } });
    expect((await nightlyQuestionCandidates(app)).map(q => q.id)).toEqual([a1]);
    await updateSpace(app, "personal", { settings: { wikiAutoWrite: true } });
    const first = await resolveNightly(app);
    expect(first).toMatchObject({ lapsed: 0, questions: 2 });
    expect(first.runs).toHaveLength(1);
    const made = (await one<{ space_id: string; input: string }>(app.db, "select space_id, input from runs where id = ?", first.runs[0]))!;
    expect(made.space_id).toBe("personal");
    const input = JSON.parse(made.input) as { questionIds: string[]; nightly: string };
    expect([...input.questionIds].sort()).toEqual([p1, p2].sort());
    expect(input.nightly).toBe(new Date().toISOString().slice(0, 10));
    // The space visited tonight waits for tomorrow, under way or done; the budget goes to the next space.
    await run(app.db, "update runs set status = 'done' where id = ?", first.runs[0]);
    const second = await resolveNightly(app);
    expect(second).toMatchObject({ lapsed: 0, questions: 1 });
    expect(JSON.parse((await one<{ input: string }>(app.db, "select input from runs where id = ?", second.runs[0]))!.input).questionIds).toEqual([a1]);
    expect(await resolveNightly(app)).toMatchObject({ questions: 0, runs: [] });
    expect((await getQuestion(app, idle))?.status).toBe("lapsed");
  });
});
