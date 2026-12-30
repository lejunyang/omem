/** 普通 Wiki 页可以由栏目指明出处的字段。字段名固定，栏目里的小节名由维护者选。 */
export const pageFields = {
  usage: "适用场景", scope: "适用范围", warning: "易混条件", meaning: "含义",
  grain: "统计粒度", timezone: "业务时区", filter: "筛选和去重", join: "关联规则", verification: "核对方法",
} as const;
export type PageField = keyof typeof pageFields;
export const fieldKinds = ["page", "guide", "concept", "howto", "reference", "topic", "project"];
export const checkModes = { hint: "缺项时提示", required: "要写明", evidence: "要写明并引用原文行段" } as const;
