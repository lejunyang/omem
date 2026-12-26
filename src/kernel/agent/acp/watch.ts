import { dbLater, dbStart } from "../../../core/db.ts";
import { backendLabel, modelLabel } from "../ai/model-names.ts";
import type { AgentProfile } from "../../../core/config.ts";
import { idleWatchdog } from "../host/spawn.ts";
import { commandProgressed, probeCommand, type CommandActivity } from "../commands/command-activity.ts";
import { entryForProfile } from "../backends/catalog.ts";
import { noteQueueAbandoned, queuePolicyOf, trackQueue, type QueuePolicy } from "../backends/capacity.ts";
import { agentRunError, type AgentEvent } from "../types.ts";
import type { AcpOpenOptions } from "./types.ts";

/** Most silence allowed while the agent runs a command that keeps working (profile `commandIdleTimeoutMs` overrides). */
export const COMMAND_IDLE_MS = 2 * 60 * 60_000;
/** Silence allowed in a command where its processes cannot be looked at (not Linux). */
export const COMMAND_IDLE_UNMEASURED_MS = 30 * 60_000;
/** How often the processes of a silent command are looked at. */
let commandLookMs = 60_000;
export function setCommandLookForTests(ms: number) { const before = commandLookMs; commandLookMs = ms; return before; }

export type PromptQueue = { enter: (position?: number, message?: string) => unknown; exit: () => void };

