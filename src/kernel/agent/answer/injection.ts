import { registerContextInjection, registerContextPredicate } from "../../modules/context-registry.ts";
import type { InjectionInput, Slot } from "../../modules/context-types.ts";
import type { AnswerStyle } from "./choose.ts";
import type { Audience, Template } from "./files.ts";
import { seenOf, type AnswerSeen } from "./runs.ts";

/** 选好的两份；不写给人看的运行没有。 */
type Chosen<S extends Slot> = InjectionInput<S> & { answer: AnswerStyle | undefined };
export type AnswerTemplateEnvironmentInput = Chosen<"environment">;
export type AnswerAudienceTaskInput = Chosen<"task">;
/** `seen`：接着用的 Agent 会话已经读过的；新会话没有。 */
export type AnswerAudienceTurnInput = Chosen<"turn"> & { seen: AnswerSeen | undefined };

/** 折叠里怎么排：不说清楚时，代码位置、日志和步骤会挤成一段段长句。各份模板共用。 */
const FOLD_LAYOUT = [
  "- 折叠里分开放，打开的人是来查东西的：",
  "  - 一类一个加粗小标题，下面只放这一类，没有的不写",
  "  - 代码按调用先后一条一行：`文件` 的 `函数`，它做什么，链接",
  "  - 几条记录、几组值用两三列的表格；编号和 LogID 只放进表格、代码块或链接，不写进句子",
  "  - 日志、入参和 SQL 用代码块，前面一句话说它证明什么",
];

function templateText(t: Template, tools: ReadonlySet<string>) {
  const { first, body } = t.limits;
  return [
    `## 消息模板：${t.name}`,
    "",
    "你最后的回答和发出去的消息按这一份写。任务、规则或对方写明了别的格式，以那边为准。",
    "",
    `- 第一句写：${t.first}${first ? `（${first} 字以内）` : ""}`,
    ...(body ? [`- 正文 ${body} 字以内，折叠的不算`] : []),
    ...(t.fold.length ? [`- 折叠：${t.fold.join("、")}。${tools.has("show") ? "用 `show` 的 `fold` 组件放在回答下面；没有地方展示时，" : ""}在正文后面单独写一段，前面加一行小标题`, ...FOLD_LAYOUT] : []),
    ...(t.avoid.length ? [`- 不能出现这些话：${t.avoid.join("、")}`] : []),
    ...(t.checks.length ? [`- 发出前自己对一遍：${t.checks.map(c => c.ask).join("；")}`] : []),
    ...(t.check === "revise" ? ["- 宿主发出前也按上面几条看，没做到会退回来让你改一次"] : []),
    "",
    t.body,
  ].join("\n");
}

const audienceBlock = (a: Audience, note = "") => `## ${a.name}${note}\n\n${a.body}`;

function audienceText({ audiences: [first, ...rest], extra }: AnswerStyle) {
  return [
    `# 写给谁看：${first.name}`,
    ...(rest.length ? [`开头和正文按“${first.name}”写。对方群里还有${rest.map(a => `“${a.name}”`).join("、")}，各折叠一段写他们要的内容，最多两段，没有要补的就不写。`] : []),
    rest.length ? audienceBlock(first) : first.body,
    ...rest.map(a => audienceBlock(a, "（折叠的那一段）")),
    ...(extra ? [`对方自己提的要求：${extra}`] : []),
  ].join("\n\n");
}

export function bindAnswerInjections(): void {
  const owner = "answers";
  registerContextPredicate<"environment", AnswerTemplateEnvironmentInput>(owner, "answers.chosen", "environment", "AnswerTemplateEnvironmentInput", input => !!input.answer);
  registerContextInjection<"environment", AnswerTemplateEnvironmentInput>(owner, "answers.template", "environment", "AnswerTemplateEnvironmentInput", {
    mode: "sync", render: input => templateText(input.answer!.template, input.tools),
  });
  registerContextPredicate<"task", AnswerAudienceTaskInput>(owner, "answers.audienceChosen", "task", "AnswerAudienceTaskInput", input => !!input.answer);
  registerContextInjection<"task", AnswerAudienceTaskInput>(owner, "answers.audience", "task", "AnswerAudienceTaskInput", {
    mode: "sync", render: input => audienceText(input.answer!),
  });
  registerContextPredicate<"turn", AnswerAudienceTurnInput>(owner, "answers.audienceChosen", "turn", "AnswerAudienceTurnInput", input => !!input.answer);
  registerContextInjection<"turn", AnswerAudienceTurnInput>(owner, "answers.audience", "turn", "AnswerAudienceTurnInput", {
    mode: "sync",
    render: ({ answer, seen, tools }) => {
      const now = seenOf(answer!);
      // 会话进行中换了模板或改了它的内容：系统提示里还是旧的，这一轮把新的给出来。
      const template = seen && seen.template !== now.template ? `# 消息模板换了，从这一轮起按这份写\n\n${templateText(answer!.template, tools)}\n\n` : "";
      return template + (seen?.audience === now.audience ? `（写给谁看：${answer!.audiences.map(a => a.name).join("、")}，和上一轮一样）` : audienceText(answer!));
    },
  });
}
