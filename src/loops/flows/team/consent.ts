import { createHash } from "node:crypto";
import type { App } from "../../../core/app.ts";
import { findUser, updateUser } from "../../../core/users.ts";
import { stableJson } from "../../../core/util.ts";
import type { Item } from "../../../context/items/store.ts";
import { autoFlowOpener } from "../../../context/items/tracking/changes.ts";
import { flowEditedBy, listFlows, type FlowDefinition, type FlowStage } from "../definitions.ts";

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
  return createHash("sha256").update(told.sort().join("\n")).digest("hex");
}

/** 不用再问他：流程是他最后改的、自动开始是他打开的，或者他答应过这份流程现在的内容。 */
export const agreed = (app: App, item: Pick<Item, "userId" | "spaceId">, f: FlowDefinition) =>
  flowEditedBy(app, f) === item.userId || autoFlowOpener(app, item.spaceId) === item.userId || findUser(app, item.userId)?.settings.flowStart?.[f.id] === aiPrint(f);

export function agree(app: App, userId: string, f: FlowDefinition) {
  updateUser(app, userId, { settings: { flowStart: { ...findUser(app, userId)?.settings.flowStart, [f.id]: aiPrint(f) } } });
}
export function takeBack(app: App, userId: string, flowId: string) {
  const { [flowId]: _, ...rest } = findUser(app, userId)?.settings.flowStart ?? {};
  updateUser(app, userId, { settings: { flowStart: rest } });
}
/** 他答应过的流程，给账号页看。`current` 为假是流程里 AI 的步骤后来改过，下次会再问；没有的流程也列着，能去掉。 */
export function agreements(app: App, userId: string) {
  const flows = listFlows(app);
  return Object.entries(findUser(app, userId)?.settings.flowStart ?? {}).map(([id, print]) => {
    const f = flows.find((x) => x.id === id)?.definition;
    return { id, name: f?.name ?? id, current: !!f && aiPrint(f) === print };
  });
}
