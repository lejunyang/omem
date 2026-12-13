import type { App } from "../../../../../core/app.ts";
import { one } from "../../../../../core/db.ts";
import { truncate } from "../../../../../core/util.ts";
import type { Ask } from "../../../../../kernel/asks/asks.ts";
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

export const renderers = new Map<string, AskRenderer>([["rule-script", scriptAskCard]]);
