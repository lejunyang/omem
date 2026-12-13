/** 条目与分组已由调用方按原范围筛选；这里只格式化目录。 */
export type SkillIndexEntry = { name: string; description: string; group?: string };
export type SkillIndexGroups = Readonly<Record<string, { title: string; description: string }>>;

const skillLine = (s: { name: string; description: string }) => `- ${s.name}：${s.description}`;

export function skillIndexText(list: readonly SkillIndexEntry[], groups: SkillIndexGroups, names?: readonly string[], compact = false): string {
  const grouped = new Map<string, string[]>();
  const loose = list.filter((s) => {
    const g = s.group;
    if (!g || names?.includes(s.name)) return true;
    grouped.set(g, [...(grouped.get(g) ?? []), s.name]);
    return false;
  });
  const groupLines = [...grouped].sort(([a], [b]) => a.localeCompare(b)).map(([g, ms]) => `- ${g}（技能分组「${groups[g].title}」，${ms.length} 个技能）：${groups[g].description || `如 ${ms.slice(0, 8).join("、")}${ms.length > 8 ? " 等" : ""}`}（按用途找技能：read_skill name=${g}）`);
  if (!names) return [...loose.map(skillLine), ...groupLines].join("\n");
  const own = loose.filter((s) => names.includes(s.name));
  const rest = loose.filter((s) => !names.includes(s.name));
  if (!compact) return [...own.map(skillLine), ...(rest.length ? [`- 其他技能（用到时 read_skill 读全文）：${rest.map((s) => s.name).join("、")}`] : []), ...groupLines].join("\n");
  const groupNames = [...grouped].sort(([a], [b]) => a.localeCompare(b)).map(([g, ms]) => `${g}「${groups[g].title}」${ms.length} 个`);
  return [
    ...own.map(skillLine),
    ...(rest.length ? [`- 其他技能：${rest.map((s) => s.name).join("、")}`] : []),
    ...(groupNames.length ? [`- 技能分组（read_skill name=<组名> 按用途列出组里的技能）：${groupNames.join("、")}`] : []),
    ...(rest.length || groupNames.length ? ["- 和每条消息或任务相近的技能，说明会自动附在那条消息后面；要看全部说明用 list_skills"] : []),
  ].join("\n");
}

export function mountedSkillsText(skills: readonly { name: string; description: string; spaces: readonly string[] }[]): string {
  return skills.map((s) => `${skillLine(s)}　用于：${s.spaces.join("、")}`).join("\n");
}
