import { HttpError } from "../../../core/util.ts";
import { matchesStaticCondition, parseContextConditions, UnknownScene } from "../../modules/context-conditions.ts";
import type { RunKind } from "../run/run-kinds.ts";

export { UnknownScene };

/**
 * `data`: the run's spaces have data work (lookups recorded, a data-source catalog or definitions: data/definitions.ts).
 * `help`: the run can look a practice up with omem_help, so a section may say where it is instead of all of it.
 */
export type InstructionScene = { kind?: RunKind; chat: boolean; awareness?: boolean; situation?: boolean; data?: boolean; itemWatch?: boolean; help?: boolean };
export function sceneWords(scene: InstructionScene, tools: Set<string>) {
  return [scene.chat ? "chat" : "background", ...(scene.kind ? [scene.kind] : []),
    ...(scene.itemWatch && tools.has("notify") ? ["item-watch"] : []),
    ...(tools.has("remember") || tools.has("supersede") ? ["memory-write"] : []),
    ...(scene.awareness ? ["awareness"] : []), ...(scene.situation ? ["situation"] : []), ...(scene.data ? ["data"] : []), ...(scene.help ? ["help"] : [])];
}

/**
 * A line may end with its own `<!-- tools: a b -->`: left out when the run has none of them. Null when that
 * leaves nothing of a list of such lines; a section with other lines in its list stays.
 */
function linesFor(body: string, tools: Set<string>): string | null {
  let had = 0, kept = 0;
  const text = body.replace(/^(.*\S)[ \t]*<!-- tools: ([^\n]*?) -->(?:\n|$)/gm, (_, line: string, names: string) => {
    had++;
    if (!names.trim().split(/\s+/).some((t) => tools.has(t))) return "";
    kept++;
    return `${line}\n`;
  });
  return had && !kept && !/^- /m.test(text) ? null : text;
}

/** Validate every alternative, including a section hidden by a tool or capability. */
export function toolSections(text: string, tools: Set<string>, localTools = true, scene: string[] = [], matched?: string[], unavailable?: ReadonlySet<string>) {
  const available = (body: string) => !unavailable || ![...body.matchAll(/\b[a-z][a-z0-9_]*\b/g)].some(([word]) => unavailable.has(word));
  return text.replace(/\r\n/g, "\n").split(/(?=^## )/m).flatMap(part => {
    const header = /^(## [^\n]*\n)((?:<!-- (?:tools|needs|when): [^\n]*? -->\n?)+)/.exec(part);
    const conditions = header ? parseContextConditions(header[2], header[1]) : [];
    const body = linesFor(header ? header[1] + part.slice(header[0].length) : part, tools);
    if (body === null) return [];
    if (!conditions.every(condition => matchesStaticCondition(condition, { tools, localTools, scene })) || !available(body)) return [];
    if (conditions.some(condition => condition.when?.length)) matched?.push(body.trimEnd());
    return [body];
  }).join("").trim();
}

export function checkInstructionScenes(...texts: (string | undefined)[]) {
  for (const text of texts) if (text?.includes("<!-- when:")) toolSections(text, new Set());
}

/** Validate the replacement before touching its file. The previous text may itself need repair. */
export function checkEditedInstructions(...texts: (string | undefined)[]) {
  try {
    checkInstructionScenes(...texts);
  } catch (error) {
    if (error instanceof UnknownScene) throw new HttpError(400, error.message);
    throw error;
  }
}
