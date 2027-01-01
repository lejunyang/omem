import type { App } from "../../../core/app.ts";
import { tx } from "../../../core/db.ts";
import { seqEach } from "../../../core/seq.ts";

/** 第一次被退以后隔多久再试，之后每次隔多几倍，最长隔多久。 */
const FIRST = 10 * 60_000, TIMES = 6, LONGEST = 24 * 3600_000;
type Held = { until: number; wait: number; reason: string };

/** 一条队里服务不收的那几条，隔一阵单独再试。记在跟着内容变的 `key` 上，改过的就是新的一条。只在内存里，重启以后各再试一次。 */
export class Refused {
  private readonly held = new Map<string, Held>();
  /** 最近取的一批是单独再试的。下一批让给没被退过的。 */
  retrying = false;

  /** 取一批时多取这么多，去掉还在等的仍然够一批。 */
  get size() { return this.held.size; }
  /** 最近一次不收的理由。 */
  get reason() { return [...this.held.values()].at(-1)?.reason; }

  /** 取来的行里这一批该送的。 */
  pick<T>(rows: readonly T[], key: (row: T) => string, limit: number): T[] {
    const again = this.due(rows, key);
    return again === undefined ? this.fresh(rows, key).slice(0, limit) : [again];
  }
  /** 到时候该再试的一条：单独成一批，不拖累别的。 */
  due<T>(rows: readonly T[], key: (row: T) => string): T | undefined {
    const at = Date.now();
    const again = this.retrying || !this.held.size ? undefined : rows.find((r) => (this.held.get(key(r))?.until ?? Infinity) <= at);
    this.retrying = again !== undefined;
    return again;
  }
  /** 没被退过的。 */
  fresh<T>(rows: readonly T[], key: (row: T) => string): readonly T[] {
    return this.held.size ? rows.filter((r) => !this.held.has(key(r))) : rows;
  }

  note(key: string, got: Float32Array | Error | null) {
    if (!(got instanceof Error)) {
      // 服务改主意了，别的也不用再等。
      if (this.held.has(key)) this.held.clear();
      return;
    }
    const at = Date.now(), wait = Math.min(LONGEST, (this.held.get(key)?.wait ?? FIRST / TIMES) * TIMES);
    // 早该再试却一直没取到的，那一行已经改了或者删了。
    for (const [k, h] of this.held) if (h.until + LONGEST < at) this.held.delete(k);
    this.held.delete(key);
    this.held.set(key, { until: at + wait, wait, reason: got.message });
  }
}

/** 一段一个结果，服务不收的是它的理由；整批没成是空。 */
export type Encode = (texts: string[]) => Promise<(Float32Array | Error)[] | null>;

/** 写回算好的一批，服务不收的记下来。`write` 要核对内容没变：算的这会儿改过的，这次的结果不要，留到下一轮。 */
export async function storeBatch<T>(app: App, refused: Refused, rows: readonly T[], key: (row: T) => string, got: readonly (Float32Array | Error)[], write: (row: T, vector: Float32Array) => Promise<unknown>) {
  await tx(app.db, () => seqEach(rows, async (r, i) => { const v = got[i]; if (!(v instanceof Error)) await write(r, v); }));
  rows.forEach((r, i) => refused.note(key(r), got[i]));
  return rows.length;
}

const kept = new WeakMap<App, { model: string; queues: Map<string, Refused> }>();
/** 换了模型就从头记，另一家收不收要另看。 */
export function refusedBy(app: App, model: string, queue: string): Refused {
  let k = kept.get(app);
  if (k?.model !== model) kept.set(app, (k = { model, queues: new Map() }));
  let r = k.queues.get(queue);
  if (!r) k.queues.set(queue, (r = new Refused()));
  return r;
}
export const refusedNow = (app: App, queue: string) => kept.get(app)?.queues.get(queue);
export const forgetRefused = (app: App) => { kept.delete(app); };
