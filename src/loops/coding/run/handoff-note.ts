import { hostToldOwner } from "../tasks/code-chain.ts";
import { listTasks, waitingText } from "../tasks/code-tasks.ts";
import type { App } from "../../../core/app.ts";
import type { ThreadMessage } from "../../../kernel/agent/session/threads.ts";
import { renderMessages } from "../../../kernel/agent/session/history.ts";

export type Handoff = { kind: string; runId?: string; workId?: string };

/**
 * The host's own cards and notifications about the round, which the owner has already: the handoff
 * report says only what they do not.
 */
async function hostToldNote(app: App, handoff: Handoff | undefined) {
  const told = handoff ? await hostToldOwner(app, handoff) : [];
  if (!told.length) return "";
  return `
本人已经收到宿主关于这一轮的卡片和通知（下面），内容本人看得到：
${told.join("\n")}

汇报不要再写一遍这些（做完了哪些、剩哪几个问题、按钮里的选择），只写它们没有的：你的判断和建议、发现的偏离、你这一轮处理了什么。卡片已经说全、你也没有要补的，调用 stay_quiet（一句原因）结束这一轮，本人不会再收到消息。
`;
}

export async function waitingTasksNote(app: App, handoff: Handoff | undefined, messages: ThreadMessage[]) {
  return handoff?.kind === "code-tasks" && handoff.workId && !messages.some(m => m.meta.codeTasks) &&
    (await listTasks(app, handoff.workId)).some(t => t.state === "assistant") ? `\n\n${await waitingText(app, handoff.workId)}` : "";
}

export async function handoffNote(app: App, handoff: Handoff, messages: ThreadMessage[], addedTasks: string) {
  return handoff.kind === "code-tasks"
    ? `# 交办里有修改项或提问等你处理

${await renderMessages(messages, app)}${addedTasks}

交办还在推进，别的项照常在做。上面“等你处理”的项是编码 Agent 和评审处理不了、交给你的（没有问本人）。你是发起交办的人，不是转发的人：先对照“这次交办原来要的”想清楚这一项对本人要的东西重不重要，再逐项用 settle_code_task 处理：
- retry：你查清楚了原因或换了做法，note 写清编码 Agent 这次具体怎么做（太大的写明先做哪一部分，依赖别的项的写明顺序）；
- later：问题成立，但只在现在的用法碰不到的情况下出现、或者是需求没要求的加固（同一处修了几层还在报的多半是这种），记成以后再做，note 写为什么；
- skip：不该做或做不了（等别的团队、缺外部字段），note 写在等什么；
- owner：只有业务或功能上要本人取舍时，写 question 和两三个 options。
编码 Agent 或评审负责人认为要本人定的项也在上面：原需求、本人之前的话、既有约定已经定了做法的，你直接定；不合理的评审改动（超出需求、只是偏好、和本人的要求冲突）skip 驳回并写理由；需求要求了却没人做的用 add 新增；定不了才 owner。
编码 Agent 的提问按上面列出的 id 处理。都处理完、没有要本人决定的，调用 stay_quiet 结束这一轮。`
    : handoff.kind === "design"
    ? `# 交办的方案等你确认

${await renderMessages(messages, app)}

本人把没有待定问题的方案交给你确认（设置 → 推进工作 → 方案先行：没有要本人定的由助手确认）。你是发起交办的人：对照本人原来要的和之前说过的话看这份方案（全文用 read_design）——做法是不是本人要的、有没有超出需求、事实和影响有没有漏。
- 做法对：settle_design approve，交办接着编码；
- 某个决定不对：settle_design comment，写清哪个决定、怎么改，写方案的会话改一版后再交给你；
- 整个思路不对：settle_design rethink，写想换成什么思路；
- 只有本人能定的（业务取舍、超出原需求）：告诉本人，说清要定什么，等本人回答后转达。
确认了、没有要告诉本人的，调用 stay_quiet 结束这一轮。`
    : `# 编码交办停下了

${await renderMessages(messages, app)}

上面是宿主写的结果：停下的原因、现在等谁、这次交办原来要的和进展。你是发起交办的人，不是转发的人：先对照原来要的判断现在离它多远——本人要的功能能不能用了、还差什么才能交付、剩下的修改项是在补需求还是在磨现在的用法碰不到的边界。

1. 用 settle_code_task 处理“等你处理”的项（retry 写清这次怎么做，later 记成以后再做，skip 写理由，owner 只在要本人取舍时写 question 和 options）；需求已经做完、剩下的待做项和原来要的无关的，也可以 later。你 retry 的项在自动推进的轮数之内会接着开下一轮。
2. 给本人写一条汇报，用本人的话，不用修改项编号和宿主的说法（“阶段评审”“修改项”“T41–T45”都不要出现，要指某一处就说它是什么问题）：本人要的哪些已经能用、还差什么、你的判断和建议（比如“功能已经齐了，剩下的是并发边界，建议先推上去在真机上试，剩下的记着以后再说”）。发现交办偏离了原来的问题，直接说出来。
3. 编码 Agent 的提问和 Git 同步冲突先按上面列出的动作处理，只有确实需要本人定的才转交；跟本人说不用处理之前，先撤回还开着的卡片。只有“在等本人决定”的项、宿主问本人要不要先推送，以及轮数用完、本人暂停、运行失败时，才需要本人回复；写清本人要决定的是什么，给的选择是本人看得懂的做法，不是转给编码 Agent 的指令。其余不要让本人确认或回复。
${await hostToldNote(app, handoff)}
这一轮不能交办、续轮或推送（continue_code_run、apply_code_run 不可用）。`;
}
