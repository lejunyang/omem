/**
 * Wiki 目录提纲（docs/v2/context/wiki-outline.md）在网页上的样子：栏目的表单、存的时候发什么、走到哪一步怎么说。
 * 服务端在 src/context/wiki/outline/，接口在 src/context/wiki/http/outline.ts。
 */
import { checkModes, fieldKinds, pageFields, sectionMatches as matchesFields, type PageField } from "../../../../../src/context/wiki/outline/field-list.ts";
export { checkModes, fieldKinds, pageFields };
export type Mapping = { field: PageField; heading: string; mode: keyof typeof checkModes };
export const viewLabels = { profiles: "人物与群聊画像", lines: "工作线" };
type SectionView = keyof typeof viewLabels;
export const viewNames = (views?: SectionView[]) => views?.map(view => viewLabels[view]).join("、") ?? "";
export type Section = {
  base?: string; templateFrom?: string; mappings?: Mapping[]; definitions?: boolean; views?: SectionView[];
  id: string; name: string; answers: string; collect: string; skip: string; readers: string[]; when: string;
  kind: string; folder: string; recheck?: number; limits?: { chars?: number }; sample?: string; order?: number; body: string;
};
export type PlannedPage = { slug: string; title: string; who: string; sources: string[] };
export type SamplePage = { section: string; slug: string; title: string; written: boolean };
export type OutlineProgress = {
  step: "drafting" | "failed" | "proposed" | "declined" | "sampling" | "review" | "held";
  runId?: string; proposalId?: string; askId?: string; samples?: SamplePage[];
};
export type Outline = { sections: (Section & { pages: number })[]; problems: { id: string; message: string }[]; progress?: OutlineProgress };
export type OutlineSummary = { count: number; names: string[]; problemCount: number; progress?: OutlineProgress };
export function outlineSummary(o: Outline | OutlineSummary): OutlineSummary {
  if ("count" in o) return o;
  return { count: o.sections.length, names: o.sections.slice(0, 6).map(s => s.name), problemCount: o.problems.length, progress: o.progress };
}
export type OutlineSet = { key: string; name: string; plugin?: string; sections: (Section & { base: string })[] };

export { templateSlots } from "../../../../../src/context/wiki/outline/field-list.ts";
export function sectionMatches(section: Section, query: string, extra: string[] = []) {
  return matchesFields(section, query, [...extra, section.definitions ? "收录数据口径" : "", viewNames(section.views)]);
}
export const OUTLINE_KIND = "wiki-outline";
export const SAMPLES_ASK = "wiki-outline-samples";

// ---- 一个栏目的表单 ---------------------------------------------------------------------------