/** One turn owns its timers. Activity and the current tool change as session updates arrive. */
export function watchPrompt(
  profile: AgentProfile, opts: AcpOpenOptions, child: { pid?: number },
  activity: () => { gotOutput: boolean; inTool: string | null; inToolKind?: string; inToolSince: number },
  emit: (event: AgentEvent) => void, fail: (error: Error) => void, close: () => void, abandoned: () => void,
) {
  // Silence before the model's first token is the provider not starting the request
  // (queue/capacity); silence after real output is a stalled turn. Only the former is
  // worth retrying on a fallback backend/model.
  // A command the agent runs (a build, a test suite, a toolchain download) can print nothing for a
  // long time. Once the idle budget is used up inside one, omem looks at the processes the command
  // started (command-activity.ts): while they work it keeps waiting, up to `commandIdleTimeoutMs`
  // (default 2 h); when they do nothing for a look (or there are none: the agent waits for its own
  // approval) the turn stops as before. Where processes cannot be read it waits a fixed while.
  const commandCapMs = Math.max(profile.commandIdleTimeoutMs ?? COMMAND_IDLE_MS, profile.idleTimeoutMs);
  const unmeasuredMs = Math.max(Math.min(COMMAND_IDLE_UNMEASURED_MS, commandCapMs), profile.idleTimeoutMs);
  let commandGrace = false;
  let graceAt = 0;
  let measured: CommandActivity | null = null;
  let commandStop: "idle" | "cap" | "fixed" = "fixed";
  const minutes = (ms: number) => ms >= 60_000 ? `${Math.round(ms / 60_000)} 分钟` : `${Math.round(ms / 1000)} 秒`;
  const stuckText = (tool: string) => {
    const name = `Agent 卡在工具调用「${tool.replace(/\s+/g, " ").slice(0, 80)}」上`;
    if (!commandGrace) return `${name}，超过 ${Math.round(profile.idleTimeoutMs / 1000)} 秒没有任何活动（命令没有结束，或在等 Agent 自己的审批），已停止`;
    if (commandStop === "idle") return `${name}，${minutes(profile.idleTimeoutMs + Date.now() - graceAt)}没有输出，它起的进程也没有在干活（命令卡住，或在等 Agent 自己的审批），已停止`;
    if (commandStop === "cap") return `${name}，命令一直在跑但超过 ${minutes(commandCapMs)}没有输出，已停止`;
    return `${name}，超过 ${Math.round(unmeasuredMs / 1000)} 秒没有任何活动（命令没有结束，或在等 Agent 自己的审批），已停止`;
  };
  const idleError = () => {
    const { gotOutput, inTool } = activity();
    return gotOutput && inTool
      ? Object.assign(agentRunError(stuckText(inTool), "idle"), { inTool })
    : gotOutput
      ? agentRunError(`Agent 超过 ${Math.round(profile.idleTimeoutMs / 1000)} 秒没有任何活动，已停止`, "idle")
      : agentRunError(`模型 ${Math.round(profile.idleTimeoutMs / 1000)} 秒内没有开始回答（可能在服务端排队），已停止`, "queue", true, profile.model);
  };
  // Two budgets: ordinary idle (any update resets it) and a separate, usually longer
  // cap for time spent in the provider queue. Queue events pause the idle watchdog.
  const onIdle = () => {
    const { inTool, inToolKind, inToolSince } = activity();
    if (inTool && inToolKind === "execute") {
      const shown = `命令「${inTool.replace(/\s+/g, " ").slice(0, 60)}」`;
      if (!commandGrace) {
        commandGrace = true;
        graceAt = Date.now();
        measured = probeCommand(child.pid, inToolSince);
        if (measured) {
          emit({ type: "status", text: `${shown}${minutes(profile.idleTimeoutMs)}没有输出，看它起的进程还在不在干活` });
          idleW = idleWatchdog(Math.min(commandLookMs, commandCapMs - profile.idleTimeoutMs), onIdle);
          return;
        }
        if (unmeasuredMs > profile.idleTimeoutMs) {
          emit({ type: "status", text: `${shown}${minutes(profile.idleTimeoutMs)}没有输出，还在等它（最多 ${minutes(unmeasuredMs)}）` });
          idleW = idleWatchdog(unmeasuredMs - profile.idleTimeoutMs, onIdle);
          return;
        }
      } else if (measured) {
        const now = probeCommand(child.pid, inToolSince);
        const silent = profile.idleTimeoutMs + Date.now() - graceAt;
        const working = !!now && commandProgressed(measured, now);
        if (working && silent < commandCapMs) {
          measured = now;
          idleW = idleWatchdog(Math.min(commandLookMs, commandCapMs - silent), onIdle);
          return;
        }
        commandStop = working ? "cap" : "idle";
      }
    }
    fail(idleError());
    close();
  };
  let idleW = idleWatchdog(profile.idleTimeoutMs, onIdle);
  let queueW: ReturnType<typeof idleWatchdog> | null = null;
  const startIdle = () => {
    idleW.close();
    commandGrace = false;
    measured = null;
    commandStop = "fixed";
    idleW = idleWatchdog(profile.idleTimeoutMs, onIdle);
  };
  let entered = false;
  let queuedAt = 0;
  let progress: ReturnType<typeof trackQueue> | undefined;
  let lastPosition: number | undefined;
  const queuePolicy: QueuePolicy = opts.app ? queuePolicyOf(opts.app, profile) : {};
  const queueBudget = queuePolicy.maxWaitSeconds === undefined ? opts.queueTimeoutMs : queuePolicy.maxWaitSeconds * 1000;
  const abandonQueue = async () => {
    queueW?.close();
    abandoned();
    const text = `${profile.name ?? backendLabel(profile.id)} · ${await modelLabel(profile.model, profile.id) || "默认模型"} 排队${lastPosition === undefined ? "" : `第 ${lastPosition} 位 / `}已等 ${Math.round((Date.now() - queuedAt) / 1000)} 秒，换备选`;
    if (progress) await dbStart(() => progress!.finish(true));
    else if (opts.app) await dbStart(() => noteQueueAbandoned(opts.app!, profile));
    emit({ type: "status", text });
    fail(agentRunError(text, "queue", true, profile.model));
    close();
  };
  const queue: PromptQueue = {
    async enter(position) {
      // Time in the provider queue is not idleness: only the queue budget (if any) applies.
      idleW.close();
      const repeated = entered && position === lastPosition;
      const first = !entered;
      entered = true;
      lastPosition = position;
      if (first) {
        queuedAt = Date.now();
        if (opts.app && entryForProfile(profile)?.structuredQueue) progress = trackQueue(opts.app, profile, queuedAt);
        if (!queueW && queueBudget && queueBudget > 0) {
          queueW = idleWatchdog(queueBudget, () => dbLater(() => abandonQueue()));
        }
      }
      if (position !== undefined && queuePolicy.maxPosition !== undefined && position > queuePolicy.maxPosition) {
        await abandonQueue();
        return;
      }
      const estimate = position === undefined ? undefined : progress?.update(position, queueBudget);
      if (estimate?.tooSlow) {
        emit({ type: "status", text: estimate.text + "，预计超过剩余等待时间" });
        await abandonQueue();
        return;
      }
      if (!repeated) emit({ type: "status", text: `模型排队中${position ? `，前方约 ${position} 位` : ""}…${estimate?.text ?? ""}` });
    },
    exit() {
      const was = progress;
      if (was) dbLater(() => was.finish(false));
      progress = undefined;
      if (entered) emit({ type: "status", text: `排队结束（约 ${Math.max(1, Math.round((Date.now() - queuedAt) / 1000))} 秒），开始处理` });
      entered = false;
      lastPosition = undefined;
      queueW?.close();
      queueW = null;
      startIdle();
      idleW.touch();
    },
  };
  // While queued, updates (traex sends the queue status as a standard session_info_update the
  // SDK also delivers) must not re-arm the idle timer: only the queue budget applies.
  const touch = () => {
    if (entered) return;
    // Activity after a long silent command: back to the ordinary budget.
    if (commandGrace) startIdle();
    else idleW.touch();
  };
  return {
    queue, touch,
    stop() {
      idleW.close();
      queueW?.close();
    },
  };
}
