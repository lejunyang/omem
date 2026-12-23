/**
 * Another process held the write lock for longer than the busy timeout (SQLite BUSY or LOCKED, a PostgreSQL
 * lock timeout). The statement wrote nothing, and the same one goes through once the lock is free: a reason
 * to try again, never to give up what was to be written.
 */
export function isDbBusy(error: unknown): boolean {
  const e = error as { errcode?: number; sqlState?: string } | null | undefined;
  // The low byte is the primary code; extended ones (BUSY_SNAPSHOT 517) keep it.
  const code = typeof e?.errcode === "number" ? e.errcode & 0xff : 0;
  return code === 5 || code === 6 || e?.sqlState === "55P03";
}

/**
 * Work a timer does on its own, with nobody to hand an error to: tried again while the database is busy, and
 * what fails otherwise is said and dropped. An error thrown out of a timer ends the whole service.
 */
export function inBackground(what: string, work: () => unknown, opts: { retryMs?: number; tries?: number } = {}): void {
  const { retryMs = 2000, tries = 10 } = opts;
  const failed = (error: unknown) => {
    if (isDbBusy(error) && tries > 1) setTimeout(() => inBackground(what, work, { retryMs, tries: tries - 1 }), retryMs).unref();
    else console.error(`[omem] ${what}失败：`, error);
  };
  try {
    const result = work();
    if (result instanceof Promise) result.catch(failed);
  } catch (error) { failed(error); }
}
