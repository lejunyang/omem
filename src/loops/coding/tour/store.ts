import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../../core/app.ts";
import type { WorktreeRef } from "../branch/worktree-index.ts";
import { hostSkim, type FileChange, type Patch, type Range } from "./changes.ts";
import type { Evidence, Stretch } from "./evidence.ts";
import type { Draft, Segment, Tour } from "./format.ts";

/** A tour's files: what its writer reads and has handed in so far, and the finished one. */
const tourDir = (app: App, runId: string) => join(app.runsDir, runId, "tour");
const read = <T,>(file: string): T | null => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as T : null);
function write(dir: string, name: string, value: unknown) {
  mkdirSync(dir, { recursive: true });
  // Replaced in one step: a page reading it meanwhile gets the whole old one.
  const file = join(dir, name);
  writeFileSync(`${file}.tmp`, JSON.stringify(value));
  renameSync(`${file}.tmp`, file);
}

/** What one generation reads, taken once at its start: every submission is checked against the same change. */
export type Material = { rootId: string; repos: Stretch[]; patches: Patch[]; evidence: Evidence[]; worktrees: WorktreeRef[]; /** Explanations of the tour before that still hold (carry.ts). */ kept?: { id: string; seg: Segment }[] };
export const materialOf = (app: App, runId: string) => read<Material>(join(tourDir(app, runId), "material.json"));
export const saveMaterial = (app: App, runId: string, material: Material) => write(tourDir(app, runId), "material.json", material);
export const draftOf = (app: App, runId: string) => read<Draft>(join(tourDir(app, runId), "draft.json"));
export const saveDraft = (app: App, runId: string, draft: Draft) => write(tourDir(app, runId), "draft.json", draft);
/** A tour with the change it explains, in its work's first run. */
export type Saved = { tour: Tour; patches: Patch[] };
export const savedTour = (app: App, rootId: string) => read<Saved>(join(tourDir(app, rootId), "tour.json"));
export const saveTour = (app: App, rootId: string, saved: Saved) => write(tourDir(app, rootId), "tour.json", saved);

/** Everything a draft accounts for, with what the host set aside. */
export const draftRanges = (draft: Draft, files: FileChange[]): Range[] => [...draft.steps.flatMap((s) => s.segments), ...draft.skim, ...hostSkim(files)];
