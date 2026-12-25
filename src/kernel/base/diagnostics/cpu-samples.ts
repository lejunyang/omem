import type { Profiler } from "node:inspector";

/** Held this long without a break: listed on its own, like the loop monitor's stalls. */
const HELD_MS = 200;

type Where = { fn: string; file: string };
export type Sampled = {
  seconds: number;
  /** The thread's time: idle, collecting garbage, in queries, and in anything else. */
  idleMs: number; gcMs: number; sqlMs: number; otherMs: number;
  /** The function of omem's own that the time was spent under (its callees outside omem and the database entry included). */
  functions: (Where & { ms: number; sqlMs: number })[];
  /** What set it going: the outermost function of omem's on the stack. */
  startedBy: (Where & { ms: number })[];
  held: { atMs: number; ms: number; top: (Where & { ms: number })[] }[];
};

/** A CPU profile as omem's own functions and milliseconds: names and files only, nothing a function was called with. */
export function summarize(profile: Profiler.Profile, root: string): Sampled {
  const base = root.replace(/\\/g, "/").replace(/\/?$/, "/");
  const nodes = new Map(profile.nodes.map((n) => [n.id, n]));
  const parent = new Map<number, number>();
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  // Thousands of frames, a few hundred files: this runs on the thread that was sampled.
  const files = new Map<string, string | null>();
  const fileOf = (url: string) => {
    let file = files.get(url);
    if (file === undefined) {
      const path = decodeURIComponent(url).replace(/^file:\/\//, "").replace(/^\/([A-Za-z]:)/, "$1");
      files.set(url, (file = path.startsWith(base) && !path.includes("/node_modules/") ? path.slice(base.length) : null));
    }
    return file;
  };
  type Kind = "idle" | "gc" | "sql" | "other";
  const read = (id: number): { kind: Kind; own: Where | null; first: Where | null } => {
    const leaf = nodes.get(id)!.callFrame.functionName;
    if (leaf === "(idle)") return { kind: "idle", own: null, first: null };
    let kind: Kind = leaf === "(garbage collector)" ? "gc" : "other", own: Where | null = null, first: Where | null = null;
    for (let at: number | undefined = id; at; at = parent.get(at)) {
      const f = nodes.get(at)!.callFrame, file = fileOf(f.url);
      if (!file) continue;
      if (/(^|\/)core\/db\.[jt]s$/.test(file)) { if (kind !== "gc") kind = "sql"; continue; }
      if (/\/diagnostics\/loop-monitor\.[jt]s$/.test(file)) continue;
      const where = { fn: f.functionName || "（匿名）", file: `${file}:${f.lineNumber + 1}` };
      own ??= where;
      first = where;
    }
    return { kind, own, first };
  };
  const known = new Map<number, ReturnType<typeof read>>();
  const total = { idle: 0, gc: 0, sql: 0, other: 0 };
  const byFn = new Map<string, Where & { ms: number; sqlMs: number }>(), byFirst = new Map<string, Where & { ms: number }>();
  const add = <T extends Where & { ms: number }>(to: Map<string, T>, w: Where, ms: number, fresh: T) => {
    const key = `${w.fn} ${w.file}`;
    const have = to.get(key) ?? fresh;
    have.ms += ms;
    to.set(key, have);
    return have;
  };
  const held: Sampled["held"] = [];
  let run: { at: number; ms: number; by: Map<string, Where & { ms: number }> } | null = null, clock = 0;
  const close = () => {
    if (run && run.ms >= HELD_MS) held.push({ atMs: Math.round(run.at), ms: Math.round(run.ms), top: ranked(run.by, 3) });
    run = null;
  };
  (profile.samples ?? []).forEach((id, i) => {
    // The time until the next sample belongs to this one.
    const ms = Math.max(0, (profile.timeDeltas![i + 1] ?? 0) / 1000);
    let s = known.get(id);
    if (!s) known.set(id, (s = read(id)));
    total[s.kind] += ms;
    if (s.kind === "idle") close();
    else {
      run ??= { at: clock, ms: 0, by: new Map() };
      run.ms += ms;
      const own = s.own ?? { fn: s.kind === "gc" ? "（垃圾回收）" : "（omem 之外）", file: "" };
      add(run.by, own, ms, { ...own, ms: 0 });
      const f = add(byFn, own, ms, { ...own, ms: 0, sqlMs: 0 });
      if (s.kind === "sql") f.sqlMs += ms;
      if (s.first) add(byFirst, s.first, ms, { ...s.first, ms: 0 });
    }
    clock += ms;
  });
  close();
  return {
    seconds: Math.round((profile.endTime - profile.startTime) / 1e6),
    idleMs: Math.round(total.idle), gcMs: Math.round(total.gc), sqlMs: Math.round(total.sql), otherMs: Math.round(total.other),
    functions: ranked(byFn, 40).map((f) => ({ ...f, sqlMs: Math.round(f.sqlMs) })),
    startedBy: ranked(byFirst, 20),
    held: held.sort((a, b) => b.ms - a.ms).slice(0, 20),
  };
}

const ranked = <T extends { ms: number }>(by: Map<string, T>, keep: number): T[] =>
  [...by.values()].sort((a, b) => b.ms - a.ms).slice(0, keep).map((x) => ({ ...x, ms: Math.round(x.ms) }));
