/**
 * The mark on a skill the assistant made or changed (GET /api/skills `mark`, the owner only): who did
 * it, when, and whether it can still be taken back. Gone once the owner writes over the text by hand.
 */
export type SkillMark = { by: { key: string; name: string }; asked: boolean; at: string; verb: "created" | "changed"; daysLeft: number | null; askId: string };

/** For a list row: two words. */
export const markShort = (m: SkillMark) => (m.verb === "created" ? "助手新加" : "助手改过");

/** Whether it can still be taken back, in words. */
export const markUndo = (m: SkillMark) => (m.daysLeft === null ? "过了撤回期，已保留" : m.daysLeft > 0 ? `还能撤回 ${m.daysLeft} 天` : "今天内还能撤回");

/** The whole of it, `when` being how the page says a time. */
export const markText = (m: SkillMark, when: string) =>
  [`助手${m.asked ? "按你说的" : "自己"}${m.verb === "created" ? "新加的" : "改的"}`, `来自${m.by.name}`, when, markUndo(m)].filter(Boolean).join(" · ");
