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
import { checkedSection, editableOutline, patchSection, sectionBase } from "./sections.ts";
import { changedFollowers, resolveWriting } from "./writing.ts";

export async function planRevision(app: App, spaceId: string, caller: ProposalCaller, edits: NonNullable<OutlineInput["edits"]>, questions: string[]): Promise<OutlineChange> {
  const run = caller.runId ? await getRun(app, caller.runId) : null;
  const key = run?.input.outlineBase;
  if (run?.kind !== "wiki-plan" || run.spaceId !== spaceId || run.input.outline !== true || typeof key !== "string")
    throw new HttpError(400, "调整已有提纲需要从这个空间的目录提纲发起");
  const { sections, base } = editableOutline(app, spaceId, key);
  if (!sections.length) throw new HttpError(400, "首次起草请交 sections");
  const known = new Map(sections.map(s => [s.id, s]));
  const touched = new Set<string>(), before: Section[] = [], after: string[] = [];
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
    const result = patchSection(app, spaceId, id, patch!, [...known.values()]);
    known.set(id, result.next);
    after.push(id);
  }
  const resolved = resolveWriting([...known.values()]);
  const byId = new Map(resolved.map(s => [s.id, s]));
  const changes = after.map(id => {
    const next = checkedSection(spaceId, byId.get(id)!);
    if (sectionBase(before.find(s => s.id === id)) === sectionBase(next)) throw new HttpError(400, `栏目 ${id} 没有变化`);
    return { ...next, pages: [] };
  });
  const affected = changedFollowers(sections, resolved, touched).map(s => s.folder);
  return { spaceId, sections: changes, questions, revision: { base, before, ...(affected.length && { affected }) } };
}

/** 一个栏目写了什么，一行一项，给决定的人看。模板正文放在最后。`others`：一起交来的栏目，沿用写法时写得出名字。 */
function said(space: string, s: Section, others: Section[]): string[] {
  const kinds = contentLists(), rows: [string, string | undefined | false][] = [
    ["栏目叫什么", s.name], ["回答什么", s.answers], ["什么时候看", s.when], ["收什么", s.collect], ["不收什么", s.skip], ["写给谁看", s.readers.join("、")],
    ["写法沿用哪一栏", s.templateFrom && `「${others.find(o => o.id === s.templateFrom)?.name ?? s.templateFrom}」`], ["写成哪种页面", kindList(space).find(k => k.kind === s.kind)?.label ?? s.kind], ["放在哪个目录", `${s.folder}/`],
    ["多久没核对就复查", !!s.recheck && `${s.recheck} 天`], ["一页最多", !!s.limits?.chars && `${s.limits.chars} 字`], ["照着哪一页写", s.sample], ["排第几", s.order !== undefined && `${s.order}`],
    ...(s.fields ?? []).map((f): [string, string] => [`每页写明${f.name}`, fieldText(f)]),
    ...(s.contents ?? []).map((c): [string, string] => ["打开时另外列出", [kinds.get(c.kind)?.label ?? c.kind, whereText(c, c.where?.under && "选定的目录")].filter(Boolean).join("，")]),
    ...planLines(s.search ?? {}).map((l): [string, string] => [`在这一栏里查时，${l.label}`, l.text]),
  ];
  return [...rows.flatMap(([label, text]) => text ? [`${label}：${text}`] : []), `每页怎么写：\n${s.body}`];
}
/** 新的一栏全写，改过的只写不一样的几项。 */
export const sectionText = (space: string, s: Section, others: Section[]) => said(space, s, others).join("\n");
function changed(space: string, before: Section, after: Section, others: Section[]) {
  const was = said(space, before, others), is = said(space, after, others);
  return { before: was.filter(l => !is.includes(l)).join("\n") || "（没写）", after: is.filter(l => !was.includes(l)).join("\n") || "（不写了）" };
}

export function revisionRows({ spaceId, sections, revision }: OutlineChange) {
  const before = revision?.before ?? [], all = [...sections, ...before];
  const changes = sections.map(({ pages: _, ...s }) => {
    const prev = before.find(old => old.id === s.id);
    return prev ? { label: `修改「${prev.name}」${prev.name === s.name ? "" : `为「${s.name}」`}`, id: s.id, ...changed(spaceId, prev, s, all) }
      : { label: `新增「${s.name}」`, id: s.id, before: null, after: sectionText(spaceId, s, all) };
  });
  const removed = before.filter(s => !sections.some(t => t.id === s.id));
  const affected = revision?.affected;
  if (affected?.length && changes.length) changes[0].label += `（写法同时应用到 ${affected.join("、")}）`;
  return [...changes, ...removed.map(s => ({ label: `删除栏目「${s.name}」`, id: s.id, before: sectionText(spaceId, s, all), after: null }))];
}
