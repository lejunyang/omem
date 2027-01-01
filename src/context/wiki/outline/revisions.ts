/** 调整目录提纲只收明确的增、改、删。沿用单栏目校验，未点名的文件不经过序列化。 */
import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import { planLines } from "../../search/plan/change.ts";
import { contentLists } from "../../../kernel/modules/content-lists.ts";
import { kindList } from "../../../kernel/modules/plugins/catalog/formats.ts";
import { getRun } from "../../../kernel/agent/run/runs.ts";
import type { ProposalCaller } from "../../../kernel/proposals/types.ts";
import { whereText } from "./contents.ts";
import { fieldText } from "./field-list.ts";
import type { OutlineChange, OutlineInput, Section } from "./schema.ts";
import { editableOutline, planSection, sectionBase } from "./sections.ts";

export async function planRevision(app: App, spaceId: string, caller: ProposalCaller, edits: NonNullable<OutlineInput["edits"]>, questions: string[]): Promise<OutlineChange> {
  const run = caller.runId ? await getRun(app, caller.runId) : null;
  const key = run?.input.outlineBase;
  if (run?.kind !== "wiki-plan" || run.spaceId !== spaceId || run.input.outline !== true || typeof key !== "string")
    throw new HttpError(400, "调整已有提纲需要从这个空间的目录提纲发起");
  const { sections, base } = editableOutline(app, spaceId, key);
  if (!sections.length) throw new HttpError(400, "首次起草请交 sections");
  const known = new Map(sections.map(s => [s.id, s]));
  const touched = new Set<string>(), before: Section[] = [], after: OutlineChange["sections"] = [];
  for (const { id, action, patch } of edits) {
    if (touched.has(id)) throw new HttpError(400, `栏目 ${id} 只能改一次`);
    touched.add(id);
    const current = known.get(id);
    if (action === "add" && current) throw new HttpError(400, `已有栏目 ${id}，请用 update`);
    if (action !== "add" && !current) throw new HttpError(400, `没有栏目 ${id}`);
    if (action === "remove" && patch !== undefined) throw new HttpError(400, `删除栏目 ${id} 不要填 patch`);
    if (action !== "remove" && !patch) throw new HttpError(400, `请在 patch 写清栏目 ${id} 的改动`);
    if (current) before.push(current);
    if (action === "remove") known.delete(id);
  }
  for (const { id, action, patch } of edits) {
    if (action === "remove") continue;
    const result = planSection(app, spaceId, id, patch!, [...known.values()]);
    if (sectionBase(result.before) === sectionBase(result.next)) throw new HttpError(400, `栏目 ${id} 没有变化`);
    known.set(id, result.next);
    after.push({ ...result.next, pages: [] });
  }
  return { spaceId, sections: after, questions, revision: { base, before } };
}

/** 一个栏目写了什么，一行一项，给决定的人看。模板正文放在最后。 */
function said(space: string, s: Section): string[] {
  const kinds = contentLists(), rows: [string, string | undefined | false][] = [
    ["栏目叫什么", s.name], ["回答什么", s.answers], ["什么时候看", s.when], ["收什么", s.collect], ["不收什么", s.skip], ["写给谁看", s.readers.join("、")],
    ["写成哪种页面", kindList(space).find(k => k.kind === s.kind)?.label ?? s.kind], ["放在哪个目录", `${s.folder}/`],
    ["多久没核对就复查", !!s.recheck && `${s.recheck} 天`], ["一页最多", !!s.limits?.chars && `${s.limits.chars} 字`], ["照着哪一页写", s.sample], ["排第几", s.order !== undefined && `${s.order}`],
    ...(s.fields ?? []).map((f): [string, string] => [`每页写明${f.name}`, fieldText(f)]),
    ...(s.contents ?? []).map((c): [string, string] => ["打开时另外列出", [kinds.get(c.kind)?.label ?? c.kind, whereText(c, c.where?.under && "选定的目录")].filter(Boolean).join("，")]),
    ...planLines(s.search ?? {}).map((l): [string, string] => [`在这一栏里查时，${l.label}`, l.text]),
  ];
  return [...rows.flatMap(([label, text]) => text ? [`${label}：${text}`] : []), `每页怎么写：\n${s.body}`];
}
/** 新的一栏全写，改过的只写不一样的几项。 */
export const sectionText = (space: string, s: Section) => said(space, s).join("\n");
function changed(space: string, before: Section, after: Section) {
  const was = said(space, before), is = said(space, after);
  return { before: was.filter(l => !is.includes(l)).join("\n") || "（没写）", after: is.filter(l => !was.includes(l)).join("\n") || "（不写了）" };
}

export function revisionRows({ spaceId, sections, revision }: OutlineChange) {
  const before = revision?.before ?? [];
  const changes = sections.map(({ pages: _, ...s }) => {
    const prev = before.find(old => old.id === s.id);
    return prev ? { label: `修改「${prev.name}」${prev.name === s.name ? "" : `为「${s.name}」`}`, id: s.id, ...changed(spaceId, prev, s) }
      : { label: `新增「${s.name}」`, id: s.id, before: null, after: sectionText(spaceId, s) };
  });
  const removed = before.filter(s => !sections.some(t => t.id === s.id));
  return [...changes, ...removed.map(s => ({ label: `删除栏目「${s.name}」`, id: s.id, before: sectionText(spaceId, s), after: null }))];
}
