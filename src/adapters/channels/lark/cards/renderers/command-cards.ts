import type { App } from "../../../../../core/app.ts";
import { truncate } from "../../../../../core/util.ts";
import { commandLine, fence } from "../../../../../kernel/agent/command-gate/policy.ts";
import { commandChoices, followTerms, followTime, preCommands, runInfo, type GateContext, type PreCommand } from "../../../../../kernel/agent/command-gate/requests.ts";
import type { CommandCardState } from "../../../../../kernel/agent/commands/channel-points.ts";
import { sqlInputPreview } from "../../../../../kernel/agent/commands/command-args.ts";
import { loanInputs, operationFactText } from "../../../../../kernel/agent/commands/operation-facts.ts";
import { cardText } from "../../messages/lark-send.ts";

/**
 * The approval cards of the command rules (kernel/agent/commands/command-gate.ts), as they were drawn there:
 * the approver's card and a pre-request's card in the business chat, waiting or settled.
 */
type CardState = CommandCardState["state"];

function scheduledCard(app: App, c: GateContext, state?: CardState) {
  const p = c.pre!, follow = p.followUp!;
  const blocks: Record<string, unknown>[] = [{ markdown: cardText(p.summary) }];
  const section = (title: string, calls: PreCommand[], summary?: string) => {
    blocks.push({ markdown: `**${title}**${summary ? "\n" + cardText(summary) : ""}` });
    const lines = calls.map(call => commandLine(call.command, call.shown) + (call.cwd ? `  （目录 ${call.cwd}）` : ""));
    blocks.push({ markdown: "```\n" + fence(lines.join("\n")) + "\n```" });
    const reasons = [...new Set(calls.flatMap(call => call.judgeReason ? [call.judgeReason] : []))];
    if (reasons.length) blocks.push({ note: "插件判定：" + cardText(reasons.join("；")) });
    if (state?.kind === "approved") {
      const results = calls.map(call => call.outcome ?? (summary ? (follow.approved ? "已批准，等待到期复核" : "到期另请确认") : "等待执行"));
      blocks.push({ note: cardText(results.join("\n")) });
    }
  };
  section("本次执行", p.commands!);
  section(followTime(follow.afterMinutes) + "后唤醒", follow.commands, follow.summary);
  const approved = state?.kind === "approved";
  if (!state) {
    blocks.push({ note: followTerms + " 未指定目录的命令不限目录。" });
    blocks.push({ note: `可以批准：${cardText(c.approverName)} · ${new Date(c.expiresAt).toLocaleString("zh-CN", { hour12: false, timeZone: app.config.timezone })} 前有效` });
    blocks.push({ buttons: [...commandChoices(c).map(({ label, action }, i) => ({ text: label, value: action, ...(i === 0 && { style: "primary" }) })),
      { text: "拒绝", value: "decline", style: "danger" }] });
  } else {
    const answer = approved ? (follow.approved ? "已批准本次和后续" : "只批准了本次") : state.kind === "declined" ? "已拒绝" : "已过期，没有批准";
    const note = approved ? state.text?.replace(/^(只批本次|本次和后续一起批)：?/, "") : state.text;
    blocks.push({ note: cardText([state.by, answer, note].filter(Boolean).join(" ")) });
  }
  const calls = preCommands(c).filter(call => !call.follow || follow.approved);
  const color = calls.some(x => x.executionFailed) ? "red" : calls.every(x => x.outcome) ? "green" : "orange";
  return { title: p.title, color: approved ? color : state ? "grey" : "orange", blocks };
}

/** A pre-request's card: the business summary first, then the exact calls, and who may approve them. */
function preCard(app: App, c: GateContext, state?: CardState) {
  const p = c.pre!;
  if (p.followUp) return scheduledCard(app, c, state);
  const calls = preCommands(c);
  const dirs = [...new Set(calls.map((x) => x.cwd ?? "不限"))].join("、");
  const blocks: Record<string, unknown>[] = [
    { markdown: cardText(p.summary) },
    { markdown: `\`\`\`\n${fence(truncate(calls.map((x) => commandLine(x.command, x.shown)).join("\n"), 3000))}\n\`\`\`` },
    { fields: [{ label: "目录", value: truncate(dirs || "（未知）", 200) }, { label: "规则", value: c.judge ?? `第 ${c.rule + 1} 条（${c.command}）` }] },
  ];
  const reasons = [...new Set(calls.flatMap((x) => x.judgeReason ? [x.judgeReason] : []))];
  if (reasons.length) blocks.push({ note: "插件判定：" + cardText(reasons.join("；")) });
  blocks.push({ note: `可以批准：${cardText(p.approvers.map((a) => a.name).join("、"))}` });
  if (!state) {
    blocks.push({ note: `${new Date(c.expiresAt).toLocaleString("zh-CN", { hour12: false, timeZone: app.config.timezone })} 前有效，${calls.length > 1 ? "每条命令" : ""}只放行一次` });
    blocks.push({ buttons: [{ text: calls.length > 1 ? `批准这 ${calls.length} 条` : "批准", value: "approve", style: "primary" }, { text: "拒绝", value: "decline", style: "danger" }] });
  } else {
    const by = state.by ? `${cardText(state.by)} ` : "";
    blocks.push({ note: state.kind === "approved" ? `${by}已批准` : state.kind === "declined" ? `${by}已拒绝${state.text ? `：${cardText(state.text)}` : ""}` : "已过期，没有批准" });
    const outcomes = calls.flatMap((x) => {
      const text = x.outcome ?? (state.kind === "approved" && !p.guestSpec ? "等待执行" : "");
      return text ? [calls.length > 1 ? `第 ${x.index + 1} 条：${text}` : text] : [];
    });
    if (outcomes.length) blocks.push({ note: cardText(outcomes.join("\n")) });
  }
  const color = calls.some(x => x.executionFailed) ? "red" : !p.guestSpec && calls.some(x => !x.outcome) ? "orange" : "green";
  return { title: p.title, color: state?.kind === "approved" ? color : state ? "grey" : "orange", blocks };
}

