import { seqMap } from "../../../core/seq.ts";
import { createHash } from "node:crypto";
import type { App } from "../../../core/app.ts";
import { findUser, nameForOthers, updateUser } from "../../../core/users.ts";
import { stableJson, truncate } from "../../../core/util.ts";
import type { Item } from "../../../context/items/store.ts";
import { autoFlowOpener } from "../../../context/items/tracking/changes.ts";
import { trackingOf } from "../../../context/items/tracking/settings.ts";
import { describeStage, flowEditedBy, listFlows, type FlowDefinition, type FlowStage } from "../definitions.ts";
import { personLabel } from "../people.ts";
import { tierNames } from "./hints.ts";

/**
 * 定级以后自己开始流程，用的是事项主人的身份、账号和连接（docs/v2/loops/team-tracking.md 6.2）。流程是他最后改的，或者自动开始
 * 是他打开的，就算同意过；别人要自己答应，记在他的用户设置 `flowStart` 里：流程编号到他答应时那份的 `aiPrint`。
 */
declare module "../../../core/users.ts" {
  interface UserSettings { flowStart?: Record<string, string> }
}

/** 由 AI 跑的阶段：起一次运行的，和由运行去做的交办、方案。跟着外部对象走的、插件执行的不算。 */
export const aiStages = (f: FlowDefinition): FlowStage[] => f.stages.filter((s) => typeof s.by === "object" && ("run" in s.by || "object" in s.by && !s.by.object.includes(":")));
/** 这些阶段交代给 AI 的内容：谁来做、技能、说明、做到什么算完、工具、模型。改名字、关卡、先后、人做的阶段都不变。 */
export function aiPrint(f: FlowDefinition) {
  const told = aiStages(f).map(({ by, note, done, tools, ai, escalate }) => stableJson({ by, note, done: done === "confirm" ? undefined : done, tools, ai, escalate: escalate?.to }));
  const review = reviewScope(f);
  if (review) told.push(review);
  return createHash("sha256").update(told.sort().join("\n")).digest("hex");
}

/** An accepted request cannot silently switch to a version without its independent review. */
export function reviewScope(f: FlowDefinition) {
  return f.stages.some(s => s.acceptance) ? createHash("sha256").update(stableJson(f.stages)).digest("hex") : undefined;
}

export const KEEP = "选了以后都自动开始，之后这些步骤的内容改了会再问你；在账号页能收回。";
/** 请他同意之前要让他看到的：流程是谁写的、会用他的身份做哪几段。`who`：流程算谁的，读的人就是他时是“你”。`own`：这件事有的那几段。 */
export async function flowWords(app: App, f: FlowDefinition, who = "你", own = f.stages) {
  const by = await flowEditedBy(app, f), names = await tierNames(app, f), stages = aiStages({ ...f, stages: own }), label = personLabel(app, false, f.space);
  return [
    by ? `这份流程是${await nameForOthers(app, by)}最后改的。` : "没有记下这份流程是谁最后改的。",
    stages.length ? `由 AI 跑的这几段，会用${who}的身份、${who}的 AI 账号和${who}连着的飞书：\n${(await seqMap(stages, async (s) => `- 「${s.name}」：${(await describeStage(s, label)).carrier}${s.tiers ? `（只有${s.tiers.map((t) => names.get(t) ?? t).join("、")}才有）` : ""}${s.note ? `。${truncate(s.note.replace(/\s+/g, " "), 300)}` : ""}`)).join("\n")}`
      : "里面没有由 AI 跑的步骤，只是到了哪一段就找哪一段的人。",
    ...own.filter(s => s.acceptance).map(s => `「${s.name}」由${who}在交付后指定本次验收人和版本。只由独立验收人决定，上线另行确认。`),
  ].join("\n");
}

/** 不用再问他：流程是他最后改的、自动开始现在开着而且是他打开的，或者他答应过这份流程现在的内容。 */
export const agreed = async (app: App, item: Pick<Item, "userId" | "spaceId">, f: FlowDefinition) =>
  await flowEditedBy(app, f) === item.userId || !!(await trackingOf(app, item.spaceId)).autoFlow && await autoFlowOpener(app, item.spaceId) === item.userId || (await findUser(app, item.userId))?.settings.flowStart?.[f.id] === aiPrint(f);

export async function agree(app: App, userId: string, f: FlowDefinition) {
  await updateUser(app, userId, { settings: { flowStart: { ...(await findUser(app, userId))?.settings.flowStart, [f.id]: aiPrint(f) } } });
}
export async function takeBack(app: App, userId: string, flowId: string) {
  const { [flowId]: _, ...rest } = (await findUser(app, userId))?.settings.flowStart ?? {};
  await updateUser(app, userId, { settings: { flowStart: rest } });
}
/** 他答应过的流程，给账号页看。`current` 为假是流程里 AI 的步骤后来改过，下次会再问；没有的流程也列着，能去掉。 */
export async function agreements(app: App, userId: string) {
  const flows = listFlows(app);
  return Object.entries((await findUser(app, userId))?.settings.flowStart ?? {}).map(([id, print]) => {
    const f = flows.find((x) => x.id === id)?.definition;
    return { id, name: f?.name ?? id, current: !!f && aiPrint(f) === print };
  });
}
