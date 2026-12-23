/**
 * 发出前检查的界面用的：编辑页的“试一试”（POST /api/answers/check）和设置里按途径的那张表
 * （GET /api/answers/outputs，存 `answers.outputs`）。docs/v2/kernel/output-check.md；服务端在 src/kernel/agent/answer/check/。
 */
import type { AnswerForm, CheckMode, Template } from "./answers.ts";

export type Problem = { rule: string; text: string; words?: string[] };
export type Verdict = { ask: string; said: "做到" | "没做到" | "不适用"; sure: number | null; failed: boolean };

export const MODES: { value: CheckMode; label: string; hint: string }[] = [
  { value: "off", label: "不查", hint: "写完就发出去。上面写的助手照样看得到，只是发之前没有人替它核对。" },
  { value: "note", label: "只记下来", hint: "照常发出去。哪里没过记在运行页，也告诉助手，后面写的时候注意。" },
  { value: "revise", label: "退回改一次", hint: "先不发。告诉助手哪几条没过，让它改一次再发，会多等几秒到几十秒；改不成就发原来的。" },
];

// ---- 试一试 ----
export type TryResult = { checked: boolean; problems: Problem[]; answers: Verdict[]; /** 没问成决策模型的原因。 */ missing?: string; ms: number };
/** 交给模型判的那几题：两边都写了的；要对照的，写了对方要的才问。和服务端问的一样、顺序也一样。 */
export const judged = (checks: AnswerForm["checks"], request: string) => checks.filter((c) => c.ask.trim() && c.yes.trim() && c.no.trim() && (!c.request || !!request.trim()));
/** 服务端在没有配决策模型时给的原因（answer/check/judge.ts）；别的是问了但没答上来。 */
export const NO_MODEL = "没有可用的决策模型";
export const tryHeadline = (r: TryResult) => (!r.checked ? "去掉折叠的部分不到 40 字，太短的不查" : r.missing ? "没查成" : !r.answers.length ? "没有要判的问题" : r.problems.length ? `${r.problems.length} 条没过` : "都过了");

// ---- 哪些途径查 ----
export type OutputSet = { template?: string; mode?: CheckMode };
export type Output = { id: string; kind: Template["for"]; label: string; tools: string[]; set: OutputSet; template: { id: string; name: string } | null; mode: CheckMode | null };
const WHAT: Record<string, string> = {
  answer: "每一轮最后说的话", "lark-message": "发到群里和私聊里的消息、卡片", notify: "发给你的提醒；加急的不查，马上发",
  "lark-doc": "新建和修改的飞书文档", "work-file": "存下来的文档和笔记；过程记录不查", "wiki-page": "写进 Wiki 的页面，另有自己的核对",
};
/** 这种途径是什么；插件带的写明是哪个插件（id 是 `<插件 id>:<工具名>`）。 */
export const outputWhat = (id: string) => WHAT[id] ?? (id.includes(":") ? `插件 ${id.split(":")[0]} 带的` : "");
const THEN: Record<CheckMode, string> = { off: "它写的是不查", note: "没过只记下来", revise: "没过退回改一次" };
/** 现在会怎样，一句话。消息先看这一次用的模板，文档没有选模板就不查。 */
export function outputNow({ kind, set, template, mode }: Output): string {
  if (set.mode === "off") return "不查";
  const then = mode ? THEN[mode] : "";
  if (template) return `${kind === "message" ? "按这一次用的消息模板，没有就按" : "没另选时按"}“${template.name}”，${then}`;
  if (kind === "message") return `按这一次用的消息模板，${then || "它写了查才查"}`;
  return `规则、关注或档案选了文档模板才查${then ? `，${then}` : ""}`;
}
/** 改一种途径的一项，给出要存的整张表：局部保存会整块替换它。空字符串是回到“不指定”“跟着模板”，两项都空的不留。 */
export function withOutput(all: Record<string, OutputSet> | undefined, id: string, change: { template?: string; mode?: CheckMode | "" }): Record<string, OutputSet> {
  const { [id]: old, ...rest } = all ?? {};
  const set = Object.fromEntries(Object.entries({ ...old, ...change }).filter(([, v]) => v)) as OutputSet;
  return Object.keys(set).length ? { ...rest, [id]: set } : rest;
}
