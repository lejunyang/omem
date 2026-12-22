import type { ContextDeclaration } from "../../modules/context-types.ts";

// 关掉这一种，回答就回到没有“给谁看”和“消息模板”的写法；文件和各处选过的都还在。
export const contextDeclarations: readonly ContextDeclaration[] = [{
  id: "answers",
  label: "回答方式",
  switchable: true,
  scopes: ["library"],
  storage: { files: ["library/_answers/audiences/*.md", "library/_answers/templates/*.md"] },
  read: {
    search: false,
    injections: [{
      // 消息模板一次会话里不变，放在系统提示的环境里。
      id: "answers.template", slots: ["environment"], inputs: { environment: "AnswerTemplateEnvironmentInput" }, order: 50,
      condition: { predicate: "answers.chosen" },
    }, {
      // 给谁看随提问的人变：对话放在这一轮的消息前面，规则和访客的运行接在任务后面。
      id: "answers.audience", slots: ["task", "turn"], inputs: { task: "AnswerAudienceTaskInput", turn: "AnswerAudienceTurnInput" }, order: 5,
      condition: { predicate: "answers.audienceChosen" },
    }],
  },
  write: { tools: [], check: "saveAnswer（PUT /api/answers/:kind/:id）" },
  origin: { refs: ["Git 历史"], reader: "answerHistory" },
  version: ["git"],
  maintenance: [],
  promotion: [],
}];
