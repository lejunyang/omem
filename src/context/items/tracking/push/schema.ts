import { z } from "zod";

// 推送和推进的设置（docs/v2/loops/team-tracking.md 第 5、7 节）；跟踪设置（../schema.ts）只引入这一份。
export const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
/** 能单独打开的三种：整体状态和重要变化发到推送群，推进发到需求自己的群。 */
export const SWITCHES = ["status", "change", "nudge"] as const;
export type Switch = (typeof SWITCHES)[number];
/** 发到群里的几种；`hello` 是机器人进了需求群说的那一句，跟着自动进群走，没有自己的开关。 */
export type PostKind = Switch | "hello";

/** 群里说话只在工作日的这几个钟点（5.3）。 */
export const FROM_HOUR = 10, UNTIL_HOUR = 19;
/** 勾上的提醒：`<插件>:<提醒的 id>`，团队自己的标准是 `team:<标准的 id>`。 */
const signals = z.array(z.string().min(1).max(200)).max(200);
const statusSchema = z.object({
  on: z.boolean(), days: z.array(z.enum(WEEKDAYS)).min(1, "整体状态至少选一天").max(7),
  at: z.string().regex(/^1[0-8]:[0-5]\d$/, `整体状态的时间要在 ${FROM_HOUR} 点到 ${UNTIL_HOUR} 点之间`),
}).strict();
const signalled = z.object({ on: z.boolean(), signals }).strict();
/** `confirm`：谁来确认每一条，只有实例主人能改。 */
export const pushPatch = z.object({ status: statusSchema.partial().strict(), change: signalled.partial().strict(), nudge: signalled.partial().strict(), confirm: z.enum(["owner", "managers"]) }).partial().strict();
export type PushPatch = z.infer<typeof pushPatch>;
export type Push = { status: z.infer<typeof statusSchema>; change: z.infer<typeof signalled>; nudge: z.infer<typeof signalled>; confirm: "owner" | "managers" };
/** 默认全关，哪种提醒都不勾，每条先给实例主人看。 */
export const fillPush = (p: PushPatch = {}): Push => ({
  status: { on: false, days: ["mon", "thu"], at: "10:00", ...p.status }, change: { on: false, signals: [], ...p.change }, nudge: { on: false, signals: [], ...p.nudge }, confirm: p.confirm ?? "owner",
});
export const mergePush = (before: Push, patch: PushPatch): Push => ({
  status: { ...before.status, ...patch.status }, change: { ...before.change, ...patch.change }, nudge: { ...before.nudge, ...patch.nudge }, confirm: patch.confirm ?? before.confirm,
});
