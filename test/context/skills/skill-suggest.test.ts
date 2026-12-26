import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { prepareRun } from "../../../src/kernel/agent/run/runner.ts";
import { prepareSkillVectors, skillBlock, skillSuggestReady, suggestSkills } from "../../../src/context/skills/skill-suggest.ts";
import { saveSkill } from "../../../src/kernel/agent/prompt/specs.ts";
import { revokeToolToken } from "../../../src/agents/tools.ts";
import { setEmbedderForTests } from "../../../src/context/search/vectors/embeddings.ts";
import { fakeEmbedder, testApp } from "../../helpers.ts";

type TestApp = Awaited<ReturnType<typeof testApp>>;
const apps: TestApp[] = [];
async function setup() {
  const app = await testApp();
  apps.push(app);
  app.baseUrl = "http://127.0.0.1:1";
  await saveSkill(app, { name: "refund-checklist", description: "改退款金额之前逐项核对满减分摊和部分退款的清单", body: "1. 核对分摊。" }, "user");
  await saveSkill(app, { name: "weekly-report", description: "按本周的事项和提交写周报初稿", body: "1. 列事项。" }, "user");
  await saveSkill(app, { name: "birthday-card", description: "给同事写生日祝福卡片", body: "1. 写祝福。" }, "user");
  return app;
}
const system = async (app: TestApp, role: "assistant" | "summarizer") => {
  const prep = await prepareRun(app, { actor: { role }, spaceId: "personal", runId: null });
  await revokeToolToken(prep.token);
  return prep;
};
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); setEmbedderForTests(null); });

describe("skills in a run's instructions", () => {
  it("describes every skill to the main assistant without vectors, with the way to read one said once", async () => {
    const app = await setup();
    expect(await skillSuggestReady(app)).toBe(false);
    const prep = await system(app, "assistant");
    expect(prep.skillSuggest).toBeNull();
    expect(prep.system).toContain("- refund-checklist：改退款金额之前逐项核对满减分摊和部分退款的清单\n");
    expect(prep.system).toContain("- birthday-card：给同事写生日祝福卡片");
    // No file path on every line: the section says how to read one.
    expect(prep.system).not.toContain("SKILL.md");
    expect(prep.system).toContain("## 可用技能（做对应的事之前先读全文并照做）");
  }, 30000);

  it("lists skills by name once every skill has a vector, and suggests the close ones per message", async () => {
    const app = await setup();
    app.config.embeddings.provider = "local";
    setEmbedderForTests(fakeEmbedder());
    expect(await prepareSkillVectors(app)).toBe(true);
    expect(existsSync(join(app.home, "cache", "skill-vectors.json"))).toBe(true);
    expect(await skillSuggestReady(app)).toBe(true);

    const prep = await system(app, "assistant");
    expect(prep.skillSuggest).toMatchObject({ sourceSpace: "personal", told: [] });
    expect(prep.system).toMatch(/- 其他技能：.*birthday-card.*refund-checklist.*weekly-report/);
    expect(prep.system).not.toContain("给同事写生日祝福卡片");
    expect(prep.system).toContain("说明会自动附在那条消息后面");

    const hits = await suggestSkills(app, { text: "改退款金额之前要核对满减分摊吗", sourceSpace: "personal" });
    expect(hits.map((h) => h.name)).toEqual(["refund-checklist"]);
    expect(skillBlock(hits)).toContain("- refund-checklist：改退款金额之前逐项核对满减分摊和部分退款的清单");
    // Nothing close, or already described to this session: nothing is added.
    expect(await suggestSkills(app, { text: "今天天气怎么样", sourceSpace: "personal" })).toEqual([]);
    expect(await suggestSkills(app, { text: "改退款金额之前要核对满减分摊吗", sourceSpace: "personal", exclude: new Set(["refund-checklist"]) })).toEqual([]);
    expect(skillBlock([])).toBe("");

    // A new skill has no vector yet: runs get descriptions again until it does.
    await saveSkill(app, { name: "oncall-notes", description: "值班时记录报警和处理经过", body: "1. 记时间。" }, "user");
    expect(await skillSuggestReady(app)).toBe(false);
    expect(await prepareSkillVectors(app)).toBe(true);
    expect(await skillSuggestReady(app)).toBe(true);

    // A long description is cut in the suggestion: the whole text is one read_skill away.
    expect(skillBlock([{ name: "long-one", description: "很".repeat(200), score: 0.9 }])).toContain(`- long-one：${"很".repeat(120)}…`);

    // With dozens of skills one is always the least far: a suggestion must also stand out from the rest.
    for (let i = 10; i < 45; i++) await saveSkill(app, { name: `filing-${i}`, description: `整理资料归档的通用做法 ${i}`, body: "1. 归档。" }, "user");
    expect(await prepareSkillVectors(app)).toBe(true);
    app.config.agents.skillSuggest.threshold = 0.3;
    let trace: { n: number; top: { name: string; z: number; suggested: boolean }[] } | undefined;
    expect(await suggestSkills(app, { text: "整理资料归档的通用做法", sourceSpace: "personal", trace: (t) => (trace = t) })).toEqual([]);
    expect(trace).toMatchObject({ n: 39 });
    expect(trace!.top.every((t) => !t.suggested && t.z < 3.5)).toBe(true);
    // …and the one that does is still found among them.
    const found = await suggestSkills(app, { text: "改退款金额之前要核对满减分摊吗", sourceSpace: "personal", trace: (t) => (trace = t) });
    expect(found.map((h) => h.name)).toEqual(["refund-checklist"]);
    expect(trace!.top[0]).toMatchObject({ name: "refund-checklist", suggested: true });
    app.config.agents.skillSuggest.threshold = 0.55;

    app.config.agents.skillSuggest.enabled = false;
    expect(await skillSuggestReady(app)).toBe(false);
    expect(await suggestSkills(app, { text: "改退款金额之前要核对满减分摊吗", sourceSpace: "personal" })).toEqual([]);
  }, 30000);
});
