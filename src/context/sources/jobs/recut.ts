import type { App } from "../../../core/app.ts";
import { apart, one } from "../../../core/db.ts";
import { embedsSpace } from "../../search/vectors/embeddings.ts";
import { chatsToRecut, nextToRecut, planRecut, recutSome, type Recut } from "../chunk-index.ts";

/**
 * Chats cut an earlier way are cut again the present way (chunk.ts CHAT_CUT), one at a time and the latest first: ten
 * thousand of them are most of a day. It goes stretch by stretch, each a short write, and no faster than they get their
 * vectors, so that hardly anything is without one at any time. Nothing is kept of how far it got: a restart finds that
 * in the chats (chunk-index.ts).
 */
const PACE = {
  /** The start of the service has work of its own. */
  first: 90_000,
  /** Segments of one stretch, and the rest of the message they begin in. While they are written nobody else can write. */
  most: 50,
  /** It waits while so many of the `recent` ones it wrote have no vector: enough to keep the model busy. */
  ahead: 300,
  /** One written before them is no longer waited for: what the model refuses stays without (search/vectors/embeddings.ts). */
  recent: 600,
  /** Between two stretches, at least; one that took long is followed by twice that. */
  rest: 100,
  /** How often to ask whether the vectors are there. */
  poll: 5_000,
  /** With none left, or only ones that fail: other libraries may still bring some (peers/pull.ts). */
  idle: 30 * 60_000,
  /** Told of each chat that is done. */
  done: (_id: string): void => {},
};

export function startRecut(app: App, pace: Partial<typeof PACE> = {}): { stop: () => Promise<void> } {
  const p = { ...PACE, ...pace }, failed = new Set<string>();
  let timer: NodeJS.Timeout | undefined, working: Promise<number> | undefined, stopped = false;
  let chat: string | undefined, plan: Recut | null | undefined, left = 0;
  /** `bare`: without a vector, when it was last looked at. */
  let written: { id: number; spaceId: string; bare: boolean }[] = [];
  const ahead = () => written.filter((w) => w.bare).length >= p.ahead;

  /** One stretch, unless those before it still wait for their vectors. Returns how long to wait then. */
  const step = async (): Promise<number> => {
    written = written.slice(-p.recent);
    if (ahead()) for (const w of written) if (w.bare) w.bare = embedsSpace(app, w.spaceId) && !!(await one<{ bare: number }>(app.db, "select embedding is null bare from chunks where id = ?", w.id))?.bare;
    if (ahead()) return p.poll;
    chat ??= await nextToRecut(app, failed);
    if (!left) {
      left = await chatsToRecut(app);
      if (chat) console.log(`[omem] 有 ${left} 个群聊还是按旧的切法分的段，在后台逐个重新分`);
    }
    if (!chat) {
      if (left && !failed.size) console.log("[omem] 群聊都重新分好段了");
      left = 0;
      failed.clear();
      return p.idle;
    }
    const at = performance.now(), now = chat;
    try {
      plan ??= await planRecut(app, now);
      const r = plan && await recutSome(app, plan, p.most);
      if (r) for (const id of r.added) written.push({ id, spaceId: plan!.chat.spaceId, bare: true });
      if (!plan || r?.done) { p.done(now); chat = undefined; }
      // Something was said in it meanwhile: it is read again.
      if (!r || r.done) plan = undefined;
    } catch (e) {
      if (stopped) return 0;
      console.warn(`[omem] 群聊 ${now} 没能重新分段，先做别的：`, (e as Error).message);
      failed.add(now);
      chat = plan = undefined;
    }
    return Math.max(p.rest, 2 * (performance.now() - at));
  };
  const next = (ms: number) => {
    if (!stopped) timer = setTimeout(() => {
      working = apart(step);
      working.then(next, (e) => { console.warn("[omem] 给群聊重新分段停了一下：", (e as Error).message); next(p.idle); });
    }, ms).unref();
  };
  const stop = async () => {
    stopped = true;
    clearTimeout(timer);
    await working?.catch(() => {});
  };
  app.events.once("close", stop);
  next(p.first);
  return { stop };
}
