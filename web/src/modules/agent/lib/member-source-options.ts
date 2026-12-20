/** A catalogue is scoped to the signed-in member. The model id is opaque, including its plan. */
export const runtimeNames = { codex: "Codex", claude: "Claude Code" } as const;
export type Runtime = keyof typeof runtimeNames;
export const runtimes: Runtime[] = ["codex", "claude"];
export type ModelDefault = { model: string; effort?: string };
export type MemberSource = { id: string; name: string; credentialKind: string; enabled: boolean; runtimes: Record<Runtime, { backend: string; enabled: boolean; defaults?: ModelDefault }> };
export type MemberModel = { id: string; name: string; group: string; runtimes: Runtime[]; efforts?: string[]; defaultEffort?: string; contextWindow?: number; maxOutputTokens?: number };
export type Catalogue = { authenticated: boolean; models: MemberModel[] };
export type SourceBinding = { source: MemberSource; runtime: Runtime };
export function findSource(sources: MemberSource[], backend?: string): SourceBinding | undefined {
  if (!backend) return;
  for (const source of sources) for (const runtime of runtimes) if (source.runtimes[runtime]?.backend === backend) return { source, runtime };
}
export function modelsFor(binding: SourceBinding, catalogue?: Catalogue) {
  if (!binding.source.enabled || !binding.source.runtimes[binding.runtime].enabled || !catalogue?.authenticated) return [];
  return catalogue.models.filter(m => m.runtimes.includes(binding.runtime)).sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}
export function sourceOptions(list: MemberModel[], saved: string | undefined, empty: string) {
  return [
    { value: "", label: empty },
    ...(saved && !list.some(m => m.id === saved) ? [{ value: saved, label: "已保存的模型（当前不可用）", disabled: true }] : []),
    ...list.map(m => ({ value: m.id, label: m.group ? m.name + " · " + m.group : m.name, group: m.group, hint: m.id })),
  ];
}
