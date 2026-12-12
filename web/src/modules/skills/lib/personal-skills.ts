/**
 * 个人技能 (docs/v2/context/personal-skills.md): what the skill page's “我的”, the “提给团队” dialog, the evolution
 * page's share card and the data page's block compute. Pure: the pages fetch, this turns answers and the
 * address into what they show.
 */

export type MySkillRow = { name: string; description: string; status: "active" | "draft"; files: string[]; shadowed: boolean };
export type MySkillsAnswer = { skills: MySkillRow[]; limits: { count: number; bodyBytes: number; referenceBytes: number }; allowed: boolean };
export type MySkill = MySkillRow & { body: string; userId: string };

// ---- the address -------------------------------------------------------------------------------
/**
 * `?tab=skills&mine=<name>` opens “我的” with that skill; `mine=1` only the segment. `new=1` beside it starts a
 * new one. Anything else on the skills tab is the team's.
 */
export type SkillsView = { mine: boolean; name: string | null; creating: boolean };
const NAME = /^[a-z0-9][a-z0-9-]{0,47}$/;
export function skillsView(query: Record<string, unknown>): SkillsView {
  const mine = typeof query.mine === "string" && query.mine !== "" ? query.mine : null;
  if (mine === null) return { mine: false, name: null, creating: false };
  const creating = query.new === "1";
  return { mine: true, name: !creating && mine !== "1" && NAME.test(mine) ? mine : null, creating };
}
/** The address of a view of “我的”: the segment alone, one skill, or a new one. */
export function mineQuery(to: { name?: string | null; creating?: boolean } = {}): Record<string, string> {
  if (to.creating) return { tab: "skills", mine: "1", new: "1" };
  return { tab: "skills", mine: to.name || "1" };
}

// ---- the list ----------------------------------------------------------------------------------
/** “已用 n / 30 个” for whoever has the limit (a member), “n 个” for the owner, who has none. */
export function usageLine(count: number, limit: number, limited: boolean): string {
  return limited ? `已用 ${count} / ${limit} 个` : `${count} 个`;
}
/** The line under the page head: who these skills are for, and who else sees them. */
export function mineLead(owner: boolean, ownerName: string): string {
  return owner
    ? "只有为你跑的运行会用到它们，成员看不到。"
    : `只有为你跑的运行会用到它们，别的成员看不到，${ownerName}看得到。`;
}
/** What the empty “我的” says, by whether the person may have skills at all. */
export function mineEmpty(allowed: boolean, ownerName: string): { title: string; text: string } {
  return allowed
    ? { title: "还没有自己的技能", text: "把常做的一套步骤、模板或参考资料存成技能，助手为你做这类事时会先读它。也可以对助手说“把刚才的步骤存成我的技能”。" }
    : { title: "还没有开通自己的技能", text: `“建自己的技能”要${ownerName}在 设置 → 成员 → 成员的助手 里给你打开。开通之前这里只能看。` };
}

/** Files a member may add: Markdown under `references/`. The owner may add any text file. */
export function referencePathError(path: string, member: boolean): string {
  const p = path.trim();
  if (!p) return "填一个相对路径";
  if (p.startsWith("/") || p.split("/").some((s) => !s || s === "." || s === "..")) return "只能是技能里的相对路径";
  if (p.toLowerCase() === "skill.md") return "SKILL.md 在上面的正文里改";
  if (member && !/^references\/.+\.md$/.test(p)) return "只能放 references/ 下的 Markdown（.md）文件";
  return "";
}
/** Whether a file is plain text this version edits in the page (others are only listed). */
export const editableFile = (path: string) => /\.(md|markdown|txt|ya?ml|json|csv)$/i.test(path);

