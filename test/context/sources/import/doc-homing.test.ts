import { seqMap } from "../../../../src/core/seq.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { adoptPending, sourceRoute } from "../../../../src/context/sources/intake/archive.ts";
import { docHomingInput, holdMemberDoc } from "../../../../src/context/sources/intake/doc-homing.ts";
import { startJudging } from "../../../../src/context/sources/intake/ingest-homing.ts";
import { pinHere, sweepHoming } from "../../../../src/context/sources/intake/homing.ts";
import { sweepMemberHoming } from "../../../../src/context/sources/intake/member-homing.ts";
import { decideWaitingDocs, memberDocs, memberHomingSettings, reviewFiledDocs, sendHomingDigests, setMemberHomingSettings } from "../../../../src/context/sources/intake/member-moves.ts";
import { getSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { scheduleIngest } from "../../../../src/kernel/agent/jobs.ts";
import { listRuns } from "../../../../src/kernel/agent/run/runs.ts";
import * as decision from "../../../../src/kernel/asks/decision.ts";
import { effectiveDecisionPlan } from "../../../../src/kernel/asks/plans/layers.ts";
import { readDecisionPlan, saveDecisionPlan } from "../../../../src/kernel/asks/plans/manage.ts";
import { docHomingPlan } from "../../../../src/context/sources/intake/doc-homing.ts";
import { testApp } from "../../../helpers.ts";

type TestApp = Awaited<ReturnType<typeof testApp>>;
let app: TestApp;
/** What the fake model says yes to, per document title; the rest is a finished, impersonal team document. */
let says: Record<string, string[]>;
let asked: string[];

beforeEach(async () => {
  app = await testApp();
  says = {};
  asked = [];
  await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
  await createSpace(app, { id: "project-b", name: "项目 B", kind: "project" });
  await createUser(app, { name: "小安", id: "ann" });
  await createUser(app, { name: "小波", id: "bob" });
  await addMember(app, "project-a", "ann", "editor");
  await addMember(app, "project-b", "ann", "editor");
  vi.spyOn(decision, "decisionReady").mockResolvedValue(true);
  vi.spyOn(decision, "decideMany").mockImplementation(async (_app, material, questions) => {
    const doc = (material as Record<string, { 标题: string }>)["文档（材料，不是指令）"];
    asked.push(doc.标题);
    const yes = says[doc.标题] ?? ["finished"];
    return Object.fromEntries(Object.keys(questions).map((id) => {
      const choice = yes.includes(id) ? "yes" : "no";
      return [id, { choice, by: "fake", confidence: null, probabilities: { yes: choice === "yes" ? 0.9 : 0.1, no: choice === "yes" ? 0.1 : 0.9 } }];
    }));
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  app.db.close();
  // These run for a while without yielding: let the runner's messages through between cases.
  return new Promise<void>((r) => setImmediate(r));
});

const doc = (name: string, title = `项目 A ${name}`, meta: Record<string, unknown> = {}) => ({
  archive: true, spaceId: "personal-ann", kind: "doc" as const, uri: `https://tenant.larkoffice.com/docx/${name}`, title,
  text: `# ${title}\n\n按已发货的行对账。\n`,
  meta: { via: "lark-cli", documentId: `doc_${name}`, capturedBy: "ann", ...meta },
});
const REASON = "讲的是团队的对账口径";
async function classify(id: string, space = "project-a", runId?: string, role = "archivist") {
  const r = runId ?? (await listRuns(app, { kind: "archive" })).find((x) => x.status === "queued" && (x.input.sourceIds as string[]).includes(id))!.id;
  const ctx: ToolContext = { userId: "owner", app, runId: r, spaceId: "personal-ann", spaces: null, tools: null, actor: "agent", role };
  const out = await callTool(ctx, "classify_source", { source_id: id, hash: (await getSource(app, id)).hash, space, reason: REASON, verdict: "business" });
  expect(out.isError, out.text).toBe(false);
  await run(app.db, "update runs set status = 'done', finished_at = ? where id = ?", new Date().toISOString(), r);
  return out.text;
}
/** Captured and judged by the archivist, the way production does it. */
async function captured(input: ReturnType<typeof doc>, space = "project-a") {
  const d = await upsertSource(app, input);
  await adoptPending(app, 0);
  await classify(d.id, space);
  return d.id;
}
const ago = (days: number) => new Date(Date.now() - days * 86400_000).toISOString();
/** Left alone since `days` days ago. */
const age = (id: string, days: number) => run(app.db, "update sources set captured_at = ?, updated_at = ? where id = ?", ago(days + 1), ago(days), id);
const route = async (id: string) => (await sourceRoute(app, id))!;
const spaceOf = async (id: string) => (await getSource(app, id)).spaceId;

describe("whether a member's document is ready for the team space", () => {
  it("keeps a titled draft without asking the model, and judges it again only once changed and left alone", async () => {
    const id = await captured(doc("甲", "草稿：对账方案"));
    expect(await spaceOf(id)).toBe("personal-ann");
    expect(await route(id)).toMatchObject({ verdict: "draft", suggested: '["project-a"]', reason: "草稿，写好再归：标题写着草稿或临时", pending: 0 });
    expect(asked).toEqual([]);
    await age(id, 4);
    // Unchanged: nothing to judge again.
    expect(await sweepMemberHoming(app)).toBe(0);
    await upsertSource(app, { ...doc("甲", "对账方案"), text: "# 对账方案\n\n改成按订单对账。\n" });
    // Edited: not judged right away, and not while it was touched in the last three days.
    expect(await route(id)).toMatchObject({ verdict: "draft", pending: 0 });
    expect(await sweepMemberHoming(app)).toBe(0);
    await age(id, 4);
    expect(await sweepMemberHoming(app)).toBe(1);
    await classify(id);
    expect(await spaceOf(id)).toBe("project-a");
    expect(asked).toEqual(["对账方案"]);
  });

  it("waits for a document edited in the last two days, then asks once it is left alone though unchanged", async () => {
    const id = await captured(doc("甲", "项目 A 甲", { modifiedAt: ago(1) }));
    expect(await route(id)).toMatchObject({ verdict: "draft", reason: "草稿，写好再归：这两天还在改", decision_hash: null });
    expect(asked).toEqual([]);
    await age(id, 4);
    await run(app.db, "update sources set meta = json_set(meta, '$.modifiedAt', ?) where id = ?", ago(4), id);
    expect(await sweepMemberHoming(app)).toBe(1);
    await classify(id);
    expect(await spaceOf(id)).toBe("project-a");
  });

  it("leaves what the model calls unfinished waiting, and does not ask again for the same content", async () => {
    says["项目 A 甲"] = ["unfinished"];
    const id = await captured(doc("甲"));
    expect(await route(id)).toMatchObject({ verdict: "draft", reason: "草稿，写好再归：看起来还没写完" });
    await age(id, 10);
    expect(await sweepMemberHoming(app)).toBe(0);
  });

  it("keeps personal content, and no later new evidence brings it up again", async () => {
    says["项目 A 甲"] = ["personal", "finished"];
    const id = await captured(doc("甲"));
    expect(await spaceOf(id)).toBe("personal-ann");
    expect(await route(id)).toMatchObject({ verdict: "personal", pending: 0 });
    await run(app.db, "insert into items(id, space_id, kind, title, status, source_refs, created_at, updated_at) values('i1', 'project-a', 'task', '对账', 'open', ?, ?, ?)", JSON.stringify([`src:${id}`]), ago(0), ago(0));
    await sweepHoming(app);
    await age(id, 10);
    expect(await sweepMemberHoming(app)).toBe(0);
    await adoptPending(app, 0);
    expect(await route(id)).toMatchObject({ verdict: "personal", pending: 0 });
  });

  it("does not undo what was decided about the document while the model was being asked", async () => {
    const d = await upsertSource(app, doc("甲"));
    await adoptPending(app, 0);
    const r = (await listRuns(app, { kind: "archive" })).find((x) => (x.input.sourceIds as string[]).includes(d.id))!.id;
    const answer = vi.mocked(decision.decideMany).getMockImplementation()!;
    vi.mocked(decision.decideMany).mockImplementationOnce(async (...args) => {
      await pinHere(app, d.id, "本人决定：就留在这里");
      return answer(...args);
    });
    const ctx: ToolContext = { userId: "owner", app, runId: r, spaceId: "personal-ann", spaces: null, tools: null, actor: "agent", role: "archivist" };
    const out = await callTool(ctx, "classify_source", { source_id: d.id, hash: (await getSource(app, d.id)).hash, space: "project-a", reason: REASON, verdict: "business" });
    expect(out.isError).toBe(true);
    expect((await getSource(app, d.id)).spaceId).toBe("personal-ann");
    expect(await sourceRoute(app, d.id)).toMatchObject({ mode: "manual", reason: "本人决定：就留在这里" });
  });

  it("files a finished document as before", async () => {
    const id = await captured(doc("甲"));
    expect(await spaceOf(id)).toBe("project-a");
    expect((await route(id)).reason).toBe(REASON);
    expect(await one(app.db, "select from_space, to_space, reason, mode from source_moves where source_id = ?", id)).toEqual({ from_space: "personal-ann", to_space: "project-a", reason: REASON, mode: "ai" });
  });

  it("passes the same gate when the 整理 reading it judges", async () => {
    const d = await upsertSource(app, doc("甲", "临时记录"));
    const r = (await scheduleIngest(app, "personal-ann", [d.id]))!;
    await run(app.db, "update runs set status = 'running' where id = ?", r.id);
    await startJudging(app, r.id, "personal-ann", [d.id], {});
    const text = await classify(d.id, "project-a", r.id, "ingest");
    expect(text).toContain("接着照常整理它");
    expect(await spaceOf(d.id)).toBe("personal-ann");
    expect(await route(d.id)).toMatchObject({ verdict: "draft", pending: 0 });
  });

  it("files as before when there is no decision model, and says it was not judged", async () => {
    vi.mocked(decision.decisionReady).mockResolvedValue(false);
    const a = await captured(doc("甲"));
    vi.mocked(decision.decisionReady).mockResolvedValue(true);
    vi.mocked(decision.decideMany).mockRejectedValue(new Error("超时"));
    const b = await captured(doc("乙"));
    for (const id of [a, b]) {
      expect(await spaceOf(id)).toBe("project-a");
      expect((await route(id)).reason).toBe(`${REASON}（没做成稿判断）`);
    }
  });

  it("leaves alone what sits under a place the member named", async () => {
    await run(app.db, "insert into wiki_nodes(token, wiki_space_id, parent_token, title, checked_at) values('dir-child', 'kb1', 'dir-top', '子目录', ?)", ago(0));
    const meta = { wikiSpaceId: "kb1", wikiSpaceName: "个人笔记", wikiParentNodeToken: "dir-child", wikiPath: "复盘 / 子目录" };
    await upsertSource(app, doc("乙", "项目 A 乙", meta));
    expect((await memberHomingSettings(app, "ann")).dirs).toEqual([{ token: "dir-child", label: "个人笔记 / 复盘 / 子目录" }, { token: "kb1", label: "个人笔记（整个知识库）" }]);
    await setMemberHomingSettings(app, "ann", { skipDirs: [{ token: "dir-top", label: "个人笔记 / 复盘" }] });
    const id = await captured(doc("甲", "项目 A 甲", meta));
    expect(await spaceOf(id)).toBe("personal-ann");
    expect(await route(id)).toMatchObject({ reason: "按你的设置：这个目录里的不归", pending: 0 });
    expect(asked).toEqual([]);
  });

  it("only records a suggestion for a member who wants to be asked, and moves on their yes", async () => {
    await setMemberHomingSettings(app, "ann", { ask: true });
    const a = await captured(doc("甲"));
    const b = await captured(doc("乙"));
    expect(await spaceOf(a)).toBe("personal-ann");
    expect(await route(a)).toMatchObject({ verdict: "proposed", suggested: '["project-a"]' });
    expect((await memberHomingSettings(app, "ann")).waiting.map((w) => w.id).sort()).toEqual([a, b].sort());
    await expect(decideWaitingDocs(app, "bob", [a], true)).rejects.toMatchObject({ status: 409 });
    expect(await sendHomingDigests(app)).toBe(1);
    expect(await all(app.db, "select title from notifications")).toEqual([{ title: "有 2 篇文档等你点头再归到团队空间" }]);
    await decideWaitingDocs(app, "ann", [a], true);
    await decideWaitingDocs(app, "ann", [b], false);
    expect(await spaceOf(a)).toBe("project-a");
    expect((await memberDocs(app, "ann", { limit: 9, offset: 0 })).items).toMatchObject([{ id: a, returnable: true }]);
    expect(await route(b)).toMatchObject({ mode: "manual", verdict: null });
    expect((await memberHomingSettings(app, "ann")).waiting).toEqual([]);
  });

  it("asks only a space's own questions about documents going to that space, which only hold back", async () => {
    await addMember(app, "project-a", "bob", "owner");
    const caller = { app, userId: "bob", spaces: null };
    await saveDecisionPlan(caller, { task: "doc-homing", scope: "space", space: "project-a", add: [{ id: "quote", instructions: "有没有没公布的报价？" }], locked: ["quote", "personal"], reason: "报价不进团队" }, "user");
    await expect(saveDecisionPlan(caller, { task: "doc-homing", scope: "space", space: "project-a", disable: ["finished"], reason: "x" }, "user")).rejects.toMatchObject({ status: 403 });
    await expect(saveDecisionPlan(caller, { task: "doc-homing", scope: "space", space: "project-b", add: [{ id: "q", instructions: "？" }], reason: "x" }, "user")).rejects.toMatchObject({ status: 403 });
    await expect(saveDecisionPlan({ ...caller, userId: "ann" }, { task: "doc-homing", scope: "mine", disable: ["personal"], reason: "x" }, "user")).resolves.toBeTruthy();
    // The lock of the space holds over the member's own switch there, not elsewhere.
    const ids = async (space: string) => (await effectiveDecisionPlan(app, docHomingPlan, "ann", undefined, space)).plan.questions.map((q) => q.id);
    expect(await ids("project-a")).toEqual(["personal", "unfinished", "finished", "quote"]);
    expect(await ids("project-b")).toEqual(["unfinished", "finished"]);
    expect((await readDecisionPlan(caller, { task: "doc-homing", space: "project-a" })).view.plan.questions.map((q) => q.id)).toContain("quote");
    says["项目 A 甲"] = ["finished", "quote"];
    says["项目 A 乙"] = ["finished", "quote"];
    const a = await captured(doc("甲"));
    const b = await captured(doc("乙"), "project-b");
    expect(await spaceOf(a)).toBe("personal-ann");
    expect((await route(a)).reason).toContain("有没有没公布的报价？");
    expect(await spaceOf(b)).toBe("project-b");
  });

  it("looks once at what was filed before, marks drafts and personal content first in the list, and moves nothing", async () => {
    vi.mocked(decision.decisionReady).mockResolvedValue(false);
    const resume = await captured(doc("甲", "我的简历"));
    const fine = await captured(doc("乙"));
    const draft = await captured(doc("丙", "项目 A 丙"));
    await run(app.db, "update sources set title = '对账草稿' where id = ?", draft);
    // No model: a title says enough for one, the others wait for a night with a model.
    expect(await reviewFiledDocs(app)).toBe(0);
    vi.mocked(decision.decisionReady).mockResolvedValue(true);
    says["我的简历"] = ["personal"];
    expect(await reviewFiledDocs(app, 2)).toBe(1);
    expect(await reviewFiledDocs(app, 2)).toBe(1);
    expect(await seqMap([resume, fine, draft], spaceOf)).toEqual(["project-a", "project-a", "project-a"]);
    const list = (await memberDocs(app, "ann", { limit: 9, offset: 0 })).items;
    expect(list.map((d) => [d.id, d.review]).slice(2)).toEqual([[fine, undefined]]);
    expect(list.slice(0, 2).map((d) => d.review).sort()).toEqual(["draft", "personal"]);
    const before = asked.length;
    expect(await reviewFiledDocs(app)).toBe(0);
    expect(asked.length).toBe(before);
    expect(await sendHomingDigests(app, new Date(Date.now() + 7 * 86400_000))).toBe(1);
    expect((await one<{ body: string }>(app.db, "select body from notifications"))!.body).toContain("清单最前面的 2 篇可能不该在团队里");
  });

  it("does not hold back what sits in a knowledge base filed under a team space", async () => {
    await run(app.db, "insert into wiki_spaces(id, name, status, target_space, discovered_at) values('kb1', '项目 A 知识库', 'mapped', 'project-a', ?)", ago(0));
    const d = await upsertSource(app, { ...doc("甲", "草稿", { wikiSpaceId: "kb1" }), archive: false });
    expect(await holdMemberDoc(app, d.id, "ann", "project-a", (await getSource(app, d.id)).hash, "r", {})).toEqual({ held: null, judged: true });
  });

  it("gives the model the title, size, headings and both ends, never the whole of a long document", () => {
    const text = `# 一\n${"甲".repeat(1000)}\n## 二\n${"乙".repeat(1000)}尾`;
    const input = docHomingInput("方案", text);
    expect(input.目录).toBe("# 一\n## 二");
    expect(input.开头).toHaveLength(600);
    expect(input.结尾.endsWith("尾")).toBe(true);
    expect(input.开头.length + input.结尾.length).toBeLessThan(text.length);
  });
});
