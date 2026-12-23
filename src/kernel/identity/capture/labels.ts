/** Labels on a source (`meta.labels`): put there on its way in by plugins and the look for passwords and keys (screen.ts). */
export const labelsOf = (meta: Record<string, unknown> | undefined | null): string[] => (Array.isArray(meta?.labels) ? meta.labels.filter((l): l is string => typeof l === "string") : []);
/** For finding sources by one: `meta like ?`. */
export const labelPattern = (label: string) => `%"labels":[%${JSON.stringify(label)}%]%`;
