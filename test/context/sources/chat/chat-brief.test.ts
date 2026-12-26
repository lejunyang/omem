import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { countDigest, createDigestJob, getDigestJob, setDigestStatus } from "../../../../src/context/memory/digest.ts";
import { loadRole } from "../../../../src/kernel/agent/run/runner.ts";
import { createRun, getRun, waitForRun } from "../../../../src/kernel/agent/run/runs.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { boot } from "../../../../src/main.ts";
import { readyHome } from "../../../helpers.ts";
import { setAttention } from "../../../../src/context/sources/intake/attention.ts";
import { chatBrief, chatFacts, organizedChats, sourceIdsIn } from "../../../../src/context/sources/intake/chat-brief.ts";
import { archiveEvidenceFor } from "../../../../src/context/sources/intake/homing.ts";
import { markIngestRead, upsertSource } from "../../../../src/context/sources/store.ts";
import { generateWiki } from "../../../../src/context/wiki/generate.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";

/**
 * 第二期 (docs/v2/context/source-findings.md): writing the Wiki, filing and grading read what 整理 already wrote
 * about a chat (its profile, its findings with the lines they cite) instead of the chat itself.
 */
describe("downstream runs read the chat's findings and profile", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-chat-brief-"));
  const prompts = join(home, "prompts.jsonl");
  writeFileSync(join(home, "config.json"), JSON.stringify({
    agents: { default: "fake", profiles: [{ id: "fake", transport: "acp", command: process.execPath,
      args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "echo", FAKE_PROMPT_LOG: prompts } }] },
    sessions: { background: { enabled: false } },
  }));
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  afterAll(() => server.close());
  const promptLog = () => existsSync(prompts) ? readFileSync(prompts, "utf8").trim().split("\n").filter(Boolean).map((s) => JSON.parse(s) as string) : [];

  await createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
  await createUser(app, { id: "wang", name: "小王" });

  // 30 lines of chatter, then what was decided (31-32), an ask of the owner (33), background (34-35), one more line.
  const chatter = Array.from({ length: 30 }, (_, i) => `[2026-11-30 10:${String(i).padStart(2, "0")}] 小林: 闲聊第 ${i + 1} 句`);
  const text = [...chatter, "[2026-11-30 11:00] 小王: 定了，退款超过 30 天走人工审核", "[2026-11-30 11:01] 小林: 好，我改审核流程",
    "[2026-11-30 11:02] 小王: 请你周五前给接口文档", "[2026-11-30 11:03] 小林: 人工审核由客服组处理", "[2026-11-30 11:04] 小王: 客服组周一开始接", "[2026-11-30 11:05] 小林: 收到"].join("\n");
  const team = await upsertSource(app, { spaceId: "proj", kind: "chat", uri: "lark:oc_refund", title: "退款改造群", text, meta: { chatId: "oc_refund" } });
  const quiet = await upsertSource(app, { spaceId: "proj", kind: "chat", uri: "lark:oc_quiet", title: "茶水间", text: "[2026-11-30 10:00] 小林: 有人要咖啡吗", meta: { chatId: "oc_quiet" } });
  const fresh = await upsertSource(app, { spaceId: "proj", kind: "chat", uri: "lark:oc_new", title: "新拉的群", text: "[2026-12-01 10:00] 小王: 拉个群", meta: { chatId: "oc_new" } });
  const doc = await upsertSource(app, { spaceId: "proj", kind: "doc", uri: "lark:doc-refund", title: "退款方案", text: "# 退款\n按已发货行计算" });
  await setAttention(app, [quiet.id], "ignore", "owner");

  // 整理's own run: what it wrote is what the others read.
  const later = new Date(Date.now() + 86400_000).toISOString();
  const ingestRun = await createRun(app, { userId: "owner", kind: "ingest", spaceId: "proj", title: "整理", notBefore: later });
  const ingest: ToolContext = { app, runId: ingestRun.id, spaceId: "proj", spaces: null, tools: null, actor: "agent", userId: "owner", role: "ingest" };
  for (const [tool, args] of [
    ["update_profile", { subject: "chat:oc_refund", aspect: "kind", text: "退款改造的项目群", refs: [`src:${team.id}#L31-L33`] }],
    ["update_profile", { subject: "chat:oc_refund", aspect: "purpose", text: "定退款审核的规则和排期", refs: [`src:${team.id}#L31-L32`] }],
    ["record_findings", { findings: [
      { kind: "decision", summary: "退款超过 30 天走人工审核", refs: [`src:${team.id}#L31-L32`], topic: "退款审核" },
      { kind: "ask", summary: "小王要本人周五前给接口文档", refs: [`src:${team.id}#L33-L33`] },
      { kind: "info", summary: "人工审核由客服组处理，周一开始", refs: [`src:${team.id}#L34-L35`], topic: "退款审核" },
    ] }],
  ] as const) {
    const r = await callTool(ingest, tool, args);
    expect(r.isError, r.text).toBe(false);
  }
  await setAttention(app, [team.id], "focus", "agent", { runId: ingestRun.id, reason: "本人参与的项目群" });

  it("gives the profile and the findings that make a page, with the lines they cite, and says which lines are left to the original", async () => {
    const brief = await chatBrief(app, [team.id, quiet.id, fresh.id, doc.id], { userId: "owner", scope: ["proj"] });
    expect(brief).toContain(`### 材料 ${team.id}「退款改造群」（群 oc_refund）`);
    expect(brief).toMatch(/群画像：\n- 用途：.*\n- 类型：退款改造的项目群 src:\w+#L31-L33/);
    expect(brief).toMatch(new RegExp(`- sf\\w+ \\[decision\\] 退款超过 30 天走人工审核（话题「退款审核」） src:${team.id}#L31-L32`));
    expect(brief).toContain("[info] 人工审核由客服组处理");
    // The owner's to-do is no Wiki material; the chatter is not given at all, only where it is.
    expect(brief).not.toContain("接口文档");
    expect(brief).not.toContain("闲聊第");
    // No record yet of what 整理 read: the cited lines are named, the rest is left to the original.
    expect(brief).toContain("整理结果引用了第 31–35 行（共 36 行），但没有整理读过哪些行的记录");
    // Once a finished run's reading is recorded, what it read counts as covered and the rest is named.
    await markIngestRead(app, team.id, 30, 35, "owner");
    expect(await chatBrief(app, [team.id], { userId: "owner", scope: ["proj"] })).toContain("整理读过第 30–35 行（共 36 行）；第 1–29、36 行整理没读过");
    // What 整理 does not cover says so: a chat it skips by its level, a chat it has not organized.
    expect(brief).toContain(`### 材料 ${quiet.id}「茶水间」（群 oc_quiet）\n关注程度是“忽略”，整理不读它`);
    expect(brief).toMatch(new RegExp(`### 材料 ${fresh.id}「新拉的群」（群 oc_new）\\n还没有整理结果（共 1 行`));
    expect(brief).not.toContain(doc.id);
    expect(brief.length).toBeLessThan(text.length + 1200);
    // Another space's run, or a person who may not read the project, gets nothing of it.
    expect(await chatBrief(app, [team.id], { userId: "owner", scope: ["elsewhere"] })).toBe("");
    expect(await chatBrief(app, [team.id], { userId: "wang", scope: null })).toBe("");
    const member = await createUser(app, { id: "brief-reader", name: "小林" });
    await addMember(app, "proj", member.id, "reader");
    await markIngestRead(app, team.id, 7, 12, member.id);
    const theirs = await chatBrief(app, [team.id], { userId: member.id, scope: ["proj"] });
    expect(theirs).toContain("整理读过第 7–12 行");
    expect(theirs).not.toContain("整理读过第 30–35 行");
    expect(await organizedChats(app, ["proj"])).toEqual({ ids: [team.id], without: 2 });
    expect(sourceIdsIn(`src:${team.id}#L31-L32`, "materials:README.md", `看 src:${doc.id}`)).toEqual([team.id, doc.id]);
  });

  it("puts it in the Wiki plan, for chosen sources and for a whole space, instead of sending the planner to read the chat", async () => {
    // A space without pages hands in an outline first; this is about the plan of one that has some.
    await writePage(app, "proj", "guide/existing", { meta: { title: "已有的页", summary: "" }, body: "已有的页。" }, { actor: "user" });
    const chosen = await generateWiki(app, { userId: "owner", spaceId: "proj", sourceIds: [team.id, doc.id] });
    await waitForRun(app, chosen.id);
    const whole = await generateWiki(app, { userId: "owner", spaceId: "proj" });
    await waitForRun(app, whole.id);
    for (const mark of ["只围绕以下材料规划", "为这个空间规划完整的 Wiki"]) {
      const prompt = promptLog().find((p) => p.includes(mark))!;
      expect(prompt).toContain("## 涉及的聊天：群画像和整理结果");
      expect(prompt).toContain(`退款超过 30 天走人工审核（话题「退款审核」） src:${team.id}#L31-L32`);
      expect(prompt).toContain("不整段读群");
      expect(prompt).not.toContain("闲聊第");
    }
    expect(promptLog().find((p) => p.includes("为这个空间规划完整的 Wiki"))).toContain("另有 2 个聊天材料还没有整理结果");
    expect(promptLog().find((p) => p.includes("只围绕以下材料规划"))).not.toContain("还没有整理结果：按目录概况");
  }, 60_000);

  it("puts it in a page's writing task for the chats the plan points at", async () => {
    const write = await createRun(app, { userId: "owner", kind: "wiki-write", spaceId: "proj", title: "写作：退款审核", input: {
      brief: { slug: "流程/refund-review", title: "退款审核", kind: "guide", question: "超期退款怎么审？", outline: "按群里定下的规则讲", entry_points: [`src:${team.id}#L31-L35`] },
    } });
    await waitForRun(app, write.id);
    const prompt = promptLog().find((p) => p.includes("页面：流程/refund-review"))!;
    expect(prompt).toContain(`### 材料 ${team.id}「退款改造群」`);
    expect(prompt).toContain("[decision] 退款超过 30 天走人工审核");
    expect(prompt).toContain("页面引用材料的行，不引用整理结果");
    expect(prompt).not.toContain("闲聊第");
  }, 60_000);

  it("lets the Wiki roles read findings and profiles and correct a finding", () => {
    for (const role of ["wiki-planner", "wiki-writer"])
      expect(loadRole(role, app).tools).toEqual(expect.arrayContaining(["read_findings", "read_profile", "revise_source_finding", "read_source"]));
  });

  it("hands the archivist the chat's profile as evidence, and nothing for a chat without one", async () => {
    const ids = [team.id, fresh.id, doc.id];
    expect((await archiveEvidenceFor(app, ids, { userId: "owner", scope: ["elsewhere"] })).get(team.id)!.chatProfile).toBeUndefined();
    expect((await archiveEvidenceFor(app, ids, { userId: "wang", scope: null })).get(team.id)!.chatProfile).toBeUndefined();
    const e = await archiveEvidenceFor(app, ids, { userId: "owner", scope: ["proj"] });
    expect(e.get(team.id)!.chatProfile).toEqual(expect.arrayContaining([
      { aspect: "kind", text: "退款改造的项目群", refs: [`src:${team.id}#L31-L33`] },
      { aspect: "purpose", text: "定退款审核的规则和排期", refs: [`src:${team.id}#L31-L32`] },
    ]));
    expect(e.get(fresh.id)!.chatProfile).toBeUndefined();
    expect(e.get(doc.id)!.chatProfile).toBeUndefined();
  });

  it("grading leaves a chat 整理 already graded alone, unless the owner wrote what the job is for", async () => {
    // Set by a run that is not 整理 (only read the head): graded again.
    const other = await createRun(app, { userId: "owner", kind: "ask", spaceId: "proj", title: "别的运行", notBefore: later });
    await setAttention(app, [fresh.id], "reference", "agent", { runId: other.id, reason: "看标题像临时群" });
    const plain = await createDigestJob(app, "owner", { mode: "triage", space: "proj", filter: { kind: "chat" }, batch: 10 });
    expect((await getRun(app, plain.runId!)).input.sourceIds).toEqual([fresh.id]);
    expect((await countDigest(app, await getDigestJob(app, plain.id))).total).toBe(1);
    await setDigestStatus(app, "owner", plain.id, "stopped");
    await waitForRun(app, plain.runId!);

    const goal = await createDigestJob(app, "owner", { mode: "triage", space: "proj", filter: { kind: "chat" }, goal: "只留退款相关的群", batch: 10 });
    const batch = (await getRun(app, goal.runId!)).input.sourceIds as string[];
    expect(batch.sort()).toEqual([team.id, fresh.id].sort());
    await setDigestStatus(app, "owner", goal.id, "stopped");
    await waitForRun(app, goal.runId!);
    const prompt = promptLog().find((p) => p.includes("只留退款相关的群"))!;
    expect(prompt).toContain("整理读过后定的档：重点关注（本人参与的项目群）");
    expect(prompt).toMatch(/群画像：.*类型：退款改造的项目群/);
  }, 60_000);

  it("同一个群的定级依据只从本轮有权读的副本里取", async () => {
    await addMember(app, "proj", "wang", "reader");
    const chat = { kind: "chat" as const, uri: "lark:oc_levels", title: "项目群", meta: { chatId: "oc_levels" } };
    const add = (spaceId: string, suffix: string) => upsertSource(app, { ...chat, spaceId, uri: chat.uri + suffix, text: "周五发布" });
    const current = await add("proj", "");
    const level = async (userId: string, scope: string[] | null) => (await chatFacts(app, { ...chat, id: current.id }, { userId, scope })).ingestLevel;
    const other = await add("personal", "");
    await setAttention(app, [other.id], "focus", "agent", { runId: ingestRun.id, reason: "个人空间里的依据" });
    expect(await level("owner", ["proj"])).toBeNull();
    expect(await level("wang", null)).toBeNull();
    expect(await level("owner", null)).toMatchObject({ sourceId: other.id });
    const month = await add("proj", "@2026-10");
    await setAttention(app, [month.id], "reference", "agent", { runId: ingestRun.id, reason: "上月归档" });
    await setAttention(app, [current.id], "normal", "agent", { runId: ingestRun.id, reason: "仅限名单" });
    await setVisibility(app, current.id, "restricted");
    expect(await level("wang", ["proj"])).toEqual({ level: "reference", reason: "上月归档", sourceId: month.id });
    expect(await level("owner", ["proj"])).toMatchObject({ reason: "仅限名单", sourceId: current.id });
  });
});
