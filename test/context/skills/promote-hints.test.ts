import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace, findSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId } from "../../../src/core/users.ts";
import { listNotifications } from "../../../src/kernel/asks/notify.ts";
import { answerAsk, getAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { openProposalAsk } from "../../../src/kernel/proposals/asks.ts";
import { readProposal } from "../../../src/kernel/proposals/repository.ts";
import { listVisibleProposals, readProposalDetail, sweepProposals, submitDraft } from "../../../src/kernel/proposals/service.ts";
import { findPersonalSkill, personalSkillVersion, readPersonalSkill, savePersonalSkill } from "../../../src/context/skills/personal-skills.ts";
import { notePersonalSkillRead, promoteTick } from "../../../src/context/skills/skill-promote.ts";
import { setEmbedderForTests } from "../../../src/context/search/vectors/embeddings.ts";
import { findSkill, saveSkill, skillWriter, spaceSkillNames } from "../../../src/kernel/agent/prompt/specs.ts";
import { fileHistory } from "../../../src/core/git.ts";
import { proposeShare } from "../../../src/context/skills/skill-share.ts";
import { importText } from "../../../src/context/sources/import.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { testApp } from "../../helpers.ts";

type TestApp = ReturnType<typeof testApp>;
const apps: TestApp[] = [];
const caller = (userId: string) => ({ userId, runId: null });
const sample = (name = "weekly", body = "先按项目分段") => ({ name, description: "整理周报", body });
const count = (app: TestApp) => one<{ n: number }>(app.db, "select count(*) n from proposals")!.n;
const drafts = (app: TestApp, userId = "author") => listVisibleProposals(app, caller(userId), { kind: "skill.hint", limit: 50 });

function setup() {
  const app = testApp();
  apps.push(app);
  for (const [id, name] of [["author", "小王"], ["manager", "小林"], ["reader", "小陈"]]) createUser(app, { id, name });
  createSpace(app, { id: "team-a", name: "项目 A" });
  addMember(app, "team-a", "author", "editor");
  addMember(app, "team-a", "manager", "manager");
  addMember(app, "team-a", "reader", "reader");
  app.config.members.assist.defaults.skills = true;
  return app;
}

function used(app: TestApp, name = "weekly", userId = "author") {
  savePersonalSkill(app, userId, sample(name), "user");
  for (let i = 0; i < 5; i++) notePersonalSkillRead(app, userId, name, `run-${name}-${i}`);
}

// The file is synchronous database work start to finish: without a turn of the event loop between cases the
// worker cannot send or receive its reports, and after a minute vitest counts that as an error.
afterEach(() => new Promise<void>(resolve => setImmediate(resolve)));
afterEach(() => {
  vi.useRealTimers();
  setEmbedderForTests(null);
  for (const app of apps.splice(0)) app.db.close();
});

it("用量提示只给技能主人留下名字和版本草稿，管理者没有列表、详情或通知", async () => {
  const app = setup();
  used(app);
  savePersonalSkill(app, "reader", sample("weekly", "另一人的私有正文"), "user");
  expect(await promoteTick(app)).toMatchObject([{ kind: "used", userId: "author", name: "weekly" }]);
  const { entries } = await drafts(app);
  expect(entries).toHaveLength(1);
  const [draft] = entries;
  expect(draft).toMatchObject({
    ref: { kind: "skill.hint" }, from: { level: "personal", userId: "author", spaceId: personalSpaceId("author") },
    state: "draft", nativeState: "draft", to: null, decision: null,
    origin: { type: "host", userId: "author", runId: null }, evidence: { refs: [], usage: { runs: 5, days: 14 } },
  });
  expect(draft.change).toEqual({ name: "weekly", sourceVersion: personalSkillVersion(app, readPersonalSkill(app, "author", "weekly")) });
  const detail = await readProposalDetail(app, caller("author"), draft.ref);
  expect(detail.proposal).toEqual(draft);
  expect(detail.diff).toEqual([{ label: "候选技能", before: null, after: "weekly" }]);
  for (const userId of ["manager", "reader", "owner"]) {
    expect((await listVisibleProposals(app, caller(userId), { limit: 50 })).entries).toEqual([]);
    await expect(readProposalDetail(app, caller(userId), draft.ref)).rejects.toMatchObject({ status: 404 });
    expect(listNotifications(app, userId)).toEqual([]);
  }
  expect(openProposalAsk(app, draft.ref)).toBeUndefined();
  expect(listNotifications(app, "author")).toMatchObject([{ title: "你的技能「weekly」最近 14 天用了 5 次，要不要提给团队？", link: "#/agents?tab=skills&mine=weekly" }]);
  expect(all(app.db, "select id from profile_proposals")).toEqual([]);
});

it("主人提交同一个 id 后转成待决定，只通知目标的决定人", async () => {
  const app = setup();
  used(app);
  await promoteTick(app);
  const [draft] = (await drafts(app)).entries;
  await expect(submitDraft(app, caller("manager"), draft.ref, { version: draft.version, to: { level: "space", spaceId: "team-a" } })).rejects.toMatchObject({ status: 404 });
  const pending = await submitDraft(app, caller("author"), draft.ref, { version: draft.version, to: { level: "space", spaceId: "team-a" } });
  expect(pending).toMatchObject({ ref: draft.ref, state: "pending", origin: draft.origin, change: draft.change, decision: { action: "space.manage", spaceId: "team-a" } });
  expect(pending.version).not.toBe(draft.version);
  expect(count(app)).toBe(1);
  expect((await drafts(app, "manager")).entries).toEqual([pending]);
  expect((await readProposalDetail(app, caller("manager"), draft.ref)).proposal).toEqual(pending);
  expect((await drafts(app, "reader")).entries).toEqual([]);
  expect(openProposalAsk(app, draft.ref)?.policy.users).toEqual(["manager"]);
  expect(listNotifications(app, "manager")).toMatchObject([{ askId: openProposalAsk(app, draft.ref)!.id }]);
  expect(listNotifications(app, "reader")).toEqual([]);
  expect(listNotifications(app, "owner")).toEqual([]);
  await expect(submitDraft(app, caller("author"), draft.ref, { version: draft.version, to: pending.to! })).rejects.toMatchObject({ statusCode: 409 });
});

it.each([
  ["正文", "src"], ["附件", "src"], ["正文", "mem"], ["附件", "mem"],
])("%s引用了目标空间读不到的%s，提交失败并保留草稿，不给管理者发卡", async (part, kind) => {
  const app = setup();
  used(app);
  const spaceId = personalSpaceId("author");
  const material = kind === "src" ? importText(app, spaceId, { title: "个人周报", text: "个人项目进展" })
    : remember(app, { spaceId, kind: "preference", content: "周报先按项目分段", userId: "author" });
  const ref = `${kind}:${material.id}`;
  const text = `照 [样例](${ref}#L1-L1) 整理周报`;
  savePersonalSkill(app, "author", { ...sample("weekly", part === "正文" ? text : sample().body),
    files: { "references/check.md": part === "附件" ? text : "原说明" } }, "user");
  await promoteTick(app);
  const [draft] = (await drafts(app)).entries;
  await expect(submitDraft(app, caller("author"), draft.ref, { version: draft.version, to: { level: "space", spaceId: "team-a" } }))
    .rejects.toMatchObject({ status: 400, message: expect.stringContaining(ref) });
  expect(readProposal(app.db, draft.ref)).toEqual(draft);
  expect(openProposalAsk(app, draft.ref)).toBeUndefined();
  expect((await drafts(app, "manager")).entries).toEqual([]);
  expect(listNotifications(app, "manager")).toEqual([]);
  expect(findSkill(app, "weekly")).toBeNull();
  expect(findPersonalSkill(app, "author", "weekly")).not.toBeNull();
});

it("管理者从确认卡采纳候选，同一记录生效、技能挂到目标空间并通知主人", async () => {
  const app = setup();
  used(app);
  savePersonalSkill(app, "author", { ...sample(), files: { "references/check.md": "原说明" } }, "user");
  await promoteTick(app);
  const [draft] = (await drafts(app)).entries;
  const pending = await submitDraft(app, caller("author"), draft.ref, { version: draft.version, to: { level: "space", spaceId: "team-a" } });
  expect((await readProposalDetail(app, caller("manager"), pending.ref)).actions).toContain("adopt");
  const ask = getAsk(app, openProposalAsk(app, pending.ref)!.id);
  const choice = ask.options.findIndex(o => o.label === "采纳");
  expect(choice).toBe(0);
  const before = new Set(listNotifications(app, "author").map(n => n.id));
  const answered = await answerAsk(app, ask.id, { by: "manager", choice });
  expect(answered).toMatchObject({ status: "answered", answeredBy: "manager", result: "已采纳，已通知提议人" });
  expect(readProposal(app.db, pending.ref)).toMatchObject({ ref: draft.ref, state: "applied", nativeState: "applied",
    change: draft.change, decided: { by: "manager" }, resultRefs: ["skill:weekly"], undoUntil: null });
  expect(count(app)).toBe(1);
  expect(findSkill(app, "weekly")).toMatchObject({ ...sample(), status: "active", files: ["references/check.md"] });
  expect(readFileSync(join(findSkill(app, "weekly")!.dir, "references/check.md"), "utf8")).toBe("原说明");
  expect(spaceSkillNames(findSpace(app, "team-a")!.settings)).toEqual(["weekly"]);
  expect(findPersonalSkill(app, "author", "weekly")).toBeNull();
  expect(openProposalAsk(app, pending.ref)).toBeUndefined();
  expect(skillWriter(app, "weekly")).toBe("agent");
  expect(fileHistory(app.libraryDir, "_skills/weekly/SKILL.md", 1)[0].message).toBe(`user: adopt proposal ${pending.ref.id} for skill weekly`);
  expect(listNotifications(app, "author").filter(n => !before.has(n.id))).toMatchObject([
    { title: `你的提议已采纳：${pending.title}` },
  ]);
});

it("旧个人分享从确认卡采纳，保留采纳提交信息和一条分享通知", async () => {
  const app = setup();
  savePersonalSkill(app, "author", sample(), "user");
  const proposal = proposeShare(app, "author", { source: "weekly", to: "team-a" }, null);
  expect(proposal.applied).toBe(false);
  const ask = listAsks(app, { userId: "manager", status: "pending" }).find(a => a.handler === "skill-share")!;
  const before = new Set(listNotifications(app, "author").map(n => n.id));
  await expect(answerAsk(app, ask.id, { by: "manager", choice: 0 })).resolves.toMatchObject({
    status: "answered", result: "已采纳，已通知提议人",
  });
  expect(one(app.db, "select status from profile_proposals where id=?", proposal.id)).toEqual({ status: "applied" });
  expect(skillWriter(app, "weekly")).toBe("agent");
  expect(fileHistory(app.libraryDir, "_skills/weekly/SKILL.md", 1)[0].message).toBe(`user: adopt proposal ${proposal.id} for skill weekly`);
  expect(listNotifications(app, "author").filter(n => !before.has(n.id))).toMatchObject([
    { title: "你提给团队的技能「weekly」被采纳了" },
  ]);
  expect(findPersonalSkill(app, "author", "weekly")).toBeNull();
  expect(spaceSkillNames(findSpace(app, "team-a")!.settings)).toEqual(["weekly"]);
});

it.each(["正文", "附件"])("提交后%s变化，确认卡采纳返回 409，保留待决定记录和未回答的提问", async part => {
  const app = setup();
  used(app);
  savePersonalSkill(app, "author", { ...sample(), files: { "references/check.md": "原说明" } }, "user");
  await promoteTick(app);
  const [draft] = (await drafts(app)).entries;
  const pending = await submitDraft(app, caller("author"), draft.ref, { version: draft.version, to: { level: "space", spaceId: "team-a" } });
  const ask = getAsk(app, openProposalAsk(app, pending.ref)!.id);
  savePersonalSkill(app, "author", { ...sample("weekly", part === "正文" ? "新的步骤" : sample().body),
    files: { "references/check.md": part === "附件" ? "新的说明" : "原说明" } }, "user");
  await expect(answerAsk(app, ask.id, { by: "manager", choice: 0 })).rejects.toMatchObject({ status: 409 });
  expect(readProposal(app.db, pending.ref)).toEqual(pending);
  expect(getAsk(app, ask.id)).toEqual(ask);
  expect(findSkill(app, "weekly")).toBeNull();
  expect(spaceSkillNames(findSpace(app, "team-a")!.settings)).toEqual([]);
  expect(findPersonalSkill(app, "author", "weekly")).not.toBeNull();
  expect(listNotifications(app, "author")).toHaveLength(1);
});

it.each(["正文", "附件"])("草稿后%s变化，主人提交返回 409 并保留原草稿", async part => {
  const app = setup();
  used(app);
  savePersonalSkill(app, "author", { ...sample(), files: { "references/check.md": "原说明" } }, "user");
  await promoteTick(app);
  const [draft] = (await drafts(app)).entries;
  savePersonalSkill(app, "author", { ...sample("weekly", part === "正文" ? "新的步骤" : sample().body),
    ...(part === "附件" && { files: { "references/check.md": "新的说明" } }) }, "user");
  await expect(submitDraft(app, caller("author"), draft.ref, { version: draft.version, to: { level: "space", spaceId: "team-a" } })).rejects.toMatchObject({ status: 409 });
  expect(readProposal(app.db, draft.ref)).toEqual(draft);
  expect(openProposalAsk(app, draft.ref)).toBeUndefined();
  expect(listNotifications(app, "manager")).toEqual([]);
});

it("同一技能第二轮沿用通知的去重键，既不重复草稿也不重复通知", async () => {
  const app = setup();
  used(app);
  await promoteTick(app);
  const [draft] = (await drafts(app)).entries;
  expect(one(app.db, "select value from kv where key=?", "personal-skill-asked:author/weekly")).toBeDefined();
  expect(await promoteTick(app)).toEqual([]);
  expect((await drafts(app)).entries).toEqual([draft]);
  expect(listNotifications(app, "author")).toHaveLength(1);
  expect(count(app)).toBe(1);
});

it("已有通知去重键的提示不回填草稿", async () => {
  const app = setup();
  used(app);
  run(app.db, "insert into kv(key,value) values(?,?)", "personal-skill-asked:author/weekly", new Date().toISOString());
  expect(await promoteTick(app)).toEqual([]);
  expect(count(app)).toBe(0);
});

it("多人相近和团队相近只保留现有通知，不写任何草稿", async () => {
  const app = setup();
  app.config.embeddings.provider = "local";
  setEmbedderForTests({ id: "test:promotion-hints", async embed(texts) {
    return texts.map(() => new Float32Array([1, 0]));
  } });
  savePersonalSkill(app, "author", sample("weekly-author"), "user");
  savePersonalSkill(app, "reader", sample("weekly-reader"), "user");
  saveSkill(app, sample("weekly-team"), "user");
  expect((await promoteTick(app)).map(h => h.kind)).toEqual(["alike", "team-alike", "team-alike"]);
  expect(count(app)).toBe(0);
  expect(listNotifications(app, "owner")).toHaveLength(1);
  expect(listNotifications(app, "author")).toHaveLength(1);
  expect(listNotifications(app, "reader")).toHaveLength(1);
});

it.each(["晋升提示", "自己的技能", "个人覆盖"])("%s关着时不写草稿", async setting => {
  const app = setup();
  used(app);
  if (setting === "晋升提示") app.config.agents.skillPromote.enabled = false;
  else if (setting === "自己的技能") app.config.members.assist.defaults.skills = false;
  else app.config.members.assist.people.author = { skills: false };
  await promoteTick(app);
  expect(count(app)).toBe(0);
  expect(openProposalAsk(app, { kind: "skill.hint", id: "unused" })).toBeUndefined();
  expect(listNotifications(app, "manager")).toEqual([]);
});

it("每轮最多十条的上限同样限制草稿，下一轮接着处理", async () => {
  const app = setup();
  for (let i = 0; i < 11; i++) used(app, `weekly-${i}`);
  expect(await promoteTick(app)).toHaveLength(10);
  expect(count(app)).toBe(10);
  expect(await promoteTick(app)).toHaveLength(1);
  expect(count(app)).toBe(11);
});

it("草稿到期由服务收起，不通知管理者也不发布", async () => {
  const app = setup();
  used(app);
  await promoteTick(app);
  const [draft] = (await drafts(app)).entries;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse(draft.expiresAt!) + 1);
  await expect(submitDraft(app, caller("author"), draft.ref, { version: draft.version, to: { level: "space", spaceId: "team-a" } })).rejects.toMatchObject({ status: 409 });
  expect(sweepProposals(app)).toMatchObject({ folded: 1 });
  expect(readProposal(app.db, draft.ref)).toBeUndefined();
  expect((await drafts(app)).entries).toEqual([]);
  expect(listNotifications(app, "manager")).toEqual([]);
  expect(findSkill(app, "weekly")).toBeNull();
  expect(findPersonalSkill(app, "author", "weekly")).not.toBeNull();
});
