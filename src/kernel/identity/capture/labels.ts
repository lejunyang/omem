/** Labels on a source (`meta.labels`): put there on its way in by plugins and the look for passwords and keys (screen.ts). */
export const labelsOf = (meta: Record<string, unknown> | undefined | null): string[] => (Array.isArray(meta?.labels) ? meta.labels.filter((l): l is string => typeof l === "string") : []);
/** On what was kept though a sentence of its person's has not been judged for all of it yet (judge.ts). */
export const UNJUDGED = "还没判过";
/** For finding sources by one: `meta like ?`. */
export const labelPattern = (label: string) => `%"labels":[%${JSON.stringify(label)}%]%`;
