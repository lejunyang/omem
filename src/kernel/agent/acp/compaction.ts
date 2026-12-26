import type { KeyBudget } from "../ai/key-budget.ts";
import type { AgentEvent } from "../types.ts";

/**
 * A session's compactions, and when it has had enough of them (docs/v2/kernel/ai-key-limits.md §3).
 *
 * The backend compacts by itself at the threshold omem launched it with. Each time some detail is lost, so
 * a session gets a limited number; full again after the last one, it is stopped between two tool calls and
 * asked for a handover (`SessionHandover`: runAcp opens a new session with it), or, where someone waits on
 * this very session, for the answer as far as it got.
 */
export class SessionHandover extends Error {
  readonly note: string;
  constructor(note: string) {
    super("这个会话的上下文又满了，压缩次数也到了上限");
    this.note = note;
  }
}

/** How many times one run may move on to a new session; the last one writes up what there is. */
export const MAX_HANDOVERS = 3;
/** Close enough to the threshold: the next call would compact again. */
const NEARLY = 0.9;
const MAX_NOTE = 20_000;
/** Adapters that do not know `compaction_update`, or are not told omem does, show it as a tool call. */
const LEGACY_TITLE = /^compact(?:ing|ed)? (?:conversation|context)$/i;
const kilo = (n: number) => `${Math.round(n / 1000)}K`;

type Update = { sessionUpdate: string; status?: string | null; compactionId?: string; toolCallId?: string; title?: string | null };

export function compactionWatch(budget: KeyBudget | null) {
  const done = new Set<string>(), running = new Set<string>(), compacting = new Set<string>();
  let used = 0, peak = 0, asked = false;
  const spent = () => !!budget && (done.size > budget.times || (done.size === budget.times && used >= budget.compactAt * NEARLY));
  const finished = (id: string, emit: (e: AgentEvent) => void) => {
    if (done.has(id)) return;
    done.add(id);
    // Codex reports the smaller context first and the compaction after it: say what it was before.
    const from = peak, to = used < peak ? used : 0;
    peak = 0;
    emit({ type: "status", text: `上下文${from ? `到 ${kilo(from)}，` : ""}压缩了第 ${done.size} 次${to ? `，剩 ${kilo(to)}` : ""}${budget ? `（最多 ${budget.times} 次）` : ""}`,
      compact: { times: done.size, ...(from ? { used: from } : {}) } });
    used = 0;
  };
  return {
    begin() { asked = false; running.clear(); },
    usage(n: number) { used = n; peak = Math.max(peak, n); },
    /** Reads one session update; true when the turn is to be stopped here for a handover (said once per turn). */
    update(u: Update, emit: (e: AgentEvent) => void): boolean {
      if (u.sessionUpdate === "compaction_update") {
        if (u.status === "completed" && u.compactionId) finished(u.compactionId, emit);
        return false;
      }
      if (u.sessionUpdate !== "tool_call" && u.sessionUpdate !== "tool_call_update" || !u.toolCallId) return false;
      if (u.title && LEGACY_TITLE.test(u.title)) compacting.add(u.toolCallId);
      if (u.status !== "completed" && u.status !== "failed") { running.add(u.toolCallId); return false; }
      running.delete(u.toolCallId);
      if (compacting.has(u.toolCallId)) {
        if (u.status === "completed") finished(u.toolCallId, emit);
        return false;
      }
      // Between two calls: nothing under way is cut short, and the next model call has not been paid for.
      return !asked && !running.size && spent() && (asked = true);
    },
    asked: () => asked,
    /** No turn after this one belongs in this session. */
    worn: () => asked || spent(),
    times: () => done.size,
  };
}

const why = (times: number) => times ? `这个会话的上下文已经压缩过 ${times} 次，现在又满了` : "这个会话的上下文满了";
/** Asked in the session that is full. */
export const handoverPrompt = (times: number) => `[omem] ${why(times)}，再压缩会丢掉要紧的内容。先停在这里，后面由一个新会话接着做。不要再调工具，直接写一份交接，只写新会话用得上的：

1. 已经做完的：写了哪些文件、发了什么、改了什么，带上路径和 id。
2. 查到的事实、数字和出处，后面还要用的都写上。
3. 没做完的，和接下来第一步做什么。
4. 试过、行不通的做法。

刚才被打断的那一步可能已经生效，拿不准就写明要先核对。`;
/** Asked instead where the session is somebody's conversation, or the run has used up its new sessions. */
export const wrapUpPrompt = (times: number) => `[omem] ${why(times)}，这一轮就做到这里。要说的都已经用工具发出去了、没有新的要告诉人的，只调 stay_quiet 结束，不要再写总结。否则不要再调工具，按已经查到和做完的，把这一轮要交的结果写出来：确定的直接写，没查清、没做完的照实写明，并写出接着做该从哪里开始。`;
/** Goes in front of the task in the new session. */
export const handoverTask = (note: string) => `前一个会话做到一半，上下文满了，由你接着做。下面是它写的交接：做完的不要重做；它写过、发过的，先核对再决定要不要补。\n\n<handover>\n${note}\n</handover>`;
/** What it wrote, or what it last said when it wrote nothing. */
export const handoverNote = (written: string, said: string) => written.trim().slice(0, MAX_NOTE)
  || `（没来得及写交接。它最后说的是：）\n${said.trim().slice(-2000) || "没有内容"}`;
