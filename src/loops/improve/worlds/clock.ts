/**
 * The clock of a replay (docs/v2/loops/worlds.md 第 5 节): `Date` starts at the moment the library was frozen for
 * and moves on from there. Timers keep running in real time, and so does what another program does by itself
 * (an agent's own idea of today, git unless it is given dates).
 */
export function shiftClock(at: string) {
  const Real = globalThis.Date, offset = Real.parse(at) - Real.now();
  if (Number.isNaN(offset)) throw new Error(`不是一个时刻：${at}`);
  const now = () => Real.now() + offset;
  const shifted = new Proxy(Real, {
    construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [now()], newTarget) as object,
    apply: () => new Real(now()).toString(),
    get: (target, key, receiver) => (key === "now" ? now : Reflect.get(target, key, receiver)),
  });
  Real.prototype.constructor = shifted;
  globalThis.Date = shifted;
}

/** The time it really is, whatever the clock was set to: for what is kept outside the library. */
export const realNow = () => new Date(performance.timeOrigin + performance.now()).toISOString();
