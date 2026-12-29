import { localStamp, truncate } from "../../core/util.ts";
import { badness, comparesChange, dataTime, describeOutput, outputHolds, type OutputCondition, type ScriptArgs, type TemporaryScript } from "../../kernel/runs/script-watch.ts";

/**
 * What the checks of a script come to (docs/v2/loops/script-wake.md): each is put to the condition in its turn, and
 * the state says whether the agent is to be woken. The time of a check comes with it, so that going through the kept
 * ones again (`replay`) takes the very steps the watch takes.
 */
export type OnScript = {
  script: string; args: ScriptArgs; everyMs: number; when: OutputCondition; times: number; until: string; spaceId: string;
  /** Scoped to this wake, including its history when trying new conditions. */
  temporary?: TemporaryScript & { version: string };
  /** Holds when there is enough in an output to judge by; one without counts neither way. */
  enough?: OutputCondition;
  /** Where the output says what time its data is from (`json.<path>`): the same data is never counted twice. */
  dataAt?: string;
  /** Goes on after waking. `worse`: when to wake again though it is not over; `againMs`: and at the latest after this long. */
  keep?: { worse?: OutputCondition; againMs: number };
};
/** One run of the script. `everyMs`: the interval it was made at; `output`: what it printed, or why it did not run. */
export type Check = { at: string; everyMs: number; ok: boolean; output: string };
/** `repeat`: the data of the check before it; `late`: older data than was already seen. Neither counts, like `thin`. */
export type Judged = "met" | "unmet" | "failed" | "thin" | "repeat" | "late";
export type ScriptState = {
  checks: number; hits: number; misses: number; fails: number; wakes: number; since: string;
  /** How many had too little to judge by, brought data that was already seen, and came after a break. */
  thin: number; repeats: number; lates: number; gaps: number;
  version?: string;
  /** The first output, whole: what `changed` compares with. Kept only for a condition that asks. */
  baseline?: string;
  /** Not in the library yet: the owner has the card. */
  waiting?: boolean;
  last?: { at: string; everyMs: number };
  /** The newest time the data gave for itself, when it was first seen, and the checks in a row since that brought nothing newer. `told`: the agent knows it stands still. */
  data?: { time: number; seen: string; same: number; told?: boolean };
  /** When the checks in a row that met the condition began, and those that did not. */
  hitAt?: string; missAt?: string;
  /** `keep`: the agent was woken for it and it is not over. `worse` is where that stands, `turns` the checks in a row that say otherwise. */
  bad?: { since: string; told: string; worse: boolean; turns: number; output?: string };
  worst?: { at: string; text: string; score?: number };
  /** `keep`: the agent knows that the script does not work. */
  brokenTold?: boolean;
};
export type Fire = { kind: "met" | "worse" | "again" | "over" | "broken" | "still"; text: string };

const FAILS = 3;
/** Two checks further apart than this many intervals are not in a row: the service was down in between. */
const GAP = 3;
/** Data that did not move for this long, over at least FAILS checks, is worth a word: what is watched has stopped. */
const STILL = 30 * 60_000;
/** What the agent is given of an output. */
export const MATERIAL = 4000;

export const fresh = (since: string): ScriptState => ({ checks: 0, hits: 0, misses: 0, fails: 0, wakes: 0, since, thin: 0, repeats: 0, lates: 0, gaps: 0 });
export const conditionText = (w: Pick<OnScript, "when" | "times">) => `${describeOutput(w.when)}${w.times > 1 ? `（连续 ${w.times} 次）` : ""}`;

const ms = Date.parse;

/** One check put into the state: whether it met the condition, that it does not count, or why it says nothing (`text`). */
function noted(was: ScriptState, w: OnScript, c: Check): { s: ScriptState; judged: Judged; text: string } {
  const { at, output } = c;
  const gap = !!was.last && ms(at) - ms(was.last.at) > GAP * Math.max(was.last.everyMs, w.everyMs);
  const s = !gap ? was : { ...was, hits: 0, misses: 0, fails: 0, ...(was.bad ? { bad: { ...was.bad, turns: 0 } } : {}), ...(was.data ? { data: { ...was.data, same: 0 } } : {}) };
  const time = c.ok && w.dataAt ? dataTime(output, w.dataAt) : undefined, timeless = !!w.dataAt && time === undefined;
  const old = time === undefined || !s.data || time > s.data.time ? undefined : time === s.data.time ? "repeat" as const : "late" as const;
  const enough = !c.ok || timeless || old ? undefined : !w.enough || outputHolds(w.enough, output, s.baseline);
  const met = enough ? outputHolds(w.when, output, s.baseline) : undefined;
  const judged: Judged = old ?? (enough === false ? "thin" : met === undefined ? "failed" : met ? "met" : "unmet");
  const held = !!old || judged === "thin", ok = judged !== "failed", said = output || "（没有输出）";
  const score = met && w.keep ? badness(w.when, output) : undefined;
  return {
    judged,
    text: ok || !c.ok ? said : timeless ? `输出里没有数据时间 ${w.dataAt!.slice(5)}：${said}` : `输出里没有条件要看的值：${said}`,
    s: {
      ...s, waiting: false, checks: s.checks + 1, last: { at, everyMs: c.everyMs },
      // One that does not count leaves a row as it is; a check that did not work ends it.
      hits: met ? s.hits + 1 : held ? s.hits : 0,
      misses: met === false ? s.misses + 1 : held ? s.misses : 0,
      fails: ok ? 0 : s.fails + 1,
      thin: s.thin + Number(judged === "thin"), repeats: s.repeats + Number(old === "repeat"), lates: s.lates + Number(old === "late"), gaps: s.gaps + Number(gap),
      ...(time !== undefined && ok ? { data: old ? { ...s.data!, same: s.data!.same + 1 } : { time, seen: at, same: 0 } } : {}),
      ...(met && !s.hits ? { hitAt: at } : {}),
      ...(met === false && !s.misses ? { missAt: at } : {}),
      ...(ok ? { brokenTold: undefined } : {}),
      ...(met && w.keep && (!s.worst || (!s.hits && !s.bad) || !(score! < s.worst.score!)) ? { worst: { at, text: truncate(output, MATERIAL), score } } : {}),
      baseline: s.baseline ?? (met !== undefined && comparesChange(w.when) ? output : undefined),
    },
  };
}

