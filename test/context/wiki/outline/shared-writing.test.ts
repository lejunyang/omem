import "../../../../src/main.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createSpace } from "../../../../src/core/spaces.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { mappingRevision } from "../../../../src/context/wiki/outline/fields.ts";
import { checkSectionWrite, previewSection } from "../../../../src/context/wiki/outline/inspection.ts";
import { checkPlan, writeSection } from "../../../../src/context/wiki/outline/planning.ts";
import { planRevision, revisionRows } from "../../../../src/context/wiki/outline/revisions.ts";
import { outlineSchema } from "../../../../src/context/wiki/outline/schema.ts";
import { deleteSection, editableOutline, listSections, orderSections, readOutline, saveSection, sectionBase,
  sectionsToFollow, writeSections } from "../../../../src/context/wiki/outline/sections.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { decideProposal, submitProposal } from "../../../../src/kernel/proposals/service.ts";
import { chooseWriting, draftPreview, draftsChange, draftsProblem, sectionPatch, toDraft, toForm, writingSource } from "../../../../web/src/modules/wiki/lib/outline.ts";
import { testApp } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const space = "project", userId = "owner", caller = { userId, runId: null };
const a = { name: "排查", answers: "甲项目怎么排查", when: "甲异常", folder: "甲/排查", kind: "howto",
  body: "## 现象", limits: { chars: 800 }, mappings: [{ field: "usage" as const, heading: "现象", mode: "required" as const }],
  definitions: true, views: ["profiles" as const], recheck: 30, readers: ["开发"], collect: "甲的故障", skip: "乙的故障" };
const b = { name: "排查", answers: "乙项目怎么排查", when: "乙异常", folder: "乙/排查", templateFrom: "alpha",
  readers: ["值班人员"], collect: "乙的故障", skip: "甲的故障" };
const get = (id: string) => listSections(app, space).find(s => s.id === id)!;
const file = (id: string) => join(app.libraryDir, space, "sections", id + ".md");
const raw = (id: string) => readFileSync(file(id), "utf8");
const scope = () => ({ app, spaces: [space], readers: [userId] });
beforeEach(async () => {
  app = await testApp();
  await createSpace(app, { id: space, name: "业务手册" });
});
afterEach(() => app.db.close());

