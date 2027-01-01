import { expect, it } from "vitest";
import { changesText, contentText, draftsChange, draftsProblem, entryNote, fieldChanges, formProblem, newSectionId, recheckOptions, searchText, sectionMatches, sectionPatch, stepText, toDraft, toForm,
  type Outline, type ProposedSection } from "../../../../web/src/modules/wiki/lib/outline.ts";

const section: ProposedSection = { id: "cases", name: "排查案例", answers: "先查什么", collect: "处理完的问题", skip: "", readers: ["客服"], when: "报错、不生效", kind: "case", folder: "cases",
  recheck: 45, limits: { chars: 2500 }, body: "## 现象", pages: [{ slug: "cases/refund", title: "退款没到账", who: "客服想知道多久到账", sources: ["src:s1#L1-L2"] }, { slug: "cases/coupon", title: "券用不了", who: "客服想知道为什么", sources: [] }] };

it("改栏目只发改过的字段，去掉的规定发 null；新加的不发空着的规定", () => {
  expect(sectionPatch(toForm(section), section)).toEqual({});
  expect(sectionPatch({ ...toForm(section), name: " 案例 ", recheck: null, chars: "", readers: ["客服", "研发"] }, section)).toEqual({ name: "案例", readers: ["客服", "研发"], recheck: null, limits: null });
  const fresh = { ...toForm(null), name: "规则", answers: "能不能退", when: "能不能", folder: "/rules/" };
  expect(formProblem(fresh)).toBe("");
  expect(sectionPatch(fresh, null)).toMatchObject({ name: "规则", kind: "guide", folder: "rules" });
  expect(sectionPatch(fresh, null)).not.toHaveProperty("sample");
  expect(sectionPatch(fresh, null)).not.toHaveProperty("fields");
  const field = { name: "生效日期", type: "date" as const, check: "evidence" as const };
  const typed = { ...section, fields: [field] };
  const edited = toForm(typed);
  expect(sectionPatch(edited, typed)).toEqual({});
  edited.fields[0].heading = " 什么时候生效 ";
  expect(sectionPatch(edited, typed)).toEqual({ fields: [{ ...field, heading: "什么时候生效" }] });
  // 小节名和字段同名时不另写。
  edited.fields[0].heading = "生效日期";
  expect(sectionPatch(edited, typed)).toEqual({});
  const [row] = edited.fields;
  expect(formProblem({ ...edited, fields: [row, { ...row, heading: "另一节" }] })).toContain("同名");
  expect(formProblem({ ...edited, fields: [row, { ...row, name: "截止", heading: "生效日期" }] })).toContain("同一个小节");
  expect(formProblem({ ...edited, fields: [{ ...row, name: "状态", type: "choice" }] })).toContain("“状态”要写有哪些选项");
  const choice = { ...row, name: "状态", type: "choice" as const, options: ["生效", "作废"], check: "hint" as const, heading: "" };
  expect(fieldChanges(typed.fields, { ...edited, fields: [choice] })).toEqual(["不再要求写生效日期", "加上状态：生效 / 作废，缺项时提示"]);
  // 换成别的类型，选项不跟着存下去。
  expect(sectionPatch({ ...edited, fields: [{ ...choice, type: "text" }] }, typed)).toEqual({ fields: [{ name: "状态", type: "text", check: "hint" }] });
  expect(sectionPatch({ ...edited, fields: [] }, typed)).toEqual({ fields: null });
  expect(formProblem({ ...fresh, folder: " / " })).toContain("目录");
  expect(formProblem({ ...fresh, chars: 20 })).toContain("200");
  // 不是现成档位的天数也留着。
  expect(recheckOptions(45).at(-1)).toEqual({ value: 45, label: "45 天" });
});

it("现查的内容一类一行：条件空着就不写，全去掉发 null，提议原样保留", () => {
  const labels = [{ kind: "definitions", label: "口径" }, { kind: "items", label: "事项" }];
  const form = toForm(null);
  expect(sectionPatch(form, null)).not.toHaveProperty("contents");
  const blank = { title: [], status: "", days: 0, under: "" };
  form.contents.push({ kind: "definitions", ...blank }, { kind: "items", ...blank, title: ["退款"], status: "进行中", days: 30 });
  const contents = [{ kind: "definitions" }, { kind: "items", where: { title: "退款", status: "进行中", days: 30 } }];
  expect(sectionPatch(form, null)).toMatchObject({ contents });
  expect(contents.map(c => contentText(c, labels))).toEqual(["口径", "事项（标题含“退款”，进行中，30 天内改过）"]);
  // 名字还没取到时先写编号。
  expect(contentText(contents[0], [])).toBe("definitions");

  const placed: ProposedSection = { ...section, contents: [...contents, { kind: "sources", where: { under: "fs:项目甲/制度", title: ["退款", "退货"] } }] };
  expect(sectionMatches(placed, "口径", labels)).toBe(true);
  expect(sectionMatches(section, "口径", labels)).toBe(false);
  const draft = toDraft(placed), plain = toDraft({ ...section, id: "rules", name: "规则" });
  expect(draftsChange([draft]).sections).toEqual([placed]);
  expect(sectionPatch(draft.form, placed)).toEqual({});
  draft.form.contents.pop();
  expect(sectionPatch(draft.form, placed)).toEqual({ contents });
  draft.form.contents = [];
  expect(sectionPatch(draft.form, placed)).toEqual({ contents: null });
  expect(draftsChange([draft]).sections).toEqual([section]);
  plain.form.contents.push({ kind: "lines", ...blank });
  expect(changesText([draft, plain])).toBe("改了“排查案例”、“规则”");
  expect(placed.contents).toHaveLength(3);
});

