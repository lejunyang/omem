import { dbEvent } from "../../../core/db.ts";
import type { App } from "../../../core/app.ts";
import { endedKeyPauses, pauseOver } from "../backends/capacity.ts";
import { AiRateLimitWaitExpired, FIRST_TRY_MS } from "./ai-rate-limit.ts";

/**
 * A key's pause has run out (its day's quota should be back): what waited does not all go out at once.
 * One request goes first and the others wait for how it went. An answer, or a refusal about the request
 * itself, ends the pause for everyone; a quota refusal pauses the key again before any of them is sent;
 * a broken connection says nothing, so the next one tries.
 */
const trying = new WeakMap<App, Map<string, Promise<void>>>();

export type FirstRequest = { sent(): void; done(back: boolean): unknown };

/** Waits for the one trying, or is the one. Undefined: the pause is over, or on again. */
export async function goFirst(app: App, provider: string, model: string, wait: { signal?: AbortSignal; deadline?: number }): Promise<FirstRequest | undefined> {
  for (;;) {
    const keys = await endedKeyPauses(app, provider, model);
    if (!keys.length) return;
    let running = trying.get(app);
    if (!running) trying.set(app, running = new Map());
    const tries = running;
    const other = keys.map(k => tries.get(k)).find(p => p !== undefined);
    if (other) {
      await ended(other, wait);
      continue;
    }
    let over!: () => void;
    const promise = new Promise<void>(resolve => { over = resolve; });
    for (const k of keys) tries.set(k, promise);
    let timer: ReturnType<typeof setTimeout> | undefined, settled = false;
    const done = async (back: boolean) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      // Written down before the next one may try: it would hold everybody up once more.
      try { if (back) await pauseOver(app, keys); }
      finally {
        for (const k of keys) tries.delete(k);
        over();
      }
    };
    // What it read may be from before the last one got through.
    let still: string[] = [];
    try { still = await endedKeyPauses(app, provider, model); } finally { if (!still.length) await done(false); }
    if (!still.length) return;
    return { sent: () => { clearTimeout(timer); timer = setTimeout(() => dbEvent(() => done(true)), FIRST_TRY_MS); }, done };
  }
}

/** The one trying is done. Waiting for it counts against the caller's own time, like the wait in the minute queue. */
function ended(other: Promise<void>, { signal, deadline }: { signal?: AbortSignal; deadline?: number }) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const late = deadline === undefined ? undefined : setTimeout(() => stop(new AiRateLimitWaitExpired()), Math.max(0, deadline - Date.now()));
    const abort = () => stop(deadline !== undefined && signal!.reason?.name === "TimeoutError" ? new AiRateLimitWaitExpired() : signal!.reason);
    const clear = () => { clearTimeout(late); signal?.removeEventListener("abort", abort); };
    const stop = (why: unknown) => { clear(); reject(why); };
    signal?.addEventListener("abort", abort, { once: true });
    void other.then(() => { clear(); resolve(); });
  });
}
