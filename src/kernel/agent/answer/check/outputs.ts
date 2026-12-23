// 有哪些途径、这次运行在这条途径上按哪份模板查、没过怎么办。docs/v2/kernel/output-check.md 第 2、3 节；选择只写在这里。
import type { App } from "../../../../core/app.ts";
import { one } from "../../../../core/db.ts";
import { json } from "../../../../core/util.ts";
import { tools, type Writes } from "../../../tools/registry.ts";
import { runBeneficiary } from "../../../identity/run-subjects.ts";
import { answerPreference } from "../choose.ts";
import { findAnswer, type Audience, type CheckMode, type Template } from "../files.ts";
import { inspect, type Problem } from "./inspect.ts";
import { judge, type Verdict } from "./judge.ts";
import { checkStats, runChecks } from "./store.ts";

type Output = Pick<Writes, "output" | "kind" | "label">;
/** 最后的回答，唯一不是工具的途径。 */
export const ANSWER: Output = { output: "answer", kind: "message", label: "回答" };

/** 运行开始时选好的，存在它的输出里（answer/runs.ts）；`document` 是规则、关注或档案上选的文档模板。 */
export type RunAnswerStyle = { template: string; audiences: string[]; document?: string };
export type Picked = { template: Template; audience: Audience | undefined; mode: Exclude<CheckMode, "off"> };

/** 这次运行写到这条途径上要不要查、按哪份查；不查是 null。内容取现在的：会话开着时可能改过。`always`：不管模板和途径怎么设都查（改稿）。 */
export function pickFor(app: App, runId: string, { output, kind, own }: Pick<Writes, "output" | "kind" | "own">, always = false): Picked | null {
  const row = one<{ output: string }>(app.db, "select output from runs where id = ?", runId);
  if (!row) return null;
  const style = json<{ answerStyle?: RunAnswerStyle }>(row.output, {}).answerStyle, set = app.config.answers.outputs[output];
  const template = templateOf(app, kind === "document" ? style?.document : style?.template, set?.template);
  const mode = always ? "revise" : set?.mode ?? template?.check ?? "off";
  if (!template || mode === "off") return null;
  // 发给本人的通知按他自己那一种查，不按群里的人。
  const readers = own ? [answerPreference(app, runBeneficiary(app, runId)).effective.id] : style?.audiences ?? [];
  const [audience, ...others] = readers.flatMap(id => findAnswer(app, "audiences", id) ?? []);
  // 写给别的几种人的各是折叠的一段，小标题就是他们。
  const fold = [...template.fold, ...others.flatMap(({ name }) => [name, `给${name}`])];
  return { template: { ...template, fold }, audience, mode };
}
/** 运行选的在前，其次是给这条途径指定的；已经删掉的跳过。 */
const templateOf = (app: App, ...ids: (string | undefined)[]) => ids.map(id => id ? findAnswer(app, "templates", id) : null).find(t => t) ?? null;

type Rules = { template: Pick<Template, "for" | "fold" | "limits" | "avoid" | "checks">; audience: Audience | undefined };
export type Review = { problems: Problem[]; answers: Verdict[]; /** 决策模型没问成的原因。 */ missing?: string };
/** 查一遍：程序筛，再问决策模型。太短的不查，返回 null。`runId` 为 null 时不留决策记录。 */
export async function review(app: App, text: string, { template, audience }: Rules, runId: string | null): Promise<Review | null> {
  const looked = inspect(text, template, audience);
  if (!looked) return null;
  const { answers, problems, missing } = await judge(app, looked, template, audience, runId);
  return { problems: [...looked.problems, ...problems], answers, ...(missing ? { missing } : {}) };
}

/** 编辑页的“试一试”：拿一段文字试还没存的那份，不写记录。`checked` 为假是文字太短，不会查。 */
export async function tryCheck(app: App, text: string, template: Template | undefined, audience: Audience | undefined) {
  const started = Date.now(), found = await review(app, text, { template: template ?? { for: "message", fold: [], limits: {}, avoid: [], checks: [] }, audience }, null);
  return { checked: !!found, problems: [], answers: [], ...found, ms: Date.now() - started };
}

export const outputLabel = (output: string) => output === ANSWER.output ? ANSWER.label : tools.find(t => t.writes?.output === output)?.writes?.label ?? output;

/** 给人看的名字：途径的，和模板的（已经删掉的只剩 id）。 */
const named = (app: App, r: { output: string; template: string }) => ({ label: outputLabel(r.output), templateName: findAnswer(app, "templates", r.template)?.name ?? r.template });
/** 数据页：按途径和模板看查了多少、没过多少、改好多少。 */
export const checkInsights = (app: App, days: number) => checkStats(app, days).map(r => ({ ...r, ...named(app, r) }));
/** 运行页：这次查过的每一处，两版都在。 */
export const checksOfRun = (app: App, runId: string) => runChecks(app, runId).map(c => ({ ...c, ...named(app, c) }));

/** 所有途径（含插件登记的）和现在的设置。`template` 是给这条途径指定的那份；消息类没指定时跟着运行选的。 */
export function listOutputs(app: App) {
  const byId = new Map<string, Output & { tools: string[] }>([[ANSWER.output, { ...ANSWER, tools: [] }]]);
  for (const tool of tools) if (tool.writes) {
    const { output, kind, label } = tool.writes, known = byId.get(output);
    if (known) known.tools.push(tool.name); else byId.set(output, { output, kind, label, tools: [tool.name] });
  }
  return [...byId.values()].map(({ output: id, ...o }) => {
    const set = app.config.answers.outputs[id] ?? {}, template = templateOf(app, set.template);
    return { id, ...o, set, template: template && { id: template.id, name: template.name }, mode: set.mode ?? template?.check ?? null };
  });
}
