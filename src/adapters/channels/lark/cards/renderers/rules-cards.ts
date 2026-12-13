import type { App } from "../../../../../core/app.ts";
import { one } from "../../../../../core/db.ts";
import { truncate } from "../../../../../core/util.ts";
import type { Ask } from "../../../../../kernel/asks/asks.ts";
import type { Proposal, ProposalDecision } from "../../../../../loops/rules/probes/probes.ts";
import type { ScriptInput, ScriptDecision } from "../../../../../loops/rules/script.ts";
import { eventSummary } from "../../../../../loops/rules/compile.ts";
import { buildCard, decidedBlocks } from "../../messages/lark-send.ts";
import type { AskRenderer } from "./index.ts";

export function scriptCard(input: ScriptInput, state?: "approved" | "declined" | "expired", note?: string, timeZone?: string) {
  const lines = input.code.split(/\r?\n/);
  const shown = lines.slice(0, 30).join("\n") + (lines.length > 30 ? `\n…（共 ${lines.length} 行）` : "");
  const blocks: Record<string, unknown>[] = [
    { fields: [{ label: "规则", value: input.ruleName }, { label: "运行", value: `${input.runtime} · 最长 ${input.timeoutSec} 秒` }] },
    { markdown: `**触发**：${truncate(eventSummary(input.event), 600)}` },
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
  return scriptCard(decision.input, decision.state, decision.note, decision.timeZone);
}

export function scriptAskCard(app: App, ask: Ask) {
  const context = JSON.parse(one<{ context: string }>(app.db, "select context from asks where id = ?", ask.id)!.context);
  const decision = context.scriptDecision as ScriptDecision | undefined;
  const input = context.scriptInput as ScriptInput;
  return buildCard((decision ? scriptDecisionCard(decision) : scriptCard(input, ask.status === "pending" ? undefined : "expired")) as never);
}

const lang = (r: string) => (r === "node" ? "js" : r === "python" ? "python" : "bash");

export function proposalCard(p: Proposal, state?: { saved: boolean; by: string; at: string; note?: string }, timeZone?: string) {
  const blocks: Record<string, unknown>[] = [
    { fields: [{ label: "名字", value: p.name }, { label: "运行", value: `${p.runtime} · 最长 ${p.timeout_sec ?? 20} 秒${p.direct ? " · 结果可直接发" : ""}` }] },
    { markdown: `**查什么**：${p.description}\n\n**为什么提**：${p.why}${p.match ? `\n\n**匹配**：\`${p.match.replace(/`/g, "ʼ")}\`（消息不匹配就跳过）` : "\n\n**匹配**：每条都跑"}` },
    { markdown: "```" + lang(p.runtime) + "\n" + p.code.replace(/```/g, "ʼʼʼ") + "\n```" },
  ];
  if (!state) {
    blocks.push({ note: "保存后以你的名义放进预查库，规则和关注才能用它；代码在这台机器上执行，读到的事件是 JSON（标准输入和 OMEM_EVENT）。" });
    blocks.push({ buttons: [{ text: "保存", value: "save", style: "primary" }, { text: "不要", value: "drop" }] });
  } else {
    const time = new Date(state.at).toLocaleString("zh-CN", { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", ...(timeZone ? { timeZone } : {}) });
    blocks.push({ note: `${state.by} ${time} ${state.saved ? "保存了" : "不要"}${state.note ? `：${state.note}` : ""}` });
  }
  return { title: state ? `预查「${p.name}」${state.saved ? "已保存" : "没有保存"}` : `要保存预查「${p.name}」吗？`, color: state ? (state.saved ? "green" : "grey") : "blue", blocks };
}


export function proposalAskCard(app: App, ask: Ask) {
  const context = JSON.parse(one<{ context: string }>(app.db, "select context from asks where id = ?", ask.id)!.context);
  return buildCard(proposalCard(context.proposal as Proposal, context.proposalDecision as ProposalDecision | undefined, app.config.timezone) as never);
}

export const renderers = new Map<string, AskRenderer>([["rule-script", scriptAskCard], ["probe-proposal", proposalAskCard]]);
