import { dbTurn } from "../../../core/db.ts";
import { gate } from "./gate.ts";
import { runInWorld, type Settings, type WorldJob } from "./host.ts";
import type { JobName, JobOutput } from "./inside.ts";
import { openResult, type ResultKind } from "./results.ts";

/** One way omem is set up; `config` as in config.json, a section given takes the place of the whole one. */
export type Setup = { name: string; config?: Settings };
export type SuiteBase = Pick<WorldJob, "home" | "keys" | "timeoutMs"> & {
  /** The library's own time: when it was frozen. */
  at: string;
  /** Where what it comes to is kept (results.ts), and of which frozen library. */
  evals: string; world: string | null;
  /** The first is what the others are compared with, and what every examination and judgement is held with. */
  setups: Setup[];
  /** How often each goes through all of it, and replays going at once. */
  runs: number; parallel: number;
};
export type Replayed<N extends JobName> = { out: string; output: JobOutput<N>; ms: number };

/** What every evaluation made of replays does the same: a result of its own, so many replays at once, and one that did not go through noted and left out. */
export function openSuite(o: SuiteBase, kind: ResultKind, title: string, names = o.setups.map((s) => s.name)) {
  const { home, keys, timeoutMs, at } = o, result = openResult(o.evals, { kind, title, world: o.world, at, setups: names }), slot = gate(o.parallel), notes: string[] = [];
  return {
    result, notes,
    /** `n`: which of the setup's runs it belongs to, from 1. */
    replay: <N extends JobName>(what: string, setup: Setup, n: number, job: Pick<WorldJob<N>, "name" | "params"> & Partial<Pick<WorldJob, "home" | "at" | "keep" | "keys">>): Promise<Replayed<N> | null> => slot(async () => {
      const out = result.replay(what, setup.name, n), r = await runInWorld<N>({ home, at, keys, timeoutMs, config: setup.config, ...job, out } as WorldJob<N>);
      if (r.status === "done") return { out, output: r.output!, ms: r.ms };
      notes.push(`“${setup.name}”第 ${n} 次的“${what}”没跑完，没算进去：${r.error}`);
      return null;
    }),
    /** `work` for every setup as many times as asked; what comes back is by setup, then by run. */
    each: <S, T>(setups: readonly S[], work: (setup: S, n: number) => Promise<T>): Promise<T[][]> =>
      Promise.all(setups.map((s) => Promise.all(Array.from({ length: o.runs }, (_, i) => dbTurn(() => work(s, i + 1)))))).catch((e) => { result.fail(e as Error); throw e; }),
  };
}
