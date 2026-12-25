import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { deletePersonalSkill, savePersonalSkill, setPersonalSkillStatus } from "../../../src/context/skills/personal-skills.ts";
import { notePersonalSkillRead, personalSkillStats, personalSkillUse, promoteHints, promoteTick } from "../../../src/context/skills/skill-promote.ts";
import { saveSkillGroups } from "../../../src/context/skills/skill-groups.ts";
import { prepareSkillVectors, skillTextVectors } from "../../../src/context/skills/skill-suggest.ts";
import { saveSkill } from "../../../src/kernel/agent/prompt/specs.ts";
import { changedSettings, settingsPatch } from "../../../src/kernel/identity/settings-sections.ts";
import { configSchema } from "../../../src/core/config.ts";
import { one } from "../../../src/core/db.ts";
import { listNotifications } from "../../../src/kernel/asks/notify.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, OWNER, updateUser } from "../../../src/core/users.ts";
import { setEmbedderForTests } from "../../../src/context/search/vectors/embeddings.ts";
import { fakeEmbedder, testApp } from "../../helpers.ts";

type TestApp = Awaited<ReturnType<typeof testApp>>;
const apps: TestApp[] = [];
const wang = "xiaowang", lin = "xiaolin", chen = "xiaochen";
const sample = (name: string, description = "按项目整理周报，核对本周进展、风险和下周计划") => ({ name, description, body: "先按项目分段" });
const kv = async (app: TestApp, key: string) => (await one<{ value: string }>(app.db, "select value from kv where key = ?", key))?.value;
const personal = (app: TestApp, userId: string, name: string, description?: string) => savePersonalSkill(app, userId, sample(name, description), "user");
const reads = async (app: TestApp, userId: string, name: string, count: number) => {
  for (let i = 0; i < count; i++) await notePersonalSkillRead(app, userId, name, `run-${i}`);
};
async function setup() {
  const app = await testApp();
  apps.push(app);
  await createUser(app, { id: wang, name: "小王" });
  await createUser(app, { id: lin, name: "小林" });
  return app;
}
function vectors(app: TestApp, embedder = fakeEmbedder()) {
  app.config.embeddings.provider = "local";
  setEmbedderForTests(embedder);
}

afterEach(() => {
  vi.useRealTimers();
  setEmbedderForTests(null);
  for (const app of apps.splice(0)) app.db.close();
});

it("validates promotion defaults and keeps them in the same AI section as suggestions", () => {
  const config = configSchema.parse({});
  const defaults = { enabled: true, usedRuns: 5, usedDays: 14, alike: 0.86 };
  expect(config.agents.skillPromote).toEqual(defaults);
  expect(configSchema.parse({ agents: {} }).agents.skillPromote).toEqual(defaults);
  const next = configSchema.parse(settingsPatch(config, { agents: { skillPromote: { enabled: false }, skillSuggest: { enabled: false } } }));
  expect(next.agents.skillPromote).toEqual({ ...defaults, enabled: false });
  expect(changedSettings(config, next, () => true, true)).toEqual({ ai: expect.arrayContaining(["agents.skillPromote", "agents.skillSuggest"]) });
  for (const skillPromote of [{ usedRuns: 101 }, { usedRuns: 1.5 }, { usedDays: 0 }, { usedDays: 61 }, { alike: 0.49 }, { alike: 1 }]) {
    expect(configSchema.safeParse({ agents: { skillPromote } }).success).toBe(false);
  }
});

it("counts recent run IDs once, uses calendar days, and expires old day buckets", async () => {
  const app = await setup();
  app.config.timezone = "Asia/Shanghai";
  vi.useFakeTimers({ toFake: ["Date"] });
  const key = `personal-skill-use:${wang}/weekly`;
  vi.setSystemTime(new Date("2026-01-01T16:30:00Z"));
  for (const id of [null, undefined, ""]) await notePersonalSkillRead(app, wang, "weekly", id);
  expect(await kv(app, key)).toBeUndefined();
  await notePersonalSkillRead(app, wang, "weekly", "old");
  vi.setSystemTime(new Date("2026-03-02T15:30:00Z"));
  await notePersonalSkillRead(app, wang, "weekly", "boundary");
  vi.setSystemTime(new Date("2026-03-02T16:30:00Z"));
  await notePersonalSkillRead(app, wang, "weekly", "boundary");
  await notePersonalSkillRead(app, wang, "weekly", "today");
  expect(await personalSkillUse(app, wang, "weekly", 1)).toEqual({ runs: 1, lastAt: "2026-03-02T16:30:00.000Z" });
  expect((await personalSkillUse(app, wang, "weekly", 2)).runs).toBe(2);
  expect(JSON.parse((await kv(app, key))!)).toEqual({ days: { "2026-03-02": 1, "2026-03-03": 1 }, runs: ["old", "boundary", "today"], last: "2026-03-02T16:30:00.000Z" });
  await reads(app, wang, "weekly", 25);
  expect(JSON.parse((await kv(app, key))!).runs).toEqual(Array.from({ length: 20 }, (_, i) => `run-${i + 5}`));
  vi.setSystemTime(new Date("2026-03-03T16:00:00Z"));
  expect(await personalSkillUse(app, wang, "weekly", 1)).toEqual({ runs: 0, lastAt: null });
});

