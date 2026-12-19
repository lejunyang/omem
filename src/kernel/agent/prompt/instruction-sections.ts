import { matchesStaticCondition, parseContextConditions } from "../../modules/context-conditions.ts";
import type { RunKind } from "../run/run-kinds.ts";

export { UnknownScene } from "../../modules/context-conditions.ts";

/** `data`: the run's spaces have data work (lookups recorded, a data-source catalog or definitions: data/definitions.ts). */
export type InstructionScene = { kind?: RunKind; chat: boolean; awareness?: boolean; situation?: boolean; data?: boolean; itemWatch?: boolean };
export function sceneWords(scene: InstructionScene, tools: Set<string>) {
  return [scene.chat ? "chat" : "background", ...(scene.kind ? [scene.kind] : []),
    ...(scene.itemWatch && tools.has("notify") ? ["item-watch"] : []),
    ...(tools.has("remember") || tools.has("supersede") ? ["memory-write"] : []),
    ...(scene.awareness ? ["awareness"] : []), ...(scene.situation ? ["situation"] : []), ...(scene.data ? ["data"] : [])];
}

/** Validate every alternative, including a section hidden by a tool or capability. */
export function toolSections(text: string, tools: Set<string>, localTools = true, scene: string[] = [], matched?: string[], unavailable?: ReadonlySet<string>) {
  const available = (body: string) => !unavailable || ![...body.matchAll(/\b[a-z][a-z0-9_]*\b/g)].some(([word]) => unavailable.has(word));
  return text.replace(/\r\n/g, "\n").split(/(?=^## )/m).flatMap(part => {
    const header = /^(## [^\n]*\n)((?:<!-- (?:tools|needs|when): [^\n]*? -->\n?)+)/.exec(part);
    if (!header) return available(part) ? [part] : [];
    const conditions = parseContextConditions(header[2], header[1]);
    const body = header[1] + part.slice(header[0].length);
    if (!conditions.every(condition => matchesStaticCondition(condition, { tools, localTools, scene })) || !available(body)) return [];
    if (conditions.some(condition => condition.when?.length)) matched?.push(body.trimEnd());
    return [body];
  }).join("").trim();
}
