import type { ContextDeclaration } from "../../kernel/modules/context-types.ts";

export const contextDeclarations: readonly ContextDeclaration[] = [
  {
    id: "memory", label: "记忆", switchable: true,
    scopes: ["personal", "space"],
    storage: { tables: ["memories", "memory_folders", "memory_recalls", "memory_rejections"] },
    read: {
      tools: ["search", "recall", "read_source", "list_memory_folders"], search: true,
      injections: [
        {
          id: "memory.lessons", slot: "environment", order: 10,
          condition: { predicate: "memory.lessonsAvailable" },
          // 对话：偏好 60、专属经验全带阈值 12/超限取 6；任务：专属偏好 16、经验 12、共享 8。
          // lessonsOfTask 用任务前 2000 字挑选；lessonFloor 保留在原实现，不是输出字符预算。
          budgets: [
            { unit: "items", max: 60 }, { unit: "items", max: 12 }, { unit: "items", max: 6 },
            { unit: "items", max: 16 }, { unit: "items", max: 12 }, { unit: "items", max: 8 },
          ],
        },
        {
          id: "memory.passive", slot: "task", order: 10,
          condition: { predicate: "memory.passiveAvailable" },
          budgets: [{ unit: "items", max: 5, setting: "memory.passive.limit" }],
        },
        {
          id: "memory.passive", slot: "turn", order: 10,
          condition: { predicate: "memory.passiveAvailable" },
          budgets: [{ unit: "items", max: 5, setting: "memory.passive.limit" }],
        },
      ],
    },
    write: { tools: ["remember", "supersede", "forget", "organize_memories", "review_memories"], check: "checkMemory", review: "markReviewed" },
    origin: { refs: ["mem:<id>", "src:<id>#Lx-Ly", "msg:<id>"], reader: "renderMemorySource" },
    version: ["supersede"], maintenance: ["memory-review", "memory-organize", "dream"], promotion: [],
    requires: ["sources", "search"],
  },
];