it("nominates a frequently read member skill at the threshold even without vectors; never asks the owner", async () => {
  const app = await setup();
  personal(app, wang, "weekly");
  personal(app, lin, "weekly-lin");
  personal(app, OWNER, "owner-weekly");
  await reads(app, wang, "weekly", 4);
  await reads(app, OWNER, "owner-weekly", 6);
  expect(await promoteHints(app)).toEqual([]);
  await reads(app, wang, "weekly", 5);
  const used = { kind: "used", userId: wang, name: "weekly", runs: 5, lastAt: expect.any(String) };
  expect(await promoteHints(app)).toEqual([used]);
  app.config.agents.skillPromote.enabled = false;
  expect(await promoteTick(app)).toEqual([]);
  expect(await listNotifications(app, wang, 50)).toEqual([]);
  expect(await promoteHints(app)).toEqual([used]);
  app.config.agents.skillPromote.enabled = true;
  expect(await promoteTick(app)).toEqual([used]);
  expect(await promoteTick(app)).toEqual([]);
  expect(await promoteHints(app)).toEqual([used]);
  expect(await kv(app, `personal-skill-asked:${wang}/weekly`)).toBeDefined();
  expect(await listNotifications(app, wang, 50)).toMatchObject([{ title: "你的技能「weekly」最近 14 天用了 5 次，要不要提给团队？", urgency: "later", link: "#/agents?tab=skills&mine=weekly" }]);
  expect(await listNotifications(app, "owner")).toEqual([]);
  expect(await listNotifications(app, lin, 50)).toEqual([]);
});

it("groups similar skills across people, but not skills held only by one person", async () => {
  const app = await setup();
  vectors(app);
  personal(app, wang, "weekly-wang");
  personal(app, wang, "weekly-extra");
  expect(await promoteHints(app)).toEqual([]);
  deletePersonalSkill(app, wang, "weekly-extra", "user");
  personal(app, lin, "weekly-lin");
  const hints = await promoteHints(app);
  expect(hints).toMatchObject([{ kind: "alike", skills: [{ userId: wang, name: "weekly-wang" }, { userId: lin, name: "weekly-lin" }], score: expect.any(Number) }]);
  expect(await promoteTick(app)).toEqual(hints);
  expect(await promoteTick(app)).toEqual([]);
  const hash = createHash("sha1").update(`${lin}/weekly-lin|${wang}/weekly-wang`).digest("hex");
  expect(await kv(app, `personal-skill-alike:${hash}`)).toBeDefined();
  expect(await listNotifications(app, "owner")).toMatchObject([{ title: "小林和小王各有一个相近的个人技能", body: expect.stringContaining("小林的「weekly-lin」：按项目整理周报"), urgency: "later", link: "#/settings?tab=members" }]);
  expect((await listNotifications(app, "owner"))[0].body).toContain("小王的「weekly-wang」：按项目整理周报");
  expect(await listNotifications(app, wang, 50)).toEqual([]);
  expect(await listNotifications(app, lin, 50)).toEqual([]);
});

it("connects a chain of similar skills, scores its best pair, and skips mismatched dimensions", async () => {
  const app = await setup();
  await createUser(app, { id: chen, name: "小陈" });
  const byName: Record<string, number[]> = { first: [1, 0], middle: [0.95, 0.31225], last: [0.68, 0.73321], mismatched: [1, 0, 0] };
  vectors(app, { id: "test:chain", async embed(texts) { return texts.map(t => new Float32Array(byName[t.split("：")[0]])); } });
  personal(app, wang, "first");
  personal(app, lin, "middle");
  personal(app, chen, "last");
  personal(app, chen, "mismatched");
  const [hint] = await promoteTick(app);
  expect(hint.kind).toBe("alike");
  if (hint.kind !== "alike") throw new Error("缺少相近技能组");
  expect(hint.skills.map(s => s.name)).toEqual(["first", "middle", "last"]);
  expect(hint.score).toBeCloseTo(0.95);
  expect((await listNotifications(app, "owner"))[0].title).toBe("小陈、小林等 3 人有相近的个人技能");
});