it("怎么查只存和平时不一样的，页面上不列的找法和重排原样留着", () => {
  const labels = [{ name: "definitions", label: "口径" }, { name: "chat", label: "聊天" }, { name: "web", label: "网页" }];
  const search = { kinds: { definitions: { weight: 2 }, chat: { days: 30, halfLife: 90 }, web: false as const }, rerank: 20 };
  const saved = { ...section, search }, form = toForm(saved);
  expect(sectionPatch(form, saved)).toEqual({});
  expect(searchText(search, labels)).toBe("口径算 2 份；聊天只看最近 30 天，旧的往后排（90 天）；网页不查；找法或重排另外写过");
  // 加了一类、还什么都没选的不算改。
  form.search.kinds = { ...form.search.kinds, memory: {} };
  expect(sectionPatch(form, saved)).toEqual({});
  form.search.kinds = { definitions: { weight: 1.5 } };
  expect(sectionPatch(form, saved)).toEqual({ search: { rerank: 20, kinds: { definitions: { weight: 1.5 } } } });
  expect(saved.search.kinds.definitions.weight).toBe(2);
  form.search = {};
  expect(sectionPatch(form, saved)).toEqual({ search: null });
  expect(sectionPatch(toForm(null), null)).not.toHaveProperty("search");
  const draft = toDraft({ ...saved, pages: section.pages });
  expect(draftsChange([draft]).sections).toEqual([saved]);
});

it("新栏目的文件名照目录来，不和现有的、写坏的撞上", () => {
  expect(newSectionId("guides/Set Up", [])).toBe("guides-set-up");
  expect(newSectionId("cases", ["cases", "cases-2"])).toBe("cases-3");
  expect(newSectionId("规则", ["section"])).toBe("section-2");
});

it("改一份提议：没动过就没有改动；去掉的不交，换了目录的页跟着换", () => {
  const drafts = [toDraft(section), toDraft({ ...section, id: "rules", name: "规则", folder: "rules", pages: [] })];
  expect(changesText(drafts)).toBe("");
  drafts[1].off = true;
  drafts[0].form.folder = "faq";
  drafts[0].pages.pop();
  expect(changesText(drafts)).toBe("去掉“规则”，改了“排查案例”");
  expect(draftsProblem(drafts)).toBe("");
  expect(draftsChange(drafts)).toEqual({ sections: [{ ...section, folder: "faq", pages: [{ ...section.pages[0], slug: "faq/refund" }] }] });
  drafts[0].pages[0].title = " ";
  expect(draftsProblem(drafts)).toMatch(/^“排查案例”：.*标题/);
  drafts[0].form.name = "";
  expect(draftsProblem(drafts)).toBe("“排查案例”：先写栏目名");
});

it("每一步都说清谁来动手；目录里只在等本人时标出来", () => {
  const o = (progress: Outline["progress"], sections = 0): Outline => ({ sections: Array.from({ length: sections }, () => ({ ...section, pages: 0 })), problems: [], progress });
  const samples = [{ section: "案例", slug: "cases/a", title: "甲", written: true }, { section: "规则", slug: "rules/a", title: "乙", written: false }];
  expect(stepText({ step: "sampling", samples }, true).title).toContain("1 / 2");
  expect(entryNote(o({ step: "proposed", proposalId: "p" }), true)).toEqual({ text: "等你定", tone: "warn" });
  expect(entryNote(o({ step: "proposed" }), false)).toEqual({ text: "等人定", tone: "" });
  expect(entryNote(o({ step: "review", askId: "a", samples }, 2), true)).toEqual({ text: "等你看样张", tone: "warn" });
  expect(entryNote(o({ step: "review", samples }, 2), false).tone).toBe("");
  expect(entryNote(o({ step: "drafting" }), true)).toMatchObject({ text: "起草中", busy: true });
  expect(entryNote(o(undefined), true).text).toBe("还没有");
  expect(entryNote(o({ step: "held", samples }, 5), true).text).toBe("5 个栏目");
});
