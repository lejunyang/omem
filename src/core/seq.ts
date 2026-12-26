/**
 * The array methods with a callback that has to be waited for, one element after the other: `await seqMap(rows, (r) => view(app, r))`.
 * For elements that do not touch each other's data and are many, `Promise.all` is quicker; in a turn each then takes
 * one of its own (kernel/db/turn.ts).
 */
type Each<T, U> = (value: T, index: number) => U | Promise<U>;
type Items<T> = Iterable<T>;

export async function seqMap<T, U>(items: Items<T>, fn: Each<T, U>): Promise<U[]> {
  const out: U[] = [];
  let i = 0;
  for (const x of items) out.push(await fn(x, i++));
  return out;
}
type One<R> = R extends readonly (infer V)[] ? V : R;
export async function seqFlatMap<T, R>(items: Items<T>, fn: Each<T, R>): Promise<One<R>[]> { return (await seqMap(items, fn)).flat() as One<R>[]; }
export async function seqEach<T>(items: Items<T>, fn: Each<T, unknown>): Promise<void> {
  let i = 0;
  for (const x of items) await fn(x, i++);
}
export async function seqFilter<T>(items: Items<T>, fn: Each<T, unknown>): Promise<T[]> {
  const out: T[] = [];
  let i = 0;
  for (const x of items) if (await fn(x, i++)) out.push(x);
  return out;
}
export async function seqFind<T>(items: Items<T>, fn: Each<T, unknown>): Promise<T | undefined> {
  let i = 0;
  for (const x of items) if (await fn(x, i++)) return x;
  return undefined;
}
export async function seqFindIndex<T>(items: Items<T>, fn: Each<T, unknown>): Promise<number> {
  let i = 0;
  for (const x of items) { if (await fn(x, i)) return i; i++; }
  return -1;
}
export async function seqFindLast<T>(items: Items<T>, fn: Each<T, unknown>): Promise<T | undefined> {
  const all = [...items];
  for (let i = all.length - 1; i >= 0; i--) if (await fn(all[i], i)) return all[i];
  return undefined;
}
export async function seqSome<T>(items: Items<T>, fn: Each<T, unknown>): Promise<boolean> { return (await seqFindIndex(items, fn)) >= 0; }
export async function seqEvery<T>(items: Items<T>, fn: Each<T, unknown>): Promise<boolean> {
  let i = 0;
  for (const x of items) if (!(await fn(x, i++))) return false;
  return true;
}
export async function seqReduce<T, A>(items: Items<T>, fn: (acc: A, value: T, index: number) => A | Promise<A>, first: A): Promise<A> {
  let acc = first, i = 0;
  for (const x of items) acc = await fn(acc, x, i++);
  return acc;
}
/** `items?.map(…)` with a callback to wait for: nothing for nothing. */
export async function maybe<T, U>(value: T, fn: (value: NonNullable<T>) => U | Promise<U>): Promise<U | undefined> { return value == null ? undefined : fn(value); }
/** `text.replace(re, fn)` with an `fn` that has to be waited for: `match`, its groups, where it was. */
// The groups' and the offset's types belong to each expression, as in `replace`.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function seqReplace(text: string, re: RegExp, fn: (match: string, ...rest: any[]) => string | Promise<string>): Promise<string> {
  const found = re.global ? [...text.matchAll(re)] : [re.exec(text)].filter((m) => m !== null);
  let out = "", at = 0;
  for (const m of found) { out += text.slice(at, m.index) + (await fn(m[0], ...m.slice(1), m.index)); at = m.index + m[0].length; }
  return out + text.slice(at);
}
