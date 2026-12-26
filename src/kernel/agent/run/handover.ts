import { seqFindIndex } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import type { AgentProfile } from "../../../core/config.ts";
import { truncate } from "../../../core/util.ts";
import { loadAvoid, quotaAvoid } from "../accounts/quota.ts";
import { handoverTask, SessionHandover } from "../acp/compaction.ts";
import { minuteLimits } from "../ai/key-budget.ts";
import { backendAvailable } from "../backends/availability.ts";
import { downReason, excluded } from "../backends/capacity.ts";
import { networkReason } from "../egress/network-policy.ts";
import type { AgentEvent } from "../types.ts";

/**
 * A session full for good on a key with a token cap (acp/compaction.ts): the rest goes to the first AI
 * this run may use whose tokens per minute are not capped, and only without one to a new session on the
 * same key (docs/v2/kernel/ai-key-limits.md §3). `chain` already holds only what the run's AI rules allow.
 */
const capped = (p: AgentProfile) => minuteLimits(p.keyLimits, p.model)?.tpm !== undefined;

export async function uncappedNext(app: App, chain: AgentProfile[], at: number, userId: string): Promise<number> {
  if (!capped(chain[at])) return -1;
  return seqFindIndex(chain, async (p, i) => i > at && !capped(p) && await backendAvailable(p, app.home, app, userId)
    && !await excluded(app, p) && !await downReason(app, p) && !await quotaAvoid(app, p));
}

/** Why the previous backend was left: busy (queue, rate limit, quota), it failed before doing anything, it broke down midway, or its session was `full`. */
export type LeftBecause = { busy: boolean; untouched: boolean; why: string; first?: boolean; full?: string };

/** The words for the run page when the run moves on from `first`. */
export async function whyMoved(app: App, first: AgentProfile, o: { who: string; left: LeftBecause | null; moved: boolean; failed: boolean; shared: boolean; nearlySpent: string | null }) {
  const { who, left, moved, failed, nearlySpent } = o;
  if (left?.full && !moved) return left.full;
  const network = await networkReason(app, first);
  return o.shared && (!failed || left?.first) ? `角色配置的后端不可用，原因是${left?.why ?? network ?? nearlySpent ?? await downReason(app, first) ?? "并发已满"}`
    : network ? `${who}网络受限（${network}）` : left && !left.busy && !moved
    ? `${left.first ? who : "上一个后端"}${left.untouched ? "没有开始工作就失败了" : "中途出错"}（${left.why}）`
    : failed && !moved ? `${who}不可用（${left?.why ?? "排队、限流或额度用完"}）`
    : failed ? "重试时原来的模型已满"
    : await loadAvoid(app, first) ?? (nearlySpent ? `${who}的额度快用完了（${nearlySpent}）` : null)
    ?? await downReason(app, first)
    ?? `${who}的模型已满`;
}

/** Puts who goes on right after `at` in the chain; null when `e` is not a handover. */
export async function passOn(app: App, chain: AgentProfile[], at: number, e: unknown, userId: string, emit: (e: AgentEvent) => void): Promise<{ carry: string; leftBecause: LeftBecause } | null> {
  if (!(e instanceof SessionHandover)) return null;
  const to = await uncappedNext(app, chain, at, userId);
  // Gone since the session was asked for its handover: the same AI goes on with it.
  chain.splice(at + 1, 0, ...(to < 0 ? [chain[at]] : chain.splice(to, 1)));
  emit({ type: "status", text: `${e.message}。交接：\n${truncate(e.note, 1500)}` });
  return { carry: handoverTask(e.note), leftBecause: { busy: false, untouched: false, why: e.message, full: to < 0 ? "换一个新会话接着做" : "剩下的交给没有每分钟限额的 AI" } };
}
