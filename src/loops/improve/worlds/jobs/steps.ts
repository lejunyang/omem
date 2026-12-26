import { one } from "../../../../core/db.ts";
import { createRun, type Run, type RunKind } from "../../../../kernel/agent/run/runs.ts";
import type { World } from "../inside.ts";

/** At which step a long job stopped, and by what: a limit it was given, the time, or something that went wrong. */
export type Stop<S extends string> = { step: S; by: "pages" | "time" | "error"; why: string };

/**
 * Runs `work`, which says what step it goes on to and may say itself that it stops. Out of time, or gone wrong on the
 * way, it is where it was: the caller still hands in what there is.
 */
export async function byStep<S extends string>(soon: AbortSignal, first: S, work: (enter: (next: S) => void) => Promise<Stop<S> | null>): Promise<Stop<S> | null> {
  let step = first;
  const cut = new Promise<never>((_, fail) => soon.addEventListener("abort", () => fail(soon.reason), { once: true }));
  cut.catch(() => {});
  try { return await Promise.race([work(next => { soon.throwIfAborted(); step = next; }), cut]); }
  catch (e) { return soon.aborted ? { step, by: "time", why: "到时间了" } : { step, by: "error", why: (e as Error).message }; }
}

/** Waits until none of these is queued or running in the space: one may set off the next. */
export async function settled({ app, done }: World, spaceId: string, kinds: RunKind[]) {
  const running = () => one<Pick<Run, "id">>(app.db, "select id from runs where space_id = ? and kind in (select value from json_each(?)) and status in ('queued','running') limit 1", spaceId, JSON.stringify(kinds));
  for (let r = await running(); r; r = await running()) await done(r);
}

/** The folders put in order. It goes on by itself, a run a round, while there is something left to move. */
export async function tidy(world: World, spaceId: string, userId: string) {
  await world.done(await createRun(world.app, { kind: "wiki-organize", spaceId, title: "整理 Wiki 目录", userId }));
  await settled(world, spaceId, ["wiki-organize"]);
}
