import { isQuotaMessage } from "../agent/backends/capacity.ts";
import { noAITook } from "../agent/prompt/ai-policy.ts";
import { breakdownKind, remoteCompletionUnknown } from "../agent/run/profiles.ts";

/**
 * Shared with people who cannot read the run. Only return fixed sentences. A provider's message
 * may quote a prompt, a command, credentials, another person's login or a private address.
 */
export function turnFailureReason(error: string, output: Record<string, unknown> = {}): string | null {
  const text = error.slice(0, 2000);
  const kind = output.agentFailure;
  const failure = new Error(text);
  // A bare number inside a file name, a command or a request id is not an HTTP status.
  const status = /(?:^|\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?: code)?|API error)["'\s:=：]+)([45]\d\d)\b/i.exec(text)?.[1];
  // A local timeout says nothing about whether the remote side already did the work.
  if (remoteCompletionUnknown(failure)) return "等待远端结果超时，任务可能还在运行。请先确认进度，避免重复执行。";
  if (output.setupFault === "sandbox" || /不能隔离成员的运行|沙箱启动失败|无法启动沙箱/.test(text))
    return "无法启动这次任务需要的隔离环境。";
  if (output.setupFault === "missing-tools") return "这次任务缺少必需的工具。";
  if (output.setupFault === "no-backend") return "当前没有能执行这类任务的 AI。";
  if (text.startsWith("等待 AI 超时")) return "等待可用的 AI 超时了，请稍后再试。";
  if (noAITook(text) || text.startsWith("当前没有可用模型") || text.startsWith("没有可用的 Agent"))
    return "这次没有可用的 AI。";
  if (/会话正有其他回复在生成|正在处理上一条消息/.test(text)) return "上一条消息还在处理，请等它完成后再试。";
  if (/^Agent 卡在工具调用/.test(text)) return "工具调用长时间没有进展，这一轮已停止。";
  if (/超过运行总时限/.test(text)) return "任务超过了运行时限，这一轮已停止。";
  if (/会话已停止|Agent 没做完就结束/.test(text)) return "AI 在完成回答前就停止了。";
  if (kind === "idle" || /没有任何活动|长时间没有活动|没有任何进展/.test(text))
    return "AI 长时间没有响应，这一轮已停止。";
  if (/秒内没有开始回答/.test(text)) return "AI 没能在规定时间内开始回答，请稍后再试。";
  if (/指定的 AI 无法接手本轮，所需工具/.test(text)) return "指定的 AI 缺少这次任务需要的工具。";
  if (kind === "queue" || /排队.*已等|等待模型空位超时|排队超时/.test(text)) return "AI 排队时间过长，请稍后再试。";
  if (/模型暂时受限|access to this model has been temporarily restricted/i.test(text))
    return "AI 服务暂时限制了这个模型的使用，请换个模型或稍后再试。";
  if (/不支持设置 effort|指定的思考强度|指定 effort=/.test(text))
    return "当前模型不支持指定的思考强度，请改用默认强度。";
  if (kind === "refused" || /拒绝回答这次请求|content_policy_violation|safeguards flagged/i.test(text))
    return "AI 服务拒绝了这次请求，请检查提问和附件内容。";
  if (/context_length_exceeded|context (?:window|length).{0,60}(?:exceed|full)|maximum context length|上下文.{0,10}(?:满了|过长|超限)/i.test(text))
    return "这次对话超过了模型能处理的长度，请缩短内容或新开会话。";
  if (status === "413" || /request (?:entity )?too large|payload too large|附件过大|文件太大/i.test(text))
    return "这次提交的内容太大，请缩小附件或分开发送。";
  if (/image upload failed|failed to resolve image resource/i.test(text)) return "AI 服务没能读取图片，请检查图片后重新上传。";
  if (/empty (llm )?(response|stream)|llm response empty/i.test(text)) return "AI 服务没有返回回答内容，请稍后再试。";
  if (/登录等待已超时/.test(text)) return "等待授权超时，这一轮已停止。";
  // Some providers report rejected credentials as a quota hold, and server failures as rate limits.
  if (status === "401" || /authentication required|unauthori[sz]ed|invalid_api_key|API key 被提供方拒绝|认证失败|登录已过期|授权已失效|未授权|还没有授权/i.test(text))
    return "AI 服务的身份验证失败，需要重新授权。";
  if (status === "403" || /无权访问|权限不足|没有权限|access denied|\b403 forbidden\b/i.test(text)) return "这次操作缺少必要的访问权限。";
  if (kind === "quota" || isQuotaMessage(text) || /agent_?plan_?quota_?exceeded|usage quota for this period/i.test(text))
    return "AI 服务的用量已达上限，请换个 AI 或等用量恢复后再试。";
  if (status === "429" || /too many requests|rate.?limit|提供方限流|限额的等待时间/i.test(text))
    return "AI 服务限制了请求频率，请稍后再试。";
  if (status?.startsWith("5") || /high demand|overloaded|service unavailable/i.test(text))
    return "AI 服务暂时无法响应，请稍后再试。";
  if (kind === "rate-limit") return "AI 服务暂时繁忙，请稍后再试。";
  if (/网络条件不满足|连不上 Agent 宿主|fetch failed|ENOTFOUND|EAI_AGAIN/i.test(text))
    return "暂时连不上 AI 服务，请稍后再试。";
  if (kind === "unavailable" || kind === "catalog" || /不支持设置 model|指定的?模型 .{1,120}不可用|后端不让这个账号用模型|model_not_found/i.test(text))
    return "指定的模型当前不可用，请换个模型再试。";
  if (/进程退出|进程已结束/.test(text)) return "AI 服务进程意外退出，这一轮已停止。";
  if (/超时|timed? ?out|ETIMEDOUT/i.test(text)) return "等待响应超时，请稍后再试。";
  if (/找不到命令|spawn .*ENOENT/i.test(text)) return "启动 AI 需要的程序不可用。";
  if (breakdownKind(failure)) return "与 AI 服务的连接出现问题，没能收到完整回答。";
  return null;
}