it("offers only the closest enabled team skill the member may see alongside the alike group", async () => {
  const app = await setup();
  const byName: Record<string, number[]> = { mine: [1, 0], others: [1, 0], "team-near": [1, 0.2], "team-far": [1, 0.4], "team-disabled": [1, 0], "team-private": [1, 0.1] };
  vectors(app, { id: "test:team", async embed(texts) { return texts.map(t => new Float32Array(byName[t.split("：")[0]])); } });
  personal(app, wang, "mine");
  personal(app, lin, "others");
  for (const name of ["team-far", "team-near", "team-disabled", "team-private"]) await saveSkill(app, sample(name), "user");
  saveSkillGroups(app, { groups: {}, skills: { "team-disabled": { enabled: false } } });
  await createSpace(app, { id: "demo-space", name: "示例空间" });
  await updateSpace(app, "demo-space", { settings: { skills: ["team-private"] } });
  await addMember(app, "demo-space", lin);
  expect(await promoteTick(app)).toMatchObject([
    { kind: "alike" }, { kind: "team-alike", userId: wang, name: "mine", team: "team-near" }, { kind: "team-alike", userId: lin, name: "others", team: "team-private" },
  ]);
  expect(await promoteTick(app)).toEqual([]);
  expect(await kv(app, `personal-skill-team:${wang}/mine/team-near`)).toBeDefined();
  expect(await listNotifications(app, wang, 50)).toMatchObject([{ title: "团队里已经有和你的技能「mine」相近的「team-near」", urgency: "later", link: "#/agents?tab=skills&mine=mine" }]);
  expect(await listNotifications(app, "owner")).toHaveLength(1);
});

it("excludes shadowed, draft and deleted skills and inactive users from hints and 30-day stats", async () => {
  const app = await setup();
  vectors(app);
  const pending = await createUser(app, { id: chen, name: "小陈", status: "pending" });
  personal(app, OWNER, "owner-only", "生日祝福");
  personal(app, wang, "retained", "整理预算台账");
  for (const [userId, name] of [[wang, "shadowed"], [wang, "draft"], [wang, "deleted"], [lin, "disabled"], [pending.id, "pending"]]) {
    personal(app, userId, name);
    await reads(app, userId, name, 5);
  }
  await reads(app, OWNER, "owner-only", 2);
  vi.useFakeTimers({ toFake: ["Date"] });
  const current = Date.now();
  vi.setSystemTime(current - 32 * 86_400_000);
  await notePersonalSkillRead(app, wang, "retained", "before-window");
  vi.setSystemTime(current);
  await reads(app, wang, "retained", 1);
  await saveSkill(app, sample("shadowed"), "user");
  setPersonalSkillStatus(app, wang, "draft", "draft", "user");
  deletePersonalSkill(app, wang, "deleted", "user");
  await updateUser(app, lin, { disabled: true });
  expect(await promoteHints(app)).toEqual([]);
  expect(await personalSkillStats(app)).toEqual([
    expect.objectContaining({ userId: OWNER, skills: 1, runs30: 2 }), { userId: wang, name: "小王", skills: 1, runs30: 1 },
  ]);
});

it("reuses the existing hashes, adds only missing texts, and stops when skill suggestions are disabled", async () => {
  const app = await setup();
  const fake = fakeEmbedder();
  const embed = vi.fn(fake.embed);
  vectors(app, { ...fake, embed });
  const team = await saveSkill(app, sample("team-weekly"), "user");
  expect(await prepareSkillVectors(app)).toBe(true);
  const text = `${team.name}：${team.description}`;
  expect(embed).toHaveBeenCalledTimes(1);
  const extra = "weekly：整理周报";
  expect([...(await skillTextVectors(app, [text, extra, extra]))!.keys()]).toEqual([text, extra]);
  expect(embed).toHaveBeenCalledTimes(2);
  expect(embed.mock.calls[1][0]).toEqual([extra]);
  const reopened = await testApp(app.home);
  apps.push(reopened);
  reopened.config.embeddings.provider = "local";
  expect([...(await skillTextVectors(reopened, [extra, text]))!.keys()]).toEqual([extra, text]);
  expect(embed).toHaveBeenCalledTimes(2);
  personal(app, wang, "weekly");
  await reads(app, wang, "weekly", 5);
  expect((await promoteHints(app)).map(h => h.kind)).toEqual(["used", "team-alike"]);
  app.config.agents.skillSuggest.enabled = false;
  expect(await skillTextVectors(app, [text, extra])).toBeNull();
  expect((await promoteHints(app)).map(h => h.kind)).toEqual(["used"]);
});

it("sends up to ten new notices in priority order and leaves the rest for the next tick", async () => {
  const app = await setup();
  vectors(app);
  app.config.agents.skillPromote.usedRuns = 1;
  personal(app, lin, "weekly-lin");
  await saveSkill(app, sample("team-weekly"), "user");
  for (let i = 0; i < 10; i++) {
    const name = `weekly-${i}`;
    personal(app, wang, name);
    await reads(app, wang, name, 1);
  }
  const first = await promoteTick(app);
  expect(first.map(h => h.kind)).toEqual(["alike", ...Array(9).fill("used")]);
  const second = await promoteTick(app);
  expect(second.map(h => h.kind)).toEqual(["used", ...Array(9).fill("team-alike")]);
  expect((await promoteTick(app)).map(h => h.kind)).toEqual(["team-alike", "team-alike"]);
  expect(await promoteTick(app)).toEqual([]);
});
