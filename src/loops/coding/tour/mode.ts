import { seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { findSpace } from "../../../core/spaces.ts";
import type { Run } from "../../../kernel/agent/run/runs.ts";

/** `manual`: the coder records its reasons and the tour is written when someone asks for it; `off`: neither. */
export const TOUR_MODES = ["off", "manual"] as const;
export type TourMode = (typeof TOUR_MODES)[number];
const known = (v: unknown): TourMode | undefined => TOUR_MODES.find((m) => m === v);

/**
 * Whether a delegation or branch review has a code tour: what it was started with, then each
 * repository's own setting, then the default. Of several repositories one that has it is enough.
 */
export async function tourMode(app: App, root: Pick<Run, "input" | "spaceId">): Promise<TourMode> {
  const input = root.input as { tour?: unknown; repos?: string[] };
  const named = known(input.tour);
  if (named) return named;
  const standard = app.config.agents.tour.mode;
  const repos = input.repos?.length ? input.repos : root.spaceId ? [root.spaceId] : [];
  if (!repos.length) return standard;
  const modes = await seqMap(repos, async (id) => known((await findSpace(app, id))?.settings.tour) ?? standard);
  return modes.some((m) => m !== "off") ? "manual" : "off";
}

/** What the coder (or a helper coding beside it) is told when the delegation has a tour. */
export const REASONS_BRIEF = "这次交办开着代码导读：每项 `finish_task` 时用 `reasons` 记下从代码看不出来的选择（为什么这么写、没选什么），最多三条，评审后的修改项也一样；没有就不填。";
export const reasonsBrief = async (app: App, root: Pick<Run, "input" | "spaceId">) => (await tourMode(app, root) === "off" ? "" : REASONS_BRIEF);

/** What the work's page needs to know before the tour itself is opened. */
export type TourInfo = { mode: TourMode; steps: number | null };
export async function tourInfo(app: App, root: Pick<Run, "input" | "spaceId" | "output">): Promise<TourInfo> {
  const written = root.output.tour as { steps: number } | undefined;
  return { mode: await tourMode(app, root), steps: written?.steps ?? null };
}
