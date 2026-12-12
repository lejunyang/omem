import type { ContextDeclaration } from "../../kernel/modules/context-types.ts";

// profiles 是档案的统计和复盘视图；档案种类 agents 由 src/kernel/agent/prompt/context.ts 声明。
// 这里之后只登记消费者，不声明新的知识种类。
export const contextDeclarations: readonly ContextDeclaration[] = [];
