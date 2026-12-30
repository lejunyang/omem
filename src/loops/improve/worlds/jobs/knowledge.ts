import type { World } from "../inside.ts";
import { runProbes, type Exercise } from "../../evals/knowledge/probe.ts";

/** No model, channel or judge. Only identifiers, line ranges and timing leave the disposable copy. */
export async function knowledge({ app }: World, { exercises }: { exercises: Exercise[] }) {
  return runProbes(app, exercises);
}