type Step = { s: ScriptState; fire?: Fire };

/** One check: the state after it, and why the agent is to be woken, if it is. `zone`: the clock the words go by. */
export function judge(zone: string, was: ScriptState, w: OnScript, c: Check): Step & { judged: Judged; text: string } {
  const r = noted(was, w, c), { s } = r, clock = (at: string) => localStamp(at, zone);
  const met = (): Fire => ({ kind: "met", text: `脚本「${w.script}」的输出满足条件：${conditionText(w)}` });
  const broken = !w.temporary && s.fails >= FAILS && !s.brokenTold
    ? { s: { ...s, brokenTold: true }, fire: { kind: "broken" as const, text: `脚本「${w.script}」连续 ${s.fails} 次没给出能判断的结果：${truncate(r.text, 300)}` } } : undefined;
  const still = !w.temporary && s.data && !s.data.told && s.data.same >= FAILS && ms(c.at) - ms(s.data.seen) >= STILL
    ? { s: { ...s, data: { ...s.data, told: true } }, fire: { kind: "still" as const, text: `脚本「${w.script}」给的数据停了：${clock(s.data.seen)} 以后没有更新过，之后又查了 ${s.data.same} 次` } } : undefined;
  const step = !w.keep ? s.hits >= w.times ? { s, fire: met() } : broken ?? still ?? { s } : broken ?? still ?? follow(s, w, c, r.judged, clock, met);
  return { ...r, ...step };
}

/** What a check says of something that is watched on: a reason to wake the agent, or nothing it does not know. */
function follow(s: ScriptState, w: OnScript, c: Check, judged: Judged, clock: (at: string) => string, met: () => Fire): Step {
  const { worse, againMs } = w.keep!;
  if (judged === "unmet") return s.bad && s.misses >= w.times
    ? { s: { ...s, bad: undefined }, fire: { kind: "over", text: `恢复了：${clock(s.bad.since)} 开始的异常，${clock(s.missAt!)} 起不再满足「${conditionText(w)}」` } }
    : { s };
  if (judged !== "met") return { s };
  const holds = (told: string) => !!worse && outputHolds(worse, c.output, told) === true;
  const wake = (fire: Fire): Step => ({ fire, s: { ...s, bad: {
    since: s.bad?.since ?? s.hitAt!, told: c.at, worse: holds(c.output), turns: 0, output: worse && comparesChange(worse) ? c.output : undefined,
  } } });
  if (!s.bad) return s.hits >= w.times ? wake(met()) : { s };
  // `changed` in `worse` compares with what the agent was last woken for.
  const told = s.bad.output ?? c.output, is = holds(told), turns = is === s.bad.worse ? 0 : s.bad.turns + 1;
  if (is && turns >= w.times) return wake({ kind: "worse", text: `还没恢复，又变差了：${describeOutput(worse!)}（${clock(s.bad.since)} 开始异常）` });
  if (ms(c.at) - ms(s.bad.told) >= againMs) return wake({ kind: "again", text: `从 ${clock(s.bad.since)} 起一直没恢复：${conditionText(w)}` });
  return { s: { ...s, bad: { ...s.bad, ...(turns >= w.times ? { worse: is, turns: 0 } : { turns }), output: worse && comparesChange(worse) ? told : undefined } } };
}

/** `to`: the last check gone through; one that wakes once stops there. */
export type Trial = { from: string; to: string; wakes: { at: string; kind: Fire["kind"] }[]; s: ScriptState };

/**
 * The kept checks, oldest first, gone through from the start as if they had been made for `w`: when the agent would
 * have been woken, and why. Where several watches ran the same script, or it was checked more often than `w` does, the
 * checks in between are left out.
 */
export function replay(zone: string, w: OnScript, checks: Check[]): Trial {
  const wakes: Trial["wakes"] = [];
  let s = fresh(checks[0].at);
  for (const c of checks) {
    if (s.last && ms(c.at) - ms(s.last.at) < w.everyMs * 0.9) continue;
    const r = judge(zone, s, w, c);
    s = r.s;
    if (r.fire) wakes.push({ at: c.at, kind: r.fire.kind });
    if (r.fire && !w.keep) break;
  }
  return { from: checks[0].at, to: s.last!.at, wakes, s };
}
