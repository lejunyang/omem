import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import YAML from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { testApp as openTestApp } from "../../../helpers.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { findAnswer, saveAnswer } from "../../../../src/kernel/agent/answer/files.ts";
import { packChoices, packPlugin } from "../../../../src/kernel/modules/plugins/pack.ts";
import { installPlugin, removeInstalled } from "../../../../src/kernel/modules/plugins/install.ts";
import { describePlugin, forgetPlugin, getPlugin, reloadPlugin, setPluginEnabled } from "../../../../src/kernel/modules/plugins/registry.ts";
import { listRules } from "../../../../src/loops/rules/store.ts";
import { addTemplateSections, applyOutlineSet, outlineSets } from "../../../../src/context/wiki/outline/templates.ts";
import { listSections, saveSection, sectionBase } from "../../../../src/context/wiki/outline/sections.ts";

const ids = new Set<string>();
const apps: Awaited<ReturnType<typeof openTestApp>>[] = [];
async function testApp() { const app = await openTestApp(); apps.push(app); return app; }
afterEach(() => {
  for (const id of ids) forgetPlugin(id); ids.clear();
  for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});

const audience = (name: string, body = "先说结论。") => `---\nname: ${name}\nplain: 2\n---\n\n${body}\n`;
const template = (name: string) => `---\nname: ${name}\nfirst: 现在怎么样\n---\n\n按周报的顺序写。\n`;
const section = (name: string) => `---\nname: ${name}\nanswers: 出了问题先查什么\nwhen: 报错时\nfolder: cases\n---\n\n## 现象\n`;

/** 一个放在接收方机器上、还没装的场景包目录。 */
function source(app: Awaited<ReturnType<typeof testApp>>, id: string, files: Record<string, string>) {
  const dir = join(app.home, "incoming", id);
  for (const [file, raw] of Object.entries({ "plugin.yaml": `id: ${id}\nname: 示例场景\n`, ...files })) {
    mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), raw);
  }
  return dir;
}
async function install(app: Awaited<ReturnType<typeof testApp>>, dir: string) {
  const result = await installPlugin(app, dir); ids.add(result.id);
  await reloadPlugin(app, result.id);
  return result;
}
const library = (app: Awaited<ReturnType<typeof testApp>>, file: string) => join(app.libraryDir, "_answers", file);
const card = (id: string) => describePlugin(getPlugin(id));
const setNames = () => outlineSets().map(set => set.name);

const FILES = {
  "answers/audiences/sales.md": audience("销售"),
  "answers/templates/weekly.md": template("周报"),
  "outlines/客服/cases.md": section("排查案例"),
};

