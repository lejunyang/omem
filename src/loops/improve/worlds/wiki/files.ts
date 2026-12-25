import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { updateCaseSchema, type UpdateCase } from "./changes.ts";
import type { Cite } from "./copy.ts";
import { examSchema, type Exam } from "./exam.ts";
import { pointSchema, pointsMarkdown, readPointsMarkdown, type Point } from "./points.ts";

/** What belongs to one frozen library and outlasts every replay of it: `<evals>/wiki/<id>/`. */
export function wikiFile(evals: string, world: string, name: "points.json" | "points.md" | "exam.json" | "changes.json") {
  if (!/^w[0-9a-z]+$/.test(world)) throw new Error(`冻结库的 id 不对：${world}`);
  return join(evals, "wiki", world, name);
}
function read<S extends z.ZodType>(file: string, schema: S, empty: z.infer<S>): z.infer<S> {
  return existsSync(file) ? schema.parse(JSON.parse(readFileSync(file, "utf8"))) : empty;
}
function save(file: string, value: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2));
}
export const readPoints = (evals: string, world: string) => read(wikiFile(evals, world, "points.json"), z.array(pointSchema), []);
export const savePoints = (evals: string, world: string, points: Point[]) => save(wikiFile(evals, world, "points.json"), z.array(pointSchema).parse(points));
/** `points.md`, for a person to tick off; what it says once that is done is taken over into the list. */
export async function exportPoints(evals: string, world: string, quote: (cite: Cite) => string | null | Promise<string | null>): Promise<string> {
  const file = wikiFile(evals, world, "points.md");
  writeFileSync(file, await pointsMarkdown(readPoints(evals, world), quote));
  return file;
}
export function importPoints(evals: string, world: string): Point[] {
  const points = readPointsMarkdown(readFileSync(wikiFile(evals, world, "points.md"), "utf8"), readPoints(evals, world));
  savePoints(evals, world, points);
  return points;
}
export const readExam = (evals: string, world: string) => read(wikiFile(evals, world, "exam.json"), examSchema, { questions: [], conversations: [] });
export const saveExam = (evals: string, world: string, exam: Exam) => save(wikiFile(evals, world, "exam.json"), examSchema.parse(exam));
export const readChanges = (evals: string, world: string) => read(wikiFile(evals, world, "changes.json"), z.array(updateCaseSchema), []);
export const saveChanges = (evals: string, world: string, cases: UpdateCase[]) => save(wikiFile(evals, world, "changes.json"), z.array(updateCaseSchema).parse(cases));
