import type { BridgeTaskState } from "./bridge-messages.ts";
import type { ActuatorStep, BrowserResult, BrowserTask, ReplayCandidate, ReplayProgress, ReplayReason, ReplayStepResult } from "./bridge-protocol.ts";
import { ActuatorError } from "../actuator/actuator.ts";
import { limitBrowserResult, redactPageText, utf8Prefix } from "./bridge-results.ts";

/** 宿主已切好 from 后的步骤；这里只核对传输边界，不再替换输入或二次切片。 */
export function replayTaskFields(task: BrowserTask): Pick<BridgeTaskState, "steps" | "skill" | "startStep" | "totalSteps"> {
  const { steps, from, startStep, totalSteps, site, origin } = task.args;
  if (!task.skill || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(task.skill) || !Array.isArray(steps) || !steps.length || steps.length > 200 ||
    !Number.isInteger(startStep) || !Number.isInteger(totalSteps) || Number(startStep) < 1 || Number(totalSteps) > 200 ||
    Number(startStep) + steps.length - 1 !== totalSteps || steps[0]?.id !== from || typeof site !== "string" || typeof origin !== "string" ||
    steps.some(s => !s || typeof s.id !== "string" || !s.id || s.id.length > 128 || typeof s.action !== "string") || new Set(steps.map(s => s.id)).size !== steps.length)
    throw new Error("回放任务的技能、起始步或步骤总数格式不对");
  return { steps: steps as ActuatorStep[], skill: task.skill, startStep: Number(startStep), totalSteps: Number(totalSteps) };
}

/** 回放结构必须保留步骤账本；逐行压缩提取值，避免通用限长把整份结构退成 jsonPrefix。 */
export function limitReplayResult(input: BrowserResult): BrowserResult {
  const steps = (input.result?.steps ?? []) as ReplayStepResult[];
  const budget = Math.floor(60_000 / Math.max(1, steps.length));
  const truncated = [...(input.truncated ?? [])];
  const compact = steps.map(s => {
    if (s.data === undefined) return s;
    const cleaned = limitBrowserResult({ ok: true, result: { data: s.data } });
    const safe = cleaned.result!;
    if (cleaned.truncated?.length) truncated.push("steps.data");
    const data = "data" in safe ? safe.data : safe;
    const json = JSON.stringify(data);
    if (new TextEncoder().encode(json).length <= budget) return { ...s, data };
    truncated.push("steps.data");
    // 前缀放进 JSON 字符串后会再转义，留一半预算给引号和反斜杠，确保最终账本仍能交回。
    return { ...s, data: { jsonPrefix: utf8Prefix(json, Math.floor((budget - 20) / 2)) } };
  });
  let candidateBytes = 0;
  const candidates = (input.result?.candidates as ReplayCandidate[] | undefined)?.map(candidate =>
    limitBrowserResult({ ok: true, result: { candidate } }).result!.candidate as ReplayCandidate).filter(candidate => {
      candidateBytes += new TextEncoder().encode(JSON.stringify(candidate)).length;
      if (candidateBytes <= 20_000) return true;
      truncated.push("candidates"); return false;
    });
  return limitBrowserResult({ ...input, result: { ...input.result, steps: compact, ...(candidates && { candidates }) }, ...(truncated.length && { truncated }) });
}

/** 等审批时当前动作可能已经派发；不能把它算成成功，也不能据此推断请求已发送。 */
export function replayProgress(state: BridgeTaskState, text: string): ReplayProgress {
  const index = Math.min(state.index, state.steps.length - 1);
  return limitReplayResult({ ok: false, result: { stoppedAt: state.steps[index]!.id, text: redactPageText(text).slice(0, 4000),
    steps: [...state.results.slice(0, index) as ReplayStepResult[], { id: state.steps[index]!.id, ok: false, actionDone: state.actionDone === true }] } }).result as unknown as ReplayProgress;
}

/** 名单、取消和后台中断沿用协议的 page_error，具体原因保留在 error 和界面的 scene。 */
export function replayFailure(state: BridgeTaskState, error: Error, text = state.scene?.text ?? "", reason?: ReplayReason): BrowserResult {
  const index = Math.min(state.index, state.steps.length - 1);
  const step = state.steps[index]!;
  const mapped = error instanceof ActuatorError ? error.reason : "page_error";
  const known: ReplayReason[] = ["missing", "ambiguous", "expectation", "page_error", "login", "pending", "timeout"];
  const stopReason = reason ?? (known.includes(mapped as ReplayReason) ? mapped as ReplayReason : "page_error");
  const candidates: ReplayCandidate[] | undefined = error instanceof ActuatorError && error.candidates.length
    ? error.candidates.map(({ role, name, text, css, frame }) => ({ locator: Object.fromEntries(Object.entries({ role, name, text, css: css.slice(0, 2000) }).filter(([, value]) => value)), description: text.slice(0, 500), ...(frame && { frame }) })) : undefined;
  const actionDone = state.actionDone === true || state.results[index]?.actionDone === true;
  const result = limitReplayResult({ ok: false, error: error.message, result: {
    ...replayProgress({ ...state, actionDone }, text), reason: stopReason, ...(candidates && { candidates })
  } });
  const { value: _value, ...shown } = step;
  state.scene = { stoppedAt: step.id, reason: stopReason, text: result.result!.text as string,
    stepNumber: (state.startStep ?? 1) + index, step: shown, actionDone, ...(candidates && { candidates: result.result!.candidates as ReplayCandidate[] }) };
  return result;
}

/** MV3 丢失了执行器和在途请求，只交中断结果。已经做完的前缀永远不再执行。 */
export function interruptedReplay(state: BridgeTaskState): BrowserResult {
  const completed = state.results.filter(s => s.ok).length;
  const after = (state.startStep ?? 1) - 1 + completed;
  // 成功账本可能已落盘，而循环尚未写入下一步下标；以连续前缀决定停止位置，保留已确认的结果。
  const index = Math.min(completed, state.steps.length - 1);
  if (index !== state.index) state.actionDone = state.results[index]?.actionDone === true;
  state.index = index;
  const result = replayFailure(state, new Error(`扩展后台已重启，在第 ${after} 步之后中断；当前步骤的动作和请求状态请先核对，再指定 from 续放`));
  state.scene!.interruptedAfter = after;
  return result;
}
