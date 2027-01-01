import type { App } from "../../../core/app.ts";
import { dbAfter } from "../../../core/db.ts";

/**
 * 补算向量按类轮流（docs/v2/context/recall.md）。一类一条队，一圈里有活的队各算一批：片段积压几十万条时，
 * 刚改的一页和一条新记忆也只等一圈。
 */
export type EncodeQueue = {
  id: string;
  /** 状态和设置页上的名字。 */
  label: string;
  /** 这一类现在算不算，不写就是一直算。 */
  on?(): boolean;
  /** 取一批（`size` 段文字上下）、算完、写回，返回处理了几条，0 是眼下没有能算的。没活的时候也常被问到，要便宜。 */
  step(app: App, size: number): Promise<number>;
  /** 还差几条。`spaces` 是向量服务能看的空间，不给就是全部。 */
  left(app: App, spaces?: readonly string[]): Promise<number>;
};

const queues = new Map<string, EncodeQueue>();
/** 一圈里的先后就是登记的先后。 */
export function encodeInTurn(...added: EncodeQueue[]) { for (const q of added) queues.set(q.id, q); }
const open = () => [...queues.values()].filter((q) => q.on?.() ?? true);

/** 每条队还差几条，关着的不在里面。 */
export async function encodeLeft(app: App, spaces?: readonly string[]): Promise<{ id: string; label: string; pending: number }[]> {
  const out = [];
  for (const q of open()) out.push({ id: q.id, label: q.label, pending: await q.left(app, spaces) });
  return out;
}

const BATCH = 32;
/** 两批之间让一让别人；别的队有活时，没活的那条隔多久再问；都没活时隔多久再看；服务连不上时整体停多久。 */
const GAP = 10, REST = 5_000, IDLE = 30_000, PAUSE = 30_000;

const paused = new WeakMap<App, number>();
export const pauseEncoding = (app: App) => { paused.set(app, Date.now() + PAUSE); };
export const resumeEncoding = (app: App) => { paused.delete(app); };
/** 还要停多少毫秒，没停是 0。 */
export const encodingPaused = (app: App) => Math.max(0, (paused.get(app) ?? 0) - Date.now());

/** 一圈一圈算到各队都没活（设置向导、评测用的库），返回一共处理了几条。服务连不上就停在那里。 */
export async function encodeAll(app: App, size = BATCH, progress?: (done: number) => void): Promise<number> {
  let done = 0;
  for (let busy = open(); busy.length;) {
    const still: EncodeQueue[] = [];
    for (const q of busy) {
      const n = await q.step(app, size);
      if (!n) continue;
      still.push(q);
      progress?.(done += n);
    }
    busy = still;
  }
  return done;
}

/** 服务里一直转着，到库关上为止。停过以后从下一条队接着来：总连不上的那一批不会让别的队一直轮不到。 */
export function startEncoding(app: App) {
  let closed = false, wake = () => {}, timer: ReturnType<typeof setTimeout> | undefined;
  const wait = (ms: number) => closed ? undefined : new Promise<void>((go) => { wake = go; timer = setTimeout(go, ms); timer.unref(); });
  app.events.once("close", () => { closed = true; clearTimeout(timer); wake(); });
  /** 到什么时候再问它有没有活。 */
  const resting = new Map<EncodeQueue, number>();
  const batch = async (q: EncodeQueue) => {
    try {
      // 一批占自己的一轮：取来的和写回的之间，要核对模型没换。
      const n = await dbAfter(() => q.step(app, BATCH));
      if (!n) resting.set(q, Date.now() + REST);
      return n;
    } catch (e) {
      if (!closed) console.warn(`[omem] ${q.label}的向量没有算成：`, (e as Error).message);
      resting.set(q, Date.now() + IDLE);
      return 0;
    }
  };
  const round = async () => {
    await wait(3000);
    while (!closed) {
      let busy = false;
      for (const q of open()) {
        if (closed || (resting.get(q) ?? 0) > Date.now()) continue;
        const n = await batch(q), held = encodingPaused(app);
        if (!n && !held) continue;
        busy = true;
        await wait(held || GAP);
      }
      if (!busy) await wait(IDLE);
    }
  };
  void round();
}
