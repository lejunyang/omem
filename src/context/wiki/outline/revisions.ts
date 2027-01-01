/** 调整目录提纲只收明确的增、改、删。沿用单栏目校验，未点名的文件不经过序列化。 */
import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import { getRun } from "../../../kernel/agent/run/runs.ts";
import type { ProposalCaller } from "../../../kernel/proposals/types.ts";
import type { OutlineChange, OutlineInput, Section } from "./schema.ts";
import { changedFollowers, resolveWriting } from "./writing.ts";
import { checkedSection, editableOutline, patchSection, sectionBase, serializeSection } from "./sections.ts";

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

export function revisionRows({ sections, revision }: OutlineChange) {
  const before = revision?.before ?? [];
  const changes = sections.map(({ pages: _, ...s }) => {
    const prev = before.find(old => old.id === s.id);
    return { label: prev ? `修改「${prev.name}」${prev.name === s.name ? "" : `为「${s.name}」`}` : `新增「${s.name}」`,
      id: s.id, before: prev ? serializeSection(prev).trim() : null, after: serializeSection(s).trim() };
  });
  const removed = before.filter(s => !sections.some(t => t.id === s.id));
  const affected = revision?.affected;
  if (affected?.length && changes.length) changes[0].label += `（写法同时应用到 ${affected.join("、")}）`;
  return [...changes, ...removed.map(s => ({ label: `删除栏目「${s.name}」`, id: s.id, before: serializeSection(s).trim(), after: null }))];
}