it("同名栏目按目录独立收录，写作、检查、预览和修订跟随写法，解除时保留当前内容", async () => {
  const sample = "甲/排查/示例";
  await writePage(app, space, sample, { meta: { title: "甲的样张" }, body: "示例" }, { commit: false });
  const alpha = await saveSection(app, space, "alpha", { ...a, sample }, userId);
  const beta = await saveSection(app, space, "beta", b, userId);
  expect(beta).toMatchObject({ ...b, kind: a.kind, mappings: a.mappings, body: a.body, limits: a.limits });
  for (const k of ["sample", "definitions", "views", "recheck"]) expect(beta).not.toHaveProperty(k);
  expect(get("alpha")).toEqual(alpha);
  const original = raw("beta");
  expect(original).toContain("templateFrom: alpha");
  expect(original).not.toMatch(/kind:|mappings:|limits:|## 现象/);
  const slug = "乙/排查/超时", brief = { slug, section: "beta" };
  const task = await writeSection(app, space, brief);
  expect(task).toContain("乙的故障");
  expect(task).toContain("## 现象");
  expect(task).not.toContain(sample);
  expect(() => checkPlan(app, space, [{ ...brief, kind: "guide", who: "值班", title: "乙超时" }])).toThrow(/howto/);
  const write = (body: string) => writePage(app, space, slug, { meta: { kind: "howto", title: "乙超时", section: "beta" }, body }, { userId });
  await expect(write("缺少标题")).rejects.toThrow(/缺这一节/);
  await write("## 现象\n出现超时。");
  const patch = { kind: "guide", body: "## 操作", mappings: [{ ...a.mappings[0], heading: "操作" }], limits: null };
  const preview = await previewSection(scope(), space, "alpha", patch);
  expect(preview).toMatchObject({ affected: [{ id: "beta" }], rows: [{ slug, fields: [{ state: "missing" }] }] });
  await saveSection(app, space, "alpha", patch, userId, preview.base);
  const newer = get("beta");
  expect(raw("beta")).toBe(original);
  expect(newer).toMatchObject({ ...b, kind: "guide", body: patch.body, mappings: patch.mappings });
  expect(newer.limits).toBeUndefined();
  expect(mappingRevision(newer)).not.toEqual(mappingRevision(beta));
  await expect(saveSection(app, space, "beta", { name: "新名字" }, userId, sectionBase(beta))).rejects.toMatchObject({ status: 409 });
  await expect(saveSection(app, space, "new", { ...b, templateBase: sectionBase(alpha)! }, userId)).rejects.toMatchObject({ status: 409 });
  await expect(deleteSection(app, space, "alpha", userId)).rejects.toThrow(/乙\/排查/);
  const detached = await saveSection(app, space, "beta", { templateFrom: null }, userId, sectionBase(newer));
  expect(detached.templateFrom).toBeUndefined();
  await deleteSection(app, space, "alpha", userId);
  expect(get("beta")).toEqual(detached);
  expect(raw("beta")).toContain("## 操作");
});

it("支持转引、排序、移动，防止缺失、自引、循环、类型不兼容和覆盖源写法", async () => {
  await expect(saveSection(app, space, "beta", b, userId)).rejects.toThrow(/不存在/);
  await expect(saveSection(app, space, "alpha", b, userId)).rejects.toThrow(/自己/);
  const alpha = await saveSection(app, space, "alpha", a, userId);
  await saveSection(app, space, "beta", b, userId);
  await saveSection(app, space, "more", { ...b, folder: "丙/排查", templateFrom: "beta" }, userId);
  await expect(saveSection(app, space, "alpha", { templateFrom: "more" }, userId, sectionBase(alpha))).rejects.toThrow(/循环/);
  await expect(saveSection(app, space, "beta", { body: "改写" }, userId)).rejects.toThrow(/解除引用/);
  await expect(saveSection(app, space, "alpha", { kind: "case" }, userId)).rejects.toThrow(/专用页面/);
  await orderSections(app, space, ["more", "alpha", "beta"], userId);
  expect(get("more").body).toBe(a.body);
  const [move] = await sectionsToFollow(app, space, [{ from: "乙/排查/示例", to: "乙/问题/示例" }], [], ["乙/排查"]);
  expect(move.text).toContain("templateFrom: alpha");
  expect(move.text).not.toContain(a.body);
  writeFileSync(file("beta"), raw("beta").replace("templateFrom: alpha", "templateFrom: more"));
  expect(readOutline(app, space).problems.map(p => p.id).sort()).toEqual(["beta", "more"]);
  expect(get("alpha").kind).toBe(a.kind);
  await expect(checkSectionWrite(app, space, "乙/排查/示例", "guide", "beta", "旧稿")).rejects.toThrow(/循环/);
});

it("首份提议和后续调整支持先引用再声明，删除和解除可同批办理", async () => {
  await writePage(app, space, "old", { meta: { title: "旧页" }, body: "旧内容" }, { commit: false });
  const input = { space, sections: [{ ...b, id: "beta" }, { ...a, id: "alpha" }] };
  for (const wrong of [{ ...b, kind: "guide" }, { ...b, body: "副本" }, { ...b, templateFrom: undefined }])
    expect(outlineSchema.safeParse({ ...input, sections: [{ ...wrong, id: "beta" }] }).success).toBe(false);
  const p = await submitProposal(app, caller, { kind: "wiki-outline", input });
  await decideProposal(app, caller, p.ref, { action: "adopt", version: p.version });
  expect(get("beta")).toMatchObject({ ...b, body: a.body, kind: a.kind });
  const job = await createRun(app, { kind: "wiki-plan", title: "调整提纲", spaceId: space, userId,
    input: { outline: true, outlineBase: editableOutline(app, space).base } });
  const actor = { userId, runId: job.id };
  const remove = { action: "remove" as const, id: "alpha" };
  await expect(planRevision(app, space, actor, [remove], [])).rejects.toThrow(/来源栏目/);
  const changed = await planRevision(app, space, actor, [{ action: "update", id: "alpha", patch: { body: "新写法" } }], []);
  expect(revisionRows(changed)[0].label).toContain("乙/排查");
  const next = await planRevision(app, space, actor, [remove, { action: "update", id: "beta", patch: { templateFrom: "gamma" } },
    { action: "add", id: "gamma", patch: { ...a, body: "新写法" } }], []);
  await writeSections(app, space, next.sections.map(({ pages, ...s }) => s), userId, "调整", ["alpha"]);
  expect(get("beta")).toMatchObject({ templateFrom: "gamma", body: "新写法" });
});

it("批量导入缺少独立写法或引用的栏目时整批保留原稿", async () => {
  const alpha = await saveSection(app, space, "alpha", a, userId);
  const original = raw("alpha");
  await expect(writeSections(app, space, [{ ...alpha, name: "新名称" }, { ...alpha, id: "another", body: " " }],
    userId, "批量调整")).rejects.toThrow(/another.*body/);
  expect(raw("alpha")).toEqual(original);
  expect(listSections(app, space)).toEqual([alpha]);
});

it("网页改写法只发来源与修订，审批改了源稿同步预览，误删会提示", async () => {
  const alpha = await saveSection(app, space, "alpha", a, userId);
  const beta = await saveSection(app, space, "beta", b, userId);
  const source = { ...alpha, base: sectionBase(alpha)! };
  const form = toForm(null);
  chooseWriting(form, [source], "alpha");
  expect(sectionPatch(form, null)).toMatchObject({ templateFrom: "alpha", templateBase: source.base });
  expect(sectionPatch(form, null)).not.toHaveProperty("body");
  expect(form.definitions).toBe(false);
  expect(form.views).toEqual([]);
  expect(writingSource([alpha, beta], "beta", "alpha")).toBeUndefined();
  const drafts = [alpha, beta].map(s => toDraft({ ...s, pages: [] }));
  drafts[0].form.body = "新写法";
  expect(draftPreview(drafts)[1].body).toBe("新写法");
  expect(draftsChange(drafts).sections[1]).not.toHaveProperty("body");
  drafts[0].off = true;
  expect(draftsProblem(drafts)).toContain("失效");
  chooseWriting(drafts[1].form, [source], "");
  expect(sectionPatch(drafts[1].form, beta)).toEqual({ templateFrom: null });
});
