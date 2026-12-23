type CardProfile = { id: string; source?: string; transport: string };

/** Key-backed agents share an account/quota source, but only ACP/CLI variants of one agent share a card. */
export function backendCardGroups<P extends CardProfile>(profiles: readonly P[]) {
  const groups = new Map<string, { key: string; source: string; profiles: P[] }>();
  const bySource = new Map<string, P[]>();
  for (const p of profiles) {
    const source = p.source ?? p.id;
    const family = p.id.split("@")[0].replace(/-cli$/, "");
    const key = source.startsWith("key:") ? `${source}|${family}` : source;
    if (!groups.has(key)) groups.set(key, { key, source, profiles: [] });
    groups.get(key)!.profiles.push(p);
    if (!bySource.has(source)) bySource.set(source, []);
    bySource.get(source)!.push(p);
  }
  const acpFirst = (list: P[]) => [...list].sort((a, b) => Number(b.transport === "acp") - Number(a.transport === "acp"));
  return [...groups.values()].map(g => {
    const accountProfiles = acpFirst(bySource.get(g.source)!);
    const ownsUsage = g.profiles.includes(accountProfiles[0]);
    return { ...g, profiles: acpFirst(g.profiles), accountProfiles, ownsUsage };
  });
}
