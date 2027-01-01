import { HttpError } from "../../../core/util.ts";
import type { Section } from "./schema.ts";

export const writingKeys = ["body", "kind", "limits", "mappings"] as const;

/** 只取写法。读者、收录范围、样张、复查周期和特殊记录位置都由实际栏目自己决定。 */
function follow<T extends Section>(section: T, source: Section): T {
  const result = { ...section, body: source.body, kind: source.kind };
  if (source.limits) result.limits = { ...source.limits };
  else delete result.limits;
  if (source.mappings) result.mappings = source.mappings.map(m => ({ ...m }));
  else delete result.mappings;
  return result;
}

/** 整批解析，不依赖文件名或编辑顺序。坏文件只影响自己和引用它的栏目。 */
export function resolveWriting<T extends Section>(sections: T[], problems?: { id: string; message: string }[]): T[] {
  const byId = new Map(sections.map(s => [s.id, s]));
  const resolved = new Map<string, T>();
  const failed = new Map<string, string>();
  for (const section of sections) {
    if (resolved.has(section.id) || failed.has(section.id)) continue;
    const path = new Set<string>();
    let current = section, error = "";
    while (current.templateFrom && !resolved.has(current.id)) {
      const next = byId.get(current.templateFrom);
      if (!next) { error = `写法来源栏目 ${current.templateFrom} 不存在或无法读取，请先解除引用或更换写法`; break; }
      if (current.id === next.id) { error = "不能引用自己的写法"; break; }
      if (path.has(next.id)) { error = "栏目写法不能循环引用"; break; }
      if (failed.has(current.id)) { error = failed.get(current.id)!; break; }
      path.add(current.id);
      current = next;
    }
    if (error) {
      if (!problems) throw new HttpError(400, `栏目「${section.name}」（${section.folder}）：${error}`);
      for (const id of [...path, current.id]) failed.set(id, error);
      continue;
    }
    const source = resolved.get(current.id) ?? current;
    resolved.set(current.id, source);
    for (const id of path) resolved.set(id, follow(byId.get(id)!, source));
  }
  for (const [id, message] of failed) problems?.push({ id, message });
  return sections.flatMap(s => resolved.get(s.id) ?? []);
}

/** 用改动后的整份提纲重算引用。间接受影响的栏目只在预览里列出，不写回文件。 */
export function afterChanges(current: Section[], updates: Section[], removed: string[] = []) {
  const all = new Map(current.map(s => [s.id, s]));
  for (const id of removed) all.delete(id);
  for (const s of updates) all.set(s.id, s);
  return resolveWriting([...all.values()]);
}

/** 只比较生效的写法。改了来源栏收录范围或顺序时，不把其他目录列入预览。 */
export function changedFollowers(previous: Section[], next: Section[], touched: Set<string>) {
  const before = new Map(previous.map(s => [s.id, s]));
  return next.filter(s => {
    const old = before.get(s.id);
    return s.templateFrom && !touched.has(s.id) && old && writingKeys.some(k => JSON.stringify(old[k]) !== JSON.stringify(s[k]));
  });
}
