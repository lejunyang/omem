import type { DecisionPlan } from "../../kernel/asks/decision-plan.ts";

export const ingestPlan = {
  task: "ingest-precheck",
  questions: [
    { id: "mine", type: "yesno", instructions: "新行里有没有要本人做、问本人、等本人回复，或影响本人手上事项的事？本人指这次整理所属的用户。" },
    { id: "facts", type: "yesno", instructions: "新行里有没有值得记下来的新事实、约定、决定，或对之前结论的更正？" },
    { id: "alert", type: "yesno", instructions: "新行里有没有需要尽快让本人知道的情况，比如出了问题、临近截止时间或有人在催？" },
    { id: "profile", type: "yesno", instructions: "新行里有没有关于群的用途、谁负责什么的新信息？" },
  ],
  context: { chat: 500, people: 800, items: 1000, findings: 800, pace: 500 },
  combine: { mode: "any", threshold: 0.7 },
} as const satisfies DecisionPlan;
