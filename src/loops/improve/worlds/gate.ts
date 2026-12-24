/** `n` at a time, in order. */
export function gate(n: number) {
  const waiting: (() => void)[] = [];
  let free = n;
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (free) free--; else await new Promise<void>((go) => waiting.push(go));
    try { return await work(); } finally { const next = waiting.shift(); if (next) next(); else free++; }
  };
}
