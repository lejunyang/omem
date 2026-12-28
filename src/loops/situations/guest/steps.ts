import type { App } from "../../../core/app.ts";
import { all, run } from "../../../core/db.ts";
import { closeGroupSteps, type GroupSteps } from "../../../kernel/asks/group/steps.ts";
import type { AskOption } from "../../../kernel/asks/asks.ts";
import { guestSettings } from "../../../kernel/agent/prompt/guest-follow.ts";
import { extend } from "../../../kernel/modules/extension-points.ts";
import { situationOfRun } from "../chat.ts";
import { recordSituationMark } from "../marks.ts";
import { situationContext } from "../settings.ts";

/**
 * 成员接手以后，主助手附的下一步按钮贴到这一次的群里，群里的 omem 成员都能点（kernel/asks/group/steps.ts）。
 * “只记不发”时只保存；草稿档等总结那条草稿发出去以后再贴。
 */
async function groupSteps(app: App, runId: string | null, userId: string, options: AskOption[], question: string): Promise<string | null> {
  const i = await situationOfRun(app, runId, userId), c = i && await situationContext(app, i.contextId);
  if (!i?.chatId || !c?.knobs.guest || guestSettings(c.knobs.guest).next !== "members" || c.knobs.reply === "none") return null;
  if (c.knobs.reply === "shadow") {
    await recordSituationMark(app, i, "shadow", { content: { steps: options }, target: { chatId: i.chatId }, evidence: question }, runId);
    return `已记下 ${options.length} 个下一步，已选“只记不发”，不会发到群里。`;
  }
  const draft = c.knobs.reply === "draft", { createAsk } = await import("../../../kernel/asks/asks.ts");
  await closeGroupSteps(app, i.id, "有新的下一步");
  const steps: GroupSteps = { channel: "lark", chatId: i.chatId, round: i.id, taken: {} };
  const ask = await createAsk(app, { runId, conversationId: i.conversationId, userId, kind: "suggestion", question, options, allowText: false,
    context: { steps, deliverTo: { channel: "lark", chatId: i.chatId }, ...(draft ? { noCard: true } : {}) } });
  return `已附上 ${ask.options.length} 个下一步按钮，${draft ? "你的总结经本人确认发出后，会贴在它下面" : "会贴在群里你这条总结下面"}，群里的 omem 成员都能点。用 lark_send 把总结完整发出来，里面不再列这些选项。`;
}

/** 总结的草稿发出去了：把等着的按钮贴上。 */
async function groupStepsRelease(app: App, round: string) {
  const held = await all<{ id: string; run_id: string }>(app.db, `select id,run_id from asks where status='pending' and kind='suggestion' and shown_at is null
    and json_extract(context,'$.noCard')=1 and json_extract(context,'$.steps.round')=?`, round);
  const { showSuggestions } = await import("../../../kernel/asks/asks.ts");
  for (const a of held) {
    await run(app.db, "update asks set context=json_remove(context,'$.noCard') where id=?", a.id);
    await showSuggestions(app, a.run_id);
  }
}

declare module "../../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints { groupSteps: typeof groupSteps; groupStepsRelease: typeof groupStepsRelease }
}
extend("situations", "groupSteps", groupSteps);
extend("situations", "groupStepsRelease", groupStepsRelease);