/** `recheck` 是 null、`chars` 和 `sample` 空着，就是没有这项规定。 */
export type SectionForm = {
  templateFrom: string; templateBase?: string;
  mappings: Mapping[]; definitions: boolean; views: SectionView[];
  name: string; answers: string; collect: string; skip: string; readers: string[]; when: string;
  kind: string; folder: string; recheck: number | null; chars: number | ""; sample: string; body: string;
};
const NEW_BODY = "（开头一两句：这一页的结论）\n\n## 小节名\n\n（这一节写什么）";
export function toForm(s: Section | null): SectionForm {
  return {
    templateFrom: s?.templateFrom ?? "",
    definitions: s?.definitions ?? false, views: [...(s?.views ?? [])],
    mappings: (s?.mappings ?? []).map(m => ({ ...m })),
    name: s?.name ?? "", answers: s?.answers ?? "", collect: s?.collect ?? "", skip: s?.skip ?? "", readers: [...(s?.readers ?? [])], when: s?.when ?? "",
    kind: s?.kind ?? "guide", folder: s?.folder ?? "", recheck: s?.recheck ?? null, chars: s?.limits?.chars ?? "", sample: s?.sample ?? "", body: s?.body ?? NEW_BODY,
  };
}
/** 展开到提供写法的栏目。排除自己和直接或间接沿用自己写法的栏目。 */
function sourceOf(lookup: Map<string, Section>, id: string, editing?: string): Section | undefined {
  const seen = new Set([editing]);
  let s = lookup.get(id);
  while (s && !seen.has(s.id)) {
    if (!s.templateFrom) return s;
    seen.add(s.id);
    const target = s.templateFrom;
    s = lookup.get(target);
  }
}
export function writingSource(sections: Section[], id: string, editing?: string) {
  return sourceOf(new Map(sections.map(s => [s.id, s])), id, editing);
}
export function writingChoices(sections: Section[], editing?: string) {
  const lookup = new Map(sections.map(s => [s.id, s]));
  const available: Section[] = [], followers: string[] = [];
  for (const s of sections) {
    if (s.id === editing) continue;
    if (sourceOf(lookup, s.id, editing)) available.push(s);
    else if (sourceOf(lookup, s.id)) followers.push(s.folder);
  }
  return { available, followers };
}
export function chooseWriting(form: SectionForm, sections: Section[], id: string) {
  const source = writingSource(sections, id);
  if (source) {
    const { kind, body, mappings, chars } = toForm(source);
    Object.assign(form, { kind, body, mappings, chars });
  }
  form.templateFrom = id;
  form.templateBase = sections.find(s => s.id === id)?.base;
}
const writingKeys = new Set(["kind", "body", "mappings", "limits"]);
const cleanFolder = (folder: string) => folder.trim().replace(/^\/+|\/+$/g, "");
function fields(f: SectionForm) {
  return {
    templateFrom: f.templateFrom || null,
    name: f.name.trim(), answers: f.answers.trim(), collect: f.collect.trim(), skip: f.skip.trim(), readers: f.readers, when: f.when.trim(),
    kind: f.kind, folder: cleanFolder(f.folder), body: f.body.trim(),
    definitions: f.definitions, views: f.views.length ? [...f.views] : null,
    mappings: f.mappings.length ? f.mappings.map(m => ({ ...m, heading: m.heading.trim() })) : null,
    recheck: f.recheck, limits: f.chars === "" ? null : { chars: f.chars }, sample: f.sample || null,
  };
}
/** 存的时候只发改过的字段；去掉的规定发 null。`before` 为空是新加一个。 */
export function sectionPatch(f: SectionForm, before: Section | null): Record<string, unknown> {
  const next = fields(f), was: Record<string, unknown> | null = before && fields(toForm(before));
  const changes = Object.fromEntries(Object.entries(next).filter(([k, v]) => !(f.templateFrom && writingKeys.has(k))
    && (was ? JSON.stringify(v) !== JSON.stringify(was[k]) : v !== null && v !== false)));
  if (changes.templateFrom && f.templateBase) return { ...changes, templateBase: f.templateBase };
  return changes;
}
/** 还不能存的原因，一句话；能存就是空的。 */
export function formProblem(f: SectionForm): string {
  const v = fields(f);
  if (!v.name) return "先写栏目名";
  if (!v.answers) return "请写一个用户会问的问题";
  if (!v.when) return "写一下什么时候该看这里";
  if (!v.folder) return "写一下页面放在哪个目录";
  if (!v.body && !v.templateFrom) return "写一下每页分哪几节";
  if (v.mappings) {
    if (v.mappings.some(m => !m.heading || /[#\n\r]/.test(m.heading))) return "小节名填正文里的标题，不带井号";
    if (new Set(v.mappings.map(m => m.heading.normalize("NFKC"))).size !== v.mappings.length) return "同一小节只能对应一个字段";
    if (new Set(v.mappings.map(m => m.field)).size !== v.mappings.length) return "同一字段只能对应一个小节";
  }
  if (f.chars !== "" && (!Number.isInteger(f.chars) || f.chars < 200)) return "字数填 200 以上的整数，不限就空着";
  return "";
}
/** 新栏目的文件名：照目录名来，目录是中文就按序号。`taken` 连写坏的文件也算，免得盖掉它。 */
export function newSectionId(folder: string, taken: string[]): string {
  const base = cleanFolder(folder).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "section";
  for (let n = 1; ; n++) {
    const id = n === 1 ? base : `${base}-${n}`;
    if (!taken.includes(id)) return id;
  }
}

const RECHECK = [{ value: 30, label: "一个月" }, { value: 90, label: "三个月" }, { value: 180, label: "半年" }, { value: 365, label: "一年" }];
export const recheckText = (days: number | null | undefined) => (days ? RECHECK.find((r) => r.value === days)?.label ?? `${days} 天` : "不定期查");
export const recheckOptions = (days: number | null) => [{ value: null as number | null, label: "不定期查" }, ...RECHECK,
  ...(days && !RECHECK.some((r) => r.value === days) ? [{ value: days, label: `${days} 天` }] : [])];

// ---- 改一份提议 -------------------------------------------------------------------------------

export type ProposedSection = Section & { pages: PlannedPage[] };
/** 决定的人手里的一个栏目：去没去掉，表单和页面改成了什么。 */
export type Draft = { from: ProposedSection; off: boolean; form: SectionForm; pages: PlannedPage[] };
export const toDraft = (from: ProposedSection): Draft => ({ from, off: false, form: toForm(from), pages: from.pages.map((p) => ({ ...p })) });

/** 改过的样子。目录换了，打算写的页跟着换。 */
function edited({ from, form, pages }: Draft): ProposedSection {
  const { recheck, limits, sample, mappings, definitions, views, templateFrom, ...rest } = fields(form);
  return {
    id: from.id, ...rest, ...(templateFrom && { templateFrom }), ...(definitions && { definitions }), ...(views && { views }),
    ...(mappings && { mappings }), ...(recheck && { recheck }), ...(limits && { limits }), ...(sample && { sample }),
    pages: pages.map((p) => ({ ...p, title: p.title.trim(), who: p.who.trim(), slug: p.slug.startsWith(`${from.folder}/`) ? `${rest.folder}/${p.slug.slice(from.folder.length + 1)}` : p.slug })),
  };
}
const same = (d: Draft) => JSON.stringify([fields(d.form), d.pages]) === JSON.stringify([fields(toForm(d.from)), d.from.pages]);
/** 改了什么，一句话；没改就是空的。 */
export function changesText(drafts: Draft[]): string {
  const names = (list: Draft[]) => list.map((d) => `“${d.from.name}”`).join("、");
  const off = drafts.filter((d) => d.off), changed = drafts.filter((d) => !d.off && !same(d));
  return [off.length && `去掉${names(off)}`, changed.length && `改了${names(changed)}`].filter(Boolean).join("，");
}
/** 改过的那份哪里还不能交，一句话。 */
export function draftsProblem(drafts: Draft[]): string {
  const active = drafts.filter(d => !d.off);
  const sections = new Map(active.map(d => [d.from.id, edited(d)]));
  for (const d of active) {
    if (d.form.templateFrom && !sourceOf(sections, d.form.templateFrom, d.from.id))
      return `“${d.form.name}”的写法已失效，请恢复来源栏目或改用独立写法`;
    const problem = formProblem(d.form) || (d.pages.some((p) => !p.title.trim() || !p.who.trim()) ? "打算写的页要有标题，也要写谁会来找它" : "");
    if (problem) return `“${d.form.name.trim() || d.from.name}”：${problem}`;
  }
  return "";
}
/** 预览用最新草稿，交回审批时只给来源，不带可能已经过期的写法。 */
export function draftPreview(drafts: Draft[]) {
  const sections = drafts.filter(d => !d.off).map(edited);
  const lookup = new Map(sections.map(s => [s.id, s]));
  return sections.map(s => {
    const source = s.templateFrom && sourceOf(lookup, s.templateFrom, s.id);
    if (!source) return s;
    return { ...s, kind: source.kind, body: source.body, mappings: source.mappings, limits: source.limits };
  });
}
export const draftsChange = (drafts: Draft[]) => ({ sections: drafts.filter(d => !d.off).map(edited).map(s => {
  if (!s.templateFrom) return s;
  const { kind, body, mappings, limits, ...own } = s;
  return own;
}) });

// ---- 走到哪一步 -------------------------------------------------------------------------------

export type StepText = { title: string; hint: string; /** 等着看的人自己动手。 */ yours: boolean };
/** `manage`：能管这个空间，提议和样张由他定。 */
export function stepText(p: OutlineProgress, manage: boolean): StepText {
  const done = p.samples?.filter((s) => s.written).length ?? 0, all = p.samples?.length ?? 0;
  switch (p.step) {
    case "drafting": return { title: "助理正在起草目录提纲", hint: "写好后在这里等人定，也会通知能管理这个空间的人。", yours: false };
    case "failed": return { title: "上次起草没有交出提纲", hint: "原因在运行记录里。可以再试一次，或者换一种方式开始。", yours: false };
    case "proposed": return manage
      ? { title: "目录提纲起草好了，等你定", hint: "在这里核对提议，再决定是否采纳。", yours: true }
      : { title: "目录提纲起草好了，等能管理这个空间的人定", hint: "采纳后才会写入这个空间。", yours: false };
    case "declined": return { title: "上一份提纲没有采纳", hint: "助理不会自己再提。想要的话在下面重新开始。", yours: false };
    case "sampling": return { title: `每个栏目先写一页样张，写好 ${done} / ${all}`, hint: "都写好后会问一句，要不要照这样写其余的页。", yours: false };
    case "review": return p.askId
      ? { title: "样张写好了，等你看过再定", hint: "", yours: true }
      : { title: "样张写好了，等能管理这个空间的人看过再定", hint: "定了照这样写，助理才接着写其余的页。", yours: false };
    case "held": return { title: "样张写好了，其余的页先没写", hint: "接着写的话，助理按提纲规划其余的页。", yours: false };
  }
}
/** 目录里“目录提纲”那一行右边写什么。 */
export function entryNote(o: Outline | OutlineSummary, manage: boolean): { text: string; tone: "" | "warn"; busy?: boolean } {
  const p = o.progress;
  if (p && stepText(p, manage).yours) return { text: p.step === "review" ? "等你看样张" : "等你定", tone: "warn" };
  if (p?.step === "drafting") return { text: "起草中", tone: "", busy: true };
  if (p?.step === "sampling") return { text: "在写样张", tone: "", busy: true };
  if (p?.step === "proposed" || p?.step === "review") return { text: "等人定", tone: "" };
  const count = "count" in o ? o.count : o.sections.length;
  return { text: count ? `${count} 个栏目` : "还没有", tone: "" };
}
