import { z } from "zod";

/** 先由访客档案答（docs/v2/loops/situations.md）：没有 omem 成员出面之前谁来答、等多久，成员接手以后主助手做到哪一步。 */
export const GUEST_DEFAULTS = { settleMinutes: 2, maxWaitMinutes: 6, after: "supplement", next: "members" } as const;
export const guestFollowSchema = z.strictObject({
  /** 访客档案的名字：用它的权限和 AI 答。 */
  spec: z.string().trim().min(1).max(100),
  /** 发起人停了几分钟才开始答；一直在说，最多等 maxWaitMinutes。 */
  settleMinutes: z.number().min(0).max(60).optional(),
  maxWaitMinutes: z.number().min(0).max(240).optional(),
  /** 成员接手以后：supplement 只总结和补充，不主动查；investigate 照常查。 */
  after: z.enum(["supplement", "investigate"]).optional(),
  /** 主助手附的下一步按钮谁能点：群里的 omem 成员，按点的人的权限做；或只有本人。 */
  next: z.enum(["members", "owner"]).optional(),
});
export type GuestFollow = z.infer<typeof guestFollowSchema>;

export const guestSettings = (g: GuestFollow) => {
  const settleMinutes = g.settleMinutes ?? GUEST_DEFAULTS.settleMinutes;
  return { spec: g.spec, settleMinutes, maxWaitMinutes: Math.max(settleMinutes, g.maxWaitMinutes ?? GUEST_DEFAULTS.maxWaitMinutes),
    after: g.after ?? GUEST_DEFAULTS.after, next: g.next ?? GUEST_DEFAULTS.next };
};