describe("场景包带回答方式和提纲", () => {
  it("装上：两种回答方式进知识库，提纲多一套可选的，不改已有空间", async () => {
    const app = await testApp();
    await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
    expect(setNames()).not.toContain("客服");
    const result = await install(app, source(app, "answerpack", FILES));
    expect(result.warnings ?? []).toEqual([]);
    expect(findAnswer(app, "audiences", "sales")).toMatchObject({ name: "销售", origin: "own" });
    expect(findAnswer(app, "templates", "weekly")).toMatchObject({ name: "周报", origin: "own" });
    expect((await card("answerpack")).answers).toEqual([
      { kind: "audiences", id: "sales", status: "added", builtin: false, error: null },
      { kind: "templates", id: "weekly", status: "added", builtin: false, error: null },
    ]);
    expect((await card("answerpack")).outlines).toEqual([{ name: "客服", errors: [] }]);
    expect(setNames()).toContain("客服");
    expect(listSections(app, "project-a")).toEqual([]);
    expect((await applyOutlineSet(app, "project-a", "客服", "owner")).map(s => s.name)).toEqual(["排查案例"]);
  });

  it("规则按包里自带的模板写：第一次装上就建得出来", async () => {
    const app = await testApp();
    const rule = YAML.stringify({ name: "有新消息就看", description: "项目 A 有新消息时看一遍", judge: "ai", actions: [{ type: "agent", spec: "assistant", task: "看一遍新消息。", template: "weekly" }] });
    const result = await install(app, source(app, "rulepack", { ...FILES, "plugin.yaml": "id: rulepack\nname: 示例场景\nrules: [weekly]\n", "rules/weekly.yaml": rule }));
    expect(result.warnings ?? []).toEqual([]);
    expect((await card("rulepack")).rules).toMatchObject([{ file: "weekly", error: null }]);
    expect((await listRules(app)).map(r => r.actions[0])).toMatchObject([{ template: "weekly" }]);
  });

  it("同名的已有文件保留自己的；和内置套名相同的提纲另起名字", async () => {
    const app = await testApp();
    saveAnswer(app, "audiences", "sales", { name: "我的销售", plain: 3, body: "我的写法。" });
    const mine = readFileSync(library(app, "audiences/sales.md"), "utf8");
    await install(app, source(app, "keptpack", { ...FILES, "answers/templates/alert.md": template("团队报警"), "outlines/团队项目/cases.md": section("团队案例") }));
    expect(readFileSync(library(app, "audiences/sales.md"), "utf8")).toBe(mine);
    expect((await card("keptpack")).answers).toContainEqual({ kind: "audiences", id: "sales", status: "kept", builtin: false, error: null });
    // 和内置同名的写进知识库，盖过内置的；删掉就回到内置。
    expect((await card("keptpack")).answers).toContainEqual({ kind: "templates", id: "alert", status: "added", builtin: true, error: null });
    expect(findAnswer(app, "templates", "alert")).toMatchObject({ name: "团队报警", origin: "edited" });
    expect(outlineSets().find(s => s.name === "团队项目")!.sections.map(s => s.id)).toContain("systems");
    expect(outlineSets().find(s => s.name === "团队项目（keptpack）")!.sections.map(s => s.name)).toEqual(["团队案例"]);
  });

  it("停用时提纲不在可选项里；卸载拿掉没改过的回答方式，改过的和已套用的栏目不动", async () => {
    const app = await testApp();
    await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
    const dir = source(app, "gonepack", { ...FILES, "answers/audiences/ops.md": audience("值班") });
    saveAnswer(app, "templates", "weekly", { name: "我的周报", first: "进展", body: "我的写法。" });
    await install(app, dir);
    await applyOutlineSet(app, "project-a", "客服", "owner");
    saveAnswer(app, "audiences", "ops", { name: "值班改过", plain: 1, body: "改过了。" });
    await setPluginEnabled(app, "gonepack", false);
    expect(setNames()).not.toContain("客服");
    await setPluginEnabled(app, "gonepack", true);
    forgetPlugin("gonepack"); await removeInstalled(app, "gonepack");
    expect(setNames()).not.toContain("客服");
    expect(findAnswer(app, "audiences", "sales")).toBeNull();
    expect(findAnswer(app, "audiences", "ops")).toMatchObject({ name: "值班改过" });
    expect(findAnswer(app, "templates", "weekly")).toMatchObject({ name: "我的周报" });
    expect(listSections(app, "project-a").map(s => s.name)).toEqual(["排查案例"]);
    // 再装一次照新装的来。
    await install(app, dir);
    expect(findAnswer(app, "audiences", "sales")).toMatchObject({ name: "销售" });
  });

  it("可向已有提纲组合添加内置与插件栏目，确认前停用时整批不写", async () => {
    const app = await testApp();
    await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
    const bundle = await install(app, join(process.cwd(), "examples", "plugins", "wikisupport"));
    expect(bundle.warnings ?? []).toEqual([]);
    await saveSection(app, "project-a", "existing", { name: "原有说明", folder: "old", answers: "怎么用", when: "第一次用", body: "说明" }, "owner");
    const picks = [["/团队项目", "analysis"], ["wikisupport/值班协作", "support"], ["wikisupport/值班协作", "alerts"]].map(([key, id]) => {
      const set = outlineSets().find(s => s.key === key)!;
      return { key, id, base: sectionBase(set.sections.find(s => s.id === id))! };
    });
    await setPluginEnabled(app, "wikisupport", false);
    await expect(addTemplateSections(app, "project-a", picks, "owner")).rejects.toThrow("模板已经变化");
    expect(listSections(app, "project-a").map(s => s.id)).toEqual(["existing"]);
    await setPluginEnabled(app, "wikisupport", true);
    await addTemplateSections(app, "project-a", picks, "owner");
    await setPluginEnabled(app, "wikisupport", false);
    expect(listSections(app, "project-a").map(s => s.id)).toEqual(["existing", "analysis", "support", "alerts"]);
  });

  it("自己删掉的回答方式，重载不再补回来", async () => {
    const app = await testApp();
    await install(app, source(app, "oncepack", FILES));
    rmSync(library(app, "audiences/sales.md"));
    await reloadPlugin(app, "oncepack");
    expect(existsSync(library(app, "audiences/sales.md"))).toBe(false);
    expect((await card("oncepack")).answers[0]).toMatchObject({ id: "sales", status: "deleted" });
  });

  it("格式不对的文件在安装结果和插件详情里报出来，不写入、不列为可选", async () => {
    const app = await testApp();
    const large = Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`outlines/大项目/s${i}.md`, section(`栏目${i}`).replace("folder: cases", `folder: cat-${i}`)]));
    const result = await install(app, source(app, "badpack", {
      "answers/audiences/broken.md": "---\nname: 缺字段\n---\n正文\n",
      "answers/templates/Bad_Name.md": template("名字不对"),
      "answers/audiences/fine.md": audience("好的"),
      "outlines/坏的/cases.md": "---\nname: 只有名字\n---\n",
      ...large,
    }));
    expect(result.warnings).toHaveLength(3);
    expect(result.warnings!.join("\n")).toMatch(/answers\/audiences\/broken\.md.*格式不对/);
    expect(result.warnings!.join("\n")).toMatch(/Bad_Name/);
    expect(result.warnings!.join("\n")).toMatch(/outlines\/坏的\/cases\.md/);
    expect(existsSync(library(app, "audiences/broken.md"))).toBe(false);
    expect(existsSync(library(app, "templates/Bad_Name.md"))).toBe(false);
    expect(findAnswer(app, "audiences", "fine")).not.toBeNull();
    expect((await card("badpack")).answers.find(a => a.id === "broken")).toMatchObject({ status: "failed", error: expect.stringContaining("格式不对") });
    expect((await card("badpack")).outlines.map(o => o.errors.length).sort()).toEqual([0, 1]);
    expect(setNames()).not.toContain("坏的");
    expect(outlineSets().find(s => s.name === "大项目")!.sections).toHaveLength(13);
  });

  it("导出时勾选回答方式和空间的提纲，样张不带走；装到别处能用", async () => {
    const app = await testApp();
    await createSpace(app, { id: "project-a", name: "项目 A/客服", kind: "project" });
    await createSpace(app, { id: "empty", name: "空项目", kind: "project" });
    saveAnswer(app, "audiences", "sales", { name: "销售", plain: 2, body: "先说结论。" });
    saveAnswer(app, "templates", "alert", { name: "团队报警", first: "影响谁", body: "改过的内置。" });
    await saveSection(app, "project-a", "cases", { name: "排查案例", answers: "先查什么", when: "报错时", folder: "cases", body: "## 现象" }, "owner");
    writeFileSync(join(app.libraryDir, "project-a/sections/cases.md"), section("排查案例").replace("folder: cases", "folder: cases\nsample: cases/private-sample"));
    const choices = await packChoices(app);
    expect(choices.answers.map(c => c.id)).toEqual(["audiences/sales", "templates/alert"]);
    expect(choices.outlines).toEqual([{ id: "project-a", name: "项目 A/客服" }]);
    const packed = await packPlugin(app, { id: "outpack", name: "示例场景", answers: ["audiences/sales", "templates/alert"], outlines: ["project-a"] });
    expect(readFileSync(join(packed.dir, "answers/audiences/sales.md"), "utf8")).toBe(readFileSync(library(app, "audiences/sales.md"), "utf8"));
    const out = readFileSync(join(packed.dir, "outlines/项目 A-客服/cases.md"), "utf8");
    expect(out).toContain("name: 排查案例");
    expect(out).not.toContain("private-sample");
    expect(YAML.parse(readFileSync(join(packed.dir, "plugin.yaml"), "utf8")).id).toBe("outpack");
    const receiver = await testApp();
    await install(receiver, packed.dir);
    expect(findAnswer(receiver, "templates", "alert")).toMatchObject({ name: "团队报警" });
    expect(setNames()).toContain("项目 A-客服");
  });

  it("没改过的内置、没有提纲的空间和个人空间不能勾", async () => {
    const app = await testApp();
    await createSpace(app, { id: "empty", name: "空项目", kind: "project" });
    const base = { id: "nopack", name: "示例" };
    await expect(() => packPlugin(app, { ...base, answers: ["audiences/dev"] })).rejects.toThrow(/没有改过/);
    await expect(() => packPlugin(app, { ...base, outlines: ["empty"] })).rejects.toThrow(/还没有目录提纲/);
    await expect(() => packPlugin(app, { ...base, outlines: ["personal"] })).rejects.toThrow(/个人空间不能打包/);
    expect(existsSync(join(app.home, "plugins-out/nopack"))).toBe(false);
  });
});
