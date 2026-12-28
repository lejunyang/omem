import type { App } from "../../../core/app.ts";
import { HttpError, truncate } from "../../../core/util.ts";
import { askModel } from "../../../kernel/agent/backends/oneshot.ts";
import { conditionLanguage, draftedRule, draftSummary, objectKindsText } from "../compile.ts";
import { OMEM_TYPE_LABEL, type RuleInput } from "../types.ts";
import { mayOwnAiRules, maySetFollowUp, ownContexts, ownField, ownRuleInput, OWN_OMEM_TYPES } from "./personal.ts";

/**
 * One sentence into a rule of their own (nothing is saved): the shared rules' drafting (compile.ts) with only the
 * triggers and actions theirs may have, on their account. What comes back is checked as saving it would be.
 */
export async function draftOwnRule(app: App, userId: string, description: string, current?: Partial<RuleInput>, follow?: { contextId: string; spaceId: string }): Promise<{ rule?: RuleInput; error?: string; summary?: string }> {
  if (!(follow ? await maySetFollowUp(app, userId, follow.spaceId) : await mayOwnAiRules(app, userId))) throw new HttpError(403, "用一句话写规则要用模型，请实例主人给你“管自己的规则”和“自己的规则里用 AI”");
  const contexts = (await ownContexts(app, userId)).map((c) => `- ${c.id}：「${truncate(c.name, 40)}」`).join("\n");
  const prompt = [
    "把一位成员的一句话写成他自己的 omem 规则。只输出一个 JSON 对象，不要解释、不要代码块围栏。下面的“本人”就是这位成员。",
    "",
    `本人的规则：${description}`,
    current ? `\n当前版本（在它的基础上改，没提到的部分保持不变）：${JSON.stringify(current)}` : "",
    "",
    "JSON 结构：{\"name\": \"十个字以内的名字\", \"trigger\": {\"event\": \"message|doc|object|omem|schedule\", \"docs\": [\"文档链接\"], \"objectKind\": \"对象类型全名\", \"objectStatuses\": [\"新状态\"], \"objectChanges\": [\"status|updated|new\"], \"omemTypes\": [\"事件\"], \"once\": \"event|chat\", \"cron\": \"定时的 cron\", \"waitMinutes\": 等几分钟再处理, \"unless\": [\"owner-engaged\", \"answered\"]}, \"conditions\": 条件或 null, \"judge\": \"code|ai|code+ai\", \"actions\": [...]}",
    "",
    conditionLanguage(ownField),
    "",
    `动作（按顺序执行，至少一个，只有这些）：
- {"type":"notify"}：通知本人；{"type":"notify","quiet":true} 只在 omem 的通知列表里记一条，不推送
- {"type":"agent","spec":"assistant","task":"要助手做的事（触发的内容会自动附上）","reply":"none|draft|auto"}：交给助手。none 只把结论给本人（默认）；draft 要在群里说的话先给本人看；auto 由机器人直接在群里回，只有本人说了要在群里回才用。draft 和 auto 只能用在群消息触发
- {"type":"context","context":"关注 id"}：交给本人的一个关注，只在本人点名时用
- {"type":"check","question":"问题"}：模型回答是或否，否就不做后面的
- {"type":"delay","minutes":分钟数}：后面的动作过这么久再做`,
    "",
    `本人的关注：\n${contexts || "（没有）"}`,
    "",
    "要求：",
    "- 只说“告诉我、提醒我”的用 notify，不用 agent；要总结、要查、要起草的才用 agent。",
    "- 能用条件说清楚的写成条件，judge 用 code；说不清的部分用 code+ai，条件先缩小范围。",
    "- 群消息（message）只看群聊，看不到私聊。群名用 contains；@ 本人用 message.mentionsOwner；sender.kind 的 owner 是本人自己发的。",
    "- 说某篇文档有改动、有评论用 doc，给了链接就写进 docs，条件只用 doc.* 和 change.*。",
    `- 平台对象状态变了用 object，条件只用 object.*。现在有的对象类型：${objectKindsText()}。`,
    `- omem 里的事用 omem，omemTypes 至少写一种（${OWN_OMEM_TYPES.map((t) => `${t} ${OMEM_TYPE_LABEL[t]}`).join("、")}），运行和评审只有本人自己的，条件只用 omem.*。`,
    "- 会议、有人进群、私聊、脚本、转发、发到别的群、拉机器人都做不了：本人要的是这些时，输出 {\"error\": \"一句话说明做不了什么\"}。",
  ].filter((x) => x !== "").join("\n");
  const drafted = draftedRule(await askModel(app, prompt, { task: "rule-compile", userId, memberRouting: true, timeoutMs: 120_000 }), description, current, follow?.contextId);
  if (!drafted.rule || follow) return drafted;
  try {
    const rule = await ownRuleInput(app, userId, drafted.rule);
    return { rule, summary: draftSummary(rule) };
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    return { error: `写出来的规则用不了：${e.message}` };
  }
}
