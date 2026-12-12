/**
 * A Figma library's published components as entries of a spec's `components.yaml` would use them
 * (docs/v2/loops/ui-design.md §4, `ComponentEntry.figma`): a component set with its variant properties and
 * their values, or a component on its own. Pure: the REST answers of /components and /component_sets.
 */
export type FigmaComponentMeta = {
  key: string;
  name: string;
  node_id: string;
  description?: string;
  containing_frame?: { name?: string; pageName?: string; containingComponentSet?: { nodeId?: string; name?: string } | null } | null;
};
export type FigmaComponentSetMeta = { key: string; name: string; node_id: string; description?: string; containing_frame?: { pageName?: string } | null };
export type ComponentCatalogEntry = {
  name: string;
  kind: "set" | "component";
  figma: { key: string; names: string[] };
  /** Variant property → its values, in the order first seen. */
  variants?: Record<string, string[]>;
  /** Components in the set (variants), or 1. */
  count: number;
  description?: string;
  page?: string;
};

/** “Type=Primary, Size=Large” → { Type: "Primary", Size: "Large" }; null when the name is not a variant's. */
export function variantValues(name: string): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const part of name.split(",")) {
    const i = part.indexOf("=");
    if (i <= 0) return null;
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return Object.keys(out).length ? out : null;
}

export function componentCatalog(components: FigmaComponentMeta[], sets: FigmaComponentSetMeta[]): ComponentCatalogEntry[] {
  const bySet = new Map<string, ComponentCatalogEntry>();
  const out: ComponentCatalogEntry[] = [];
  for (const s of sets) {
    const e: ComponentCatalogEntry = { name: s.name, kind: "set", figma: { key: s.key, names: [s.name] }, variants: {}, count: 0, ...(s.description ? { description: s.description } : {}), ...(s.containing_frame?.pageName ? { page: s.containing_frame.pageName } : {}) };
    bySet.set(s.node_id, e);
    out.push(e);
  }
  for (const c of components) {
    const setId = c.containing_frame?.containingComponentSet?.nodeId;
    const set = setId ? bySet.get(setId) : undefined;
    if (set) {
      set.count++;
      for (const [k, v] of Object.entries(variantValues(c.name) ?? {})) {
        const list = (set.variants![k] ??= []);
        if (!list.includes(v)) list.push(v);
      }
      continue;
    }
    if (setId && !set) {
      // A variant whose set was not listed (a set on another page of a team library, say): a set of its own name.
      const name = c.containing_frame?.containingComponentSet?.name ?? c.name;
      const e: ComponentCatalogEntry = { name, kind: "set", figma: { key: "", names: [name] }, variants: {}, count: 0 };
      bySet.set(setId, e);
      out.push(e);
      e.count++;
      for (const [k, v] of Object.entries(variantValues(c.name) ?? {})) (e.variants![k] ??= []).push(v);
      continue;
    }
    out.push({ name: c.name, kind: "component", figma: { key: c.key, names: [c.name] }, count: 1, ...(c.description ? { description: c.description } : {}), ...(c.containing_frame?.pageName ? { page: c.containing_frame.pageName } : {}) });
  }
  for (const e of out) if (e.variants && !Object.keys(e.variants).length) delete e.variants;
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
