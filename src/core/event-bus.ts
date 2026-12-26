// The argument types belong to each event; whoever listens names them.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Listener = (...args: any[]) => unknown;
type Entry = { fn: Listener; once: boolean };

/**
 * What happens inside the process (`app.events`). The interface of node's EventEmitter, except that `emit` waits for its
 * listeners, one after the other: they query the database, and what comes after the event finds what they left.
 * A listener that does not have to wait for anything runs at once, as in node's.
 */
export class EventBus {
  private readonly entries = new Map<string, Entry[]>();

  private add(name: string, fn: Listener, once: boolean, first = false) {
    const list = this.entries.get(name) ?? [];
    this.entries.set(name, first ? [{ fn, once }, ...list] : [...list, { fn, once }]);
    return this;
  }
  on(name: string, fn: Listener): this { return this.add(name, fn, false); }
  once(name: string, fn: Listener): this { return this.add(name, fn, true); }
  prependListener(name: string, fn: Listener): this { return this.add(name, fn, false, true); }
  off(name: string, fn: Listener): this {
    const list = this.entries.get(name) ?? [], at = list.findLastIndex((e) => e.fn === fn);
    if (at >= 0) this.entries.set(name, list.toSpliced(at, 1));
    return this;
  }
  listenerCount(name: string): number { return this.entries.get(name)?.length ?? 0; }

  async emit(name: string, ...args: unknown[]): Promise<void> {
    for (const fn of this.take(name)) {
      const waits = fn(...args);
      if (waits instanceof Promise) await waits;
    }
  }
  /** All of them at once, without waiting: the process or the database is going away. */
  emitNow(name: string, ...args: unknown[]): void {
    for (const fn of this.take(name)) {
      const waits = fn(...args);
      if (waits instanceof Promise) waits.catch((e: unknown) => console.error(`[omem] ${name}：`, e));
    }
  }
  private take(name: string): Listener[] {
    const list = this.entries.get(name) ?? [];
    if (list.some((e) => e.once)) this.entries.set(name, list.filter((e) => !e.once));
    return list.map((e) => e.fn);
  }
}
