/**
 * The routine work on a member's own lines (`GET /api/work/routine`, src/context/items/members/member-routine.ts): off
 * until the owner turns it on for them (设置 → 成员 → 成员的助手); when on it runs on the account sources
 * the owner allows, in order, under a daily cap. Pure: the sentence beside it.
 */
export type RoutineSource = { use: "own" | "shared" | "owner"; label: string; ok: boolean; reason: string | null };
export type Routine = { on: boolean; ready: boolean; reason: string | null; skippedAt?: string | null; sources?: RoutineSource[]; perDay?: number; today?: number };

/** `name`: someone else's (the members list); without it the sentence is to the person themselves. */
export function routineText(r: Routine, name?: string) {
  if (!r.on) return name ? `没打开：${name}的线不会每天自动推进` : "本人没给你打开：你的线不会每天自动推进";
  if (!r.ready) return `开着，但现在不会跑：${r.reason ?? "没有可用的 AI 账号"}`;
  const now = r.sources?.find((s) => s.ok);
  const count = r.perDay !== undefined ? `；今天 ${r.today ?? 0}/${r.perDay} 次` : "";
  return `开着，${now ? `现在走${now.label}` : "能跑"}${count}`;
}
