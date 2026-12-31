import type { Space } from "../../../api";
import { kindLabel } from "../../../store";

export const businessSpace = (s: Space) => ["project", "topic", "learning"].includes(s.kind) && !s.settings?.mirror;

/** A missing or inaccessible parent leaves the visible branch at the top. */
export function nestedSpaces<T extends Pick<Space, "id" | "kind" | "parentId" | "businessParentId">>(spaces: T[]) {
  const ids = new Set(spaces.map(s => s.id));
  const children = new Map<string, T[]>();
  for (const s of spaces) {
    const parent = s.parentId ?? s.businessParentId;
    const key = parent && ids.has(parent) ? parent : "";
    if (!children.has(key)) children.set(key, []);
    children.get(key)!.push(s);
  }
  const out: { space: T; ancestors: string[]; count: number }[] = [];
  function visit(id: string, ancestors: string[]) {
    const items = children.get(id) ?? [];
    for (const space of items.sort((a, b) => Number(a.kind === "repo") - Number(b.kind === "repo"))) {
      out.push({ space, ancestors, count: children.get(space.id)?.length ?? 0 });
      visit(space.id, [...ancestors, space.id]);
    }
  }
  visit("", []);
  return out;
}

export function spaceOptions(spaces: Space[]) {
  const names = new Map(spaces.map(s => [s.id, s.name]));
  return nestedSpaces(spaces).map(({ space: s, ancestors, count }) => ({
    value: s.id,
    label: s.name,
    hint: ancestors.length ? [...ancestors.map(id => names.get(id)), s.kind === "repo" ? "仓库" : "子空间"].join(" / ")
      : (kindLabel[s.kind] ?? s.kind) + (count ? ` · 下级 ${count}` : ""),
    indent: !!ancestors.length,
    ...(!ancestors.length && s.kind === "repo" ? { group: "独立仓库" } : {}),
  }));
}
