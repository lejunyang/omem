import { seqFlatMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import type { RoleName } from "../../../../core/config.ts";
import { one } from "../../../../core/db.ts";
import { ABOUT_CHARS, formatLessons, lessonsOfTask, standingLessons } from "../../../../kernel/agent/run/lessons.ts";
import { findAgentSpec } from "../../../../kernel/agent/prompt/specs.ts";
import { spacesWithCapability } from "../../../../kernel/identity/capabilities.ts";
import { passiveBlock, passiveRecall } from "../../../../context/memory/passive.ts";
import { inForce } from "./known.ts";

/** Something said or asked for, and the memories that should come with it. */
export type RecallCase = {
  id: string;
  text: string;
  userId: string;
  spaceId: string;
  /** Said in a conversation, which carries every preference; otherwise the task of a run, told what is close to it. */
  chat?: boolean;
  /** The profile or built-in role it went to; the main assistant when left out. */
  agent?: string;
  /** Nothing: it should come with none. */
  want: string[];
};

/** Two ways in: `told` with the instructions (preferences and experience), `passive` with the message (close to it). */
export const ROUTES = ["told", "passive"] as const;
export type Route = (typeof ROUTES)[number];
export type Carried = {
  id: string;
  /** The ones wanted, as their versions in force; null when none of them is any more, which says nothing about carrying. */
  want: string[] | null;
} & Record<Route, { ids: string[]; chars: number }>;

/**
 * What a run would be given for it, chosen by the functions the runs use themselves (kernel/agent/run/lessons.ts,
 * context/memory/passive.ts) for the first thing said in a new conversation or for a new task. They record nothing:
 * the runs do that. Memories long carried and never used are left out by the time it is now, so a frozen library is
 * measured on its own clock (jobs/memory-recall.ts).
 */
export async function carried(app: App, c: RecallCase): Promise<Carried> {
  const own = c.agent ?? "assistant", spec = c.agent ? findAgentSpec(app, c.agent) : null;
  const told = c.chat ? await standingLessons(app, c.spaceId, c.userId, [own], true)
    : await lessonsOfTask(app, { role: spec ? "assistant" : own as RoleName, spec: spec ?? undefined, spaceId: c.spaceId, userId: c.userId, task: c.text });
  const hits = await passiveRecall(app, { text: c.chat ? c.text : c.text.slice(0, ABOUT_CHARS), sourceSpaces: [c.spaceId], spaces: await spacesWithCapability(app, c.userId, "memories.view"),
    userId: c.userId, spec: own, home: c.spaceId, exclude: new Set(told.ids) });
  const want = [...new Set(await seqFlatMap(c.want, async id => await inForce(app, id) ?? []))];
  return {
    id: c.id, want: c.want.length && !want.length ? null : want,
    told: { ids: told.ids, chars: formatLessons(told, true).length },
    passive: { ids: hits.map(h => h.memory.id), chars: (await passiveBlock(hits, c.chat ? "这条消息" : "这次任务", true, app)).length },
  };
}

/** Sums over the cases, so that several measurements can be put together. */
export type Brought = {
  /** For the ones something was wanted for: how many came, how many of them were wanted, and their length. */
  came: number; right: number; chars: number;
  /** For the ones nothing was wanted for: how many came all the same, for how many of them, and their length. */
  idle: { came: number; cases: number; chars: number };
};
export type RecallScore = {
  /** Cases something was wanted for, and how many memories that was. */
  asked: number; wanted: number;
  /** Cases nothing should have come with. */
  quiet: number;
  /** Cases left out: what they wanted has been taken back since. */
  gone: number;
  all: Brought;
} & Record<Route, Brought>;

const none = (): Brought => ({ came: 0, right: 0, chars: 0, idle: { came: 0, cases: 0, chars: 0 } });

export function scoreRecall(list: Carried[]): RecallScore {
  const score: RecallScore = { asked: 0, wanted: 0, quiet: 0, gone: 0, all: none(), told: none(), passive: none() };
  const count = (b: Brought, want: string[], ids: string[], chars: number) => {
    if (want.length) { b.came += ids.length; b.right += ids.filter(id => want.includes(id)).length; b.chars += chars; }
    else { b.idle.came += ids.length; b.idle.cases += ids.length ? 1 : 0; b.idle.chars += chars; }
  };
  for (const { want, told, passive } of list) {
    if (!want) { score.gone++; continue; }
    if (want.length) { score.asked++; score.wanted += want.length; } else score.quiet++;
    count(score.told, want, told.ids, told.chars);
    count(score.passive, want, passive.ids, passive.chars);
    count(score.all, want, [...told.ids, ...passive.ids], told.chars + passive.chars);
  }
  return score;
}

/** Memories in force that have no vector: what comes with a message is chosen by vectors alone, so these never do. */
export const unvectored = async (app: App) => (await one<{ n: number }>(app.db, "select count(distinct item) n from search_rows where kind = 'memory' and part = 'body' and live = 1 and embedding is null"))!.n;
