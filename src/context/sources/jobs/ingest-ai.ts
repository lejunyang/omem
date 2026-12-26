import { memberAi } from "../../../kernel/agent/accounts/member-ai.ts";
import { isAiMember } from "../../../kernel/agent/accounts/member.ts";
import { groupPick, policyScope } from "../../../kernel/agent/prompt/ai-policy.ts";
import type { RunContext } from "../../../kernel/agent/run/runs.ts";
import type { App } from "../../../core/app.ts";
import type { IngestInput } from "./ingest-schedule.ts";

/** 几档用的 AI 不一样时，一次只读用同一个 AI 的材料：先读最早到期的那些，其余照自己的时间另排。 */
export function sameAi(app: App, { appendWindow, readingTiers }: IngestInput, ids: string[]) {
  const { deadlines } = appendWindow!;
  const aiOf = (id: string) => {
    const choice = readingTiers?.[id];
    return choice && JSON.stringify(app.config.ingest.tiers[choice.tier].ai);
  };
  const first = ids.reduce((a, b) => deadlines[b] < deadlines[a] ? b : a, ids[0]);
  return ids.filter(id => aiOf(id) === aiOf(first));
}

/** 自动追加的一批按最急的那一档选 AI，`linked` 是第二级对上了事项。没填、成员自己定过默认 AI 的都照原来的选法。 */
export async function readingAi(ctx: RunContext, { appendWindow, sourceIds, readingTiers }: IngestInput, userId: string, linked: boolean) {
  const { app } = ctx;
  const tiers = sourceIds.map(id => readingTiers?.[id]?.tier);
  if (!appendWindow || tiers.includes(undefined)) return;
  const tier = linked ? "follow" : (["follow", "normal", "digest"] as const).find(t => tiers.includes(t))!;
  const { ai } = app.config.ingest.tiers[tier];
  const own = await memberAi(app, userId);
  if (!ai || own.profile || own.model || own.effort || (await isAiMember(app, userId) && app.config.agents.members.order.length)) return;
  const pick = typeof ai === "string" ? await groupPick(app, ai, userId, policyScope(app, "ingest")) : ai;
  if (!pick) {
    ctx.event("status", { text: "这一档选的 AI 组现在没有能用的，照精读原来的 AI 读" });
    return;
  }
  return { profileId: pick.profile, model: pick.model, effort: pick.effort, profileRole: undefined };
}
