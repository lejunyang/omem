import type { App } from "../../../../core/app.ts";
import { sha256, stableJson } from "../../../../core/util.ts";
import { decisionMakers, type Decision } from "../../../../kernel/identity/decisions.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";

/** 样本少于这么多条时看不出来，不给比例，也不凭它提议。 */
export const FEW = 5;
/** 同样的改法满这么多次才提议。 */
export const ENOUGH = 3;
/** 往回看多久：半年。 */
export const LOOK_BACK_MS = 182 * 86_400_000;
/** 发出去这么多个工作日里没有回应，就算没人回应。 */
export const ANSWER_DAYS = 2;
/** 提醒出现以后这么多个工作日里没有动静，就算没人管。 */
export const ACT_DAYS = 5;

/** 复盘的提议用固定的编号：几台设备同一天看出同一件事，同步以后还是一条。 */
export const effectId = (at: Date, ...about: unknown[]) => `p${sha256(stableJson([at.toISOString().slice(0, 10), ...about])).slice(0, 20)}`;
/** 宿主自己看出来的提议算谁提的：决定它的人里的第一位，他自己定了就不用再告诉别人。 */
export const proposerOf = async (app: App, decision: Decision) => (await decisionMakers(app, decision))[0] ?? (await hostAccount(app)).userId;