// ---- 提给团队 ------------------------------------------------------------------------------------
export type ShareForm = { to: string; name: string; description: string; body: string; note: string };
type SpaceLike = { id: string; name: string; kind: string };
/** Where a skill may go: the whole library, or a space the person reads that is nobody's personal one. */
export function shareTargets(spaces: SpaceLike[]): { value: string; label: string; hint?: string }[] {
  return [{ value: "all", label: "全库", hint: "所有运行的目录里都有" }, ...spaces.filter((s) => s.kind !== "personal").map((s) => ({ value: s.id, label: s.name, hint: "只在这个空间里的运行用" }))];
}
export function shareDefaults(skill: Pick<MySkill, "name" | "description" | "body">): ShareForm {
  return { to: "all", name: skill.name, description: skill.description, body: skill.body, note: "" };
}
/** What stops the form, field by field (empty when it can go). `taken`: team skill names already in use. */
export function shareErrors(f: ShareForm, taken: Iterable<string> = []): Partial<Record<keyof ShareForm, string>> {
  const out: Partial<Record<keyof ShareForm, string>> = {};
  const name = f.name.trim();
  if (!f.to) out.to = "选一个落点";
  if (!NAME.test(name)) out.name = "只能用小写字母、数字和连字符，首位不能是连字符";
  else if (new Set(taken).has(name)) out.name = "团队里已经有这个名字，换一个";
  if (!f.description.trim()) out.description = "写一句：做什么、什么时候用";
  if (!f.body.trim()) out.body = "正文不能空";
  if (f.note.length > 500) out.note = "理由写一两句就够，最多 500 字";
  return out;
}
/** The request body: only what differs from the person's own skill goes as an override. */
export function shareBody(f: ShareForm, own: Pick<MySkill, "name" | "description" | "body">) {
  return {
    to: f.to,
    ...(f.name.trim() !== own.name ? { name: f.name.trim() } : {}),
    ...(f.description.trim() !== own.description.trim() ? { description: f.description.trim() } : {}),
    ...(f.body.trim() !== own.body.trim() ? { body: f.body.trim() } : {}),
    ...(f.note.trim() ? { note: f.note.trim() } : {}),
  };
}
/** What the person is told once it went: already the team's (they manage skills), or waiting. */
export function sharedText(r: { applied: boolean; name: string; where: string }): string {
  return r.applied ? `已经是团队技能：「${r.name}」放进了${r.where}，你自己那份收掉了` : `已提给团队（${r.where}），等采纳，结果会通知你`;
}

// ---- 进化页: the share proposal ------------------------------------------------------------------
export type ShareContent = { from: string; source: string; name: string; description: string; body: string; references: Record<string, string>; to: string; note: string };
/** Where it goes, in words: `*` is the whole library, otherwise the space's name. */
export function placeText(to: string, spaces: SpaceLike[]): string {
  return to === "*" || to === "all" ? "全库" : spaces.find((s) => s.id === to)?.name ?? to;
}
/** The adopt body of “改一下再采纳”: only what was changed, the place as the server takes it. */
export function adoptPatch(c: Pick<ShareContent, "name" | "description" | "body" | "to">, f: { name: string; description: string; body: string; to: string }) {
  const to = (v: string) => (v === "*" ? "all" : v);
  return {
    ...(f.name.trim() !== c.name ? { name: f.name.trim() } : {}),
    ...(f.description.trim() !== c.description.trim() ? { description: f.description.trim() } : {}),
    ...(f.body.trim() !== c.body.trim() ? { body: f.body.trim() } : {}),
    ...(to(f.to) !== to(c.to) ? { to: to(f.to) } : {}),
  };
}

// ---- 数据页 ------------------------------------------------------------------------------------
export type PromoteHint =
  | { kind: "used"; userId: string; name: string; runs: number; lastAt: string }
  | { kind: "alike"; skills: { userId: string; name: string; description: string }[]; score: number }
  | { kind: "team-alike"; userId: string; name: string; team: string; score: number };
export type PersonalStats = {
  people: { userId: string; name: string; skills: number; runs30: number }[];
  hints: PromoteHint[];
  shares: Partial<Record<"pending" | "applied" | "rejected" | "expired", number>>;
};
const who = (id: string, names: Map<string, string>) => (id === "owner" ? "你" : names.get(id) ?? id);
/** One line per hint, in words. */
export function hintText(h: PromoteHint, names: Map<string, string>): string {
  if (h.kind === "used") return `${who(h.userId, names)}的「${h.name}」最近用在 ${h.runs} 次运行里，可以提给团队`;
  if (h.kind === "alike") return `${h.skills.map((s) => `${who(s.userId, names)}的「${s.name}」`).join("、")}写的是差不多的事，可以合成一份团队技能`;
  return `${who(h.userId, names)}的「${h.name}」和团队的「${h.team}」很像，${h.userId === "owner" ? "可以直接用团队的" : "可以提醒他直接用团队的"}`;
}
/** The block's figures, or null when nobody has a skill of their own and nothing was offered. */
export function statsSummary(s: PersonalStats) {
  const people = s.people.filter((p) => p.skills > 0);
  const shares = { pending: s.shares.pending ?? 0, applied: s.shares.applied ?? 0, rejected: s.shares.rejected ?? 0, expired: s.shares.expired ?? 0 };
  const offered = shares.pending + shares.applied + shares.rejected + shares.expired;
  if (!people.length && !offered) return null;
  return {
    people: people.length,
    skills: people.reduce((n, p) => n + p.skills, 0),
    runs30: people.reduce((n, p) => n + p.runs30, 0),
    shares,
    offered,
    hints: s.hints.length,
  };
}
