type Event = { type: string; at: string; data?: any };

/** Time a run spent waiting, from its events. Pure. */
export type RunTiming = {
  /** From start to end (or now), and how long it waited to start. */
  ran: number;
  before: number;
  /** In its API key's minute queue: in all, how often, and how long the wait under way has lasted. */
  queued: number;
  times: number;
  waitingNow: number | null;
  /** The provider refused a request for the minute limit. */
  refused: number;
  compactions: number;
};
type Wait = { ms: number; open?: boolean };

/** Runs before the wait was recorded as a number said it in words. */
const SPOKEN = /^按 API key 的限额等了 (\d+) 秒$/;
const waitOf = (data: { text?: string; keyWait?: Wait }): Wait | null => {
  if (data.keyWait) return data.keyWait;
  const m = SPOKEN.exec(data.text ?? "");
  return m ? { ms: Number(m[1]) * 1000 } : null;
};

export function runTiming(run: { createdAt: string; startedAt: string | null; finishedAt: string | null; status: string }, events: Event[], now = Date.now()): RunTiming | null {
  if (!run.startedAt) return null;
  const start = Date.parse(run.startedAt), end = run.finishedAt ? Date.parse(run.finishedAt) : now;
  const t: RunTiming = { ran: Math.max(0, end - start), before: Math.max(0, start - Date.parse(run.createdAt)), queued: 0, times: 0, waitingNow: null, refused: 0, compactions: 0 };
  let open: { at: number; ms: number } | null = null;
  for (const e of events) {
    // A helper beside it (查数的小助手) waits on its own time.
    if (e.data?.phase === "lookup") continue;
    if (e.type !== "status") { open = null; continue; }
    const wait = waitOf(e.data);
    if (wait?.open) { open = { at: Date.parse(e.at), ms: wait.ms }; continue; }
    if (wait) { t.queued += wait.ms; t.times++; }
    if (typeof e.data.text === "string" && e.data.text.startsWith("提供方按每分钟限额拒绝了")) t.refused++;
    if (e.data.compact) t.compactions++;
    open = null;
  }
  if (open && run.status === "running") {
    t.waitingNow = open.ms + Math.max(0, now - open.at);
    t.queued += t.waitingNow;
    t.times++;
  }
  return t;
}

export function spanText(ms: number) {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} 秒`;
  const min = Math.round(ms / 60_000);
  return min < 60 ? `${min} 分钟` : `${Math.floor(min / 60)} 小时${min % 60 ? ` ${min % 60} 分钟` : ""}`;
}