/** The approval card (Feishu); `state` once it is settled. */
export async function commandCard(app: App, c: GateContext, runId: string | null, state?: CardState) {
  if (c.pre) return preCard(app, c, state);
  const info = await runInfo(app, runId);
  const line = commandLine(c.command, c.shown ?? c.args);
  const guest = c.ruleId?.startsWith("guest/");
  const blocks: Record<string, unknown>[] = [
    { markdown: `\`\`\`\n${fence(c.operation ? line : truncate(line, 1500))}\n\`\`\`` },
    { fields: [{ label: c.kind === "http" ? "页面" : "目录", value: truncate(c.cwd || "（未知）", 200) }, { label: "规则", value: c.browser?.rule ?? c.judge ?? (guest ? "替群里的同事运行" : c.lendChoice ? "借出的浏览器资料：写请求逐条批准" : c.kind === "http" ? `第 ${c.rule + 1} 条` : `第 ${c.rule + 1} 条（${c.command}）`) }] },
  ];
  // Only the live, direct caller approval receives the snapshot held by describeCall.
  if (!state && c.callerOnly && c.operation) {
    const texts = loanInputs(c.operation);
    for (const [index, text] of texts.entries()) {
      const sql = sqlInputPreview(text, Math.floor(1800 / texts.length));
      const label = `输入文件 ${index + 1}（${Buffer.byteLength(text)} 字节）`;
      if (sql) blocks.push({ markdown: `**${label}** · SQL 预览，已遮盖引号内的值、长数字和注释\n\n\`\`\`\n${fence(sql)}\n\`\`\`` });
      else blocks.push({ note: label + "，未识别为可预览的 SQL" });
    }
    if (c.operation.unread) blocks.push({ note: "有输入文件未能读取，无法核对完整内容。请先确认文件和范围。" });
  }
  if (c.operation) blocks.push({ note: cardText(operationFactText(c.operation)) });
  if (c.judgeReason) blocks.push({ note: "插件判定：" + cardText(c.judgeReason) });
  if (c.fieldSummary) blocks.push({ note: `规则检查的字段：${cardText(c.fieldSummary)}` });
  if (c.argsHash && !c.shown) blocks.push({ note: `参数摘要：${c.argsHash.slice(0,16)} · 规则 ${cardText(c.ruleId ?? "")}（版本 ${c.revision}）` });
  if (info) blocks.push({ markdown: `**发起**：${/^https?:/.test(info.link) ? `[${cardText(truncate(info.title, 80))}](${info.link})` : cardText(truncate(info.title, 80))} · ${cardText(info.who)}${info.rule ? ` · 规则「${cardText(info.rule)}」` : ""}` });
  if (c.preApproved) blocks.push({ markdown: `**已有人批准**：${cardText(truncate(c.preApproved, 300))}` });
  if (c.reason) blocks.push({ markdown: guest ? cardText(truncate(c.reason, 600)) : `**原因（Agent 填写）**：${cardText(truncate(c.reason, 600))}` });
  if (c.note && !guest) blocks.push({ markdown: `**${c.browser ? "审批规则" : "这条命令会改什么"}**：${cardText(truncate(c.note, 600))}` });
  blocks.push({ note: `审批人：${cardText(c.approverName)}（${cardText(c.approverWhy)}）` });
  if (!state) {
    blocks.push({ note: `${new Date(c.expiresAt).toLocaleString("zh-CN", { hour12: false, timeZone: app.config.timezone })} 前有效` });
    const choices = commandChoices(c).filter(o => runId || o.action !== "run" || c.judge);
    const buttons = choices.map((o, i) => ({ text: o.label, value: o.action, ...(i === 0 ? { style: "primary" } : {}) }));
    const decline = { text: c.effectChoices === "guest" || c.effectChoices === "owner-lend" ? "不行" : "拒绝", value: "decline", style: "danger" };
    if (c.effectChoices) {
      for (const b of buttons) blocks.push({ buttons: [b] });
      blocks.push({ buttons: [decline] });
    } else blocks.push({ buttons: [...buttons, decline] });
  } else {
    const by = state.by ? `${cardText(state.by)} ` : "";
    blocks.push({ note: state.kind === "approved" ? `${by}已批准${state.text ? `：${cardText(state.text)}` : ""}` : state.kind === "declined" ? `${by}已拒绝${state.text ? `：${cardText(state.text)}` : ""}` : "已过期，没有批准" });
  }
  const title = c.browser ? (state ? "网页请求审批" : "要放行这个网页请求吗？")
    : state ? "命令审批" : c.effectChoices === "guest" || c.effectChoices === "owner-lend" ? "这条命令是只读还是会修改数据？" : "要放行这条命令吗？";
  return { title, color: state?.kind === "approved" ? "green" : state ? "grey" : "orange", blocks };
}

/** The card a decision on it shows (bot/actions/commands.ts). */
export const commandDecisionCard = (app: App, d: CommandCardState) => commandCard(app, d.context, d.runId, d.state);
