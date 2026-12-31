export { pageFields, type PageField } from "../context.ts";
export const fieldKinds = ["page", "guide", "concept", "howto", "reference", "topic", "project"];
export const checkModes = { hint: "缺项时提示", required: "要写明", evidence: "要写明并引用原文行段" } as const;
