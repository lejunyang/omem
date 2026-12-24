import { truncate } from "../../../../../core/util.ts";
import type { Proposal, ScriptInput, ScriptDecision, CardBody, Buttons, LookMessage, CardDecision } from "../../hooks/rules-cards.ts";
import { buildCard, cardText, decidedBlocks } from "../../messages/lark-send.ts";
import { readableQuote } from "../../identity/open-id.ts";
import type { AskRenderer } from "./index.ts";

export function scriptCard(input: ScriptInput, trigger: string, state?: "approved" | "declined" | "expired", note?: string, timeZone?: string) {
  const lines = input.code.split(/\r?\n/);
  const shown = lines.slice(0, 30).join("\n") + (lines.length > 30 ? `\n…（共 ${lines.length} 行）` : "");
  const blocks: Record<string, unknown>[] = [
    { fields: [{ label: "规则", value: input.ruleName }, { label: "运行", value: `${input.runtime} · 最长 ${input.timeoutSec} 秒` }] },
    { markdown: `**触发**：${truncate(trigger, 600)}` },
    { markdown: `\`\`\`${input.runtime === "node" ? "js" : input.runtime === "python" ? "python" : "bash"}\n${shown}\n\`\`\`` },
  ];
  if (input.approval.approver) blocks.push({ note: `审批人：${input.approval.approver.name}（${input.approval.approver.why}）` });
  if (!state) blocks.push({ buttons: [{ text: "执行", value: "approve", style: "primary" }, { text: "不执行", value: "decline" }] });
  else
    blocks.push(...decidedBlocks({
      verdict: note ?? (state === "approved" ? "批准，开始执行" : state === "declined" ? "不执行" : "已过期，没有执行"),
      by: state === "expired" ? null : input.approval.decidedBy,
      at: state === "expired" ? null : input.approval.decidedAt,
      timeZone,
    }));
  return { title: state ? `规则「${input.ruleName}」的脚本` : "要执行这段脚本吗？", color: state === "approved" ? "green" : state ? "grey" : "orange", blocks };
}

export function scriptDecisionCard(decision: ScriptDecision) {
  return scriptCard(decision.input, decision.trigger, decision.state, decision.note, decision.timeZone);
}

const lang = (r: string) => (r === "node" ? "js" : r === "python" ? "python" : "bash");

export function proposalCard(p: Proposal, state?: { saved: boolean; by: string; at: string; note?: string }, timeZone?: string) {
  const blocks: Record<string, unknown>[] = [
    { fields: [{ label: "名字", value: p.name }, { label: "运行", value: `${p.runtime} · 最长 ${p.timeout_sec ?? 20} 秒${p.direct ? " · 结果可直接发" : ""}` }] },
    { markdown: `**查什么**：${p.description}\n\n**为什么提**：${p.why}${p.match ? `\n\n**匹配**：\`${p.match.replace(/`/g, "ʼ")}\`（消息不匹配就跳过）` : "\n\n**匹配**：每条都跑"}` },
    { markdown: "```" + lang(p.runtime) + "\n" + p.code.replace(/```/g, "ʼʼʼ") + "\n```" },
  ];
  if (!state) {
    blocks.push({ note: p.replace ? "预查库里已经有这个名字：保存后换成上面这版，用它的规则、关注和唤醒都跟着用新的；点“不要”就保留现在的代码。" : "保存后以你的名义放进预查库，规则和关注才能用它；代码在这台机器上执行，读到的事件是 JSON（标准输入和 OMEM_EVENT）。" });
    blocks.push({ buttons: [{ text: "保存", value: "save", style: "primary" }, { text: "不要", value: "drop" }] });
  } else {
    const time = new Date(state.at).toLocaleString("zh-CN", { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", ...(timeZone ? { timeZone } : {}) });
    blocks.push({ note: `${state.by} ${time} ${state.saved ? "保存了" : "不要"}${state.note ? `：${state.note}` : ""}` });
  }
  return { title: state ? `预查「${p.name}」${state.saved ? "已保存" : "没有保存"}` : p.replace ? `要把预查「${p.name}」换成新代码吗？` : `要保存预查「${p.name}」吗？`, color: state ? (state.saved ? "green" : "grey") : "blue", blocks };
}

export const renderers = new Map<string, AskRenderer>();

export function continueForm(directionField: string, running?: boolean, submitName?: string) {
  return { form: { name: "continue", fields: [{ type: "input" as const, name: directionField, placeholder: running ? "正在接着查；要它换个方向或补查什么，写在这里" : "往哪个方向查、要查什么（可以不写）", multiline: true }], submit: running ? "补充给它" : "接着查", ...(submitName ? { submitName } : {}) } };
}

export function firstLookCard(body: CardBody, b: Buttons, directionField: string, note?: string) {
  const buttons = [
    ...(b.share ? [{ text: "发给大家", value: "share", style: "primary" }] : []),
    ...(b.stop ? [{ text: "不用查了", value: "stop", style: "danger" }] : []),
    ...(b.dismiss ? [{ text: "不用了", value: "dismiss" }] : []),
  ];
  const form = b.continueDeep ? [continueForm(directionField, b.stop)] : [];
  return { ...body, blocks: [...body.blocks, ...(note ? [{ note }] : []), ...(buttons.length ? [{ buttons }] : []), ...form] };
}

export function firstLookQuote(messages: LookMessage[]) {
  const last = messages.at(-1)!;
  return { markdown: `**${cardText(last.sender)}**：${cardText(truncate(readableQuote(last.text).replace(/\s+/g, " "), 300))}${messages.length > 1 ? `\n<font color='grey'>（连同前面 ${messages.length - 1} 条）</font>` : ""}` };
}

export function privateSuggestion(messages: LookMessage[], text: string): CardBody {
  return { title: "帮你回复", subtitle: "仅你可见", color: "green",
    blocks: [firstLookQuote(messages), { hr: true }, { markdown: cardText(readableQuote(text)) }, { note: "这条建议只有你能看到，尚未回复到群里。" }] };
}

export function firstLookDecisionCard(decision: CardDecision, directionField: string) {
  return buildCard(firstLookCard(decision.body, decision.buttons, directionField, decision.note) as never);
}
