import { dbTurn } from "../../../core/db.ts";
import type { App } from "../../../core/app.ts";
import { extensions } from "../../modules/extension-points.ts";
import type { PreparedRun } from "../run/runner.ts";
import { addRunEvent } from "../run/runs.ts";
import type { About } from "./about.ts";

/** One material or page close to what a turn or a task is about, in a line: enough to decide whether to open it. */
export type TurnLead = {
  /** `src:<id>` or `page:<space>/<slug>`. */
  ref: string;
  recovered?: boolean;
  text: string;
};
/** What the turn or the task is about (about.ts), and for whom. */
export type TurnLeadsInput = About & {
  /** The run they are for; null for one that nothing is kept of. */
  runId: string | null;
  /** The agent session goes on, and knows what its earlier turns came upon. */
  continuing: boolean;
  spaceId: string;
  /** Spaces this run may read; null is every one. */
  readable: readonly string[] | null;
  userId: string;
  /** What this run can open at all. */
  materials: boolean;
  pages: boolean;
  /** References it has before it already, and the conversation whose earlier turns opened some. */
  exclude: ReadonlySet<string>;
  conversationId: string | null;
  limit: number;
  /** The Wiki outline section to look in first, `<space>/<section id>`: set on the group, the rule or the flow. */
  section?: string;
};
declare module "../../modules/extension-points.ts" {
  interface ExtensionPoints {
    /** Materials and pages close to what a chat turn or a task is about, the likeliest first (context/search/opening). */
    turnLeads: (app: App, input: TurnLeadsInput) => Promise<TurnLead[]>;
  }
}

/** A turn waits no longer than this, somebody is sitting before it; a task may. Late, either goes without. */
const WAIT_MS = { turn: 4000, task: 15_000 };
/** What a thread's current agent session was already given. */
const leadSeen = new Map<string, Set<string>>();

/** References standing in a text: materials, and pages by their link. */
export function refsIn(text: string): Set<string> {
  return new Set([...text.matchAll(/\bsrc:([\w-]+)/g)].map((m) => `src:${m[1]}`).concat([...text.matchAll(/\[\[([^\]|#]+)/g)].map((m) => `[[${m[1].trim()}]]`)));
}

/** Never for a guest, nor for a run that can open nothing. What was listed is kept with the run (`runId`), to be held against what it went on to use. */
async function find(app: App, runId: string | null, prep: Pick<PreparedRun, "tools" | "recall" | "contextBase">, wait: keyof typeof WAIT_MS, turn: Pick<TurnLeadsInput, keyof About | "continuing" | "exclude" | "conversationId" | "limit" | "section">): Promise<TurnLead[]> {
  const materials = prep.tools.has("read_source"), pages = prep.tools.has("read_page");
  if (!app.config.search.opening.enabled || !turn.limit || !prep.recall || !turn.about || !(materials || pages)) return [];
  const input: TurnLeadsInput = { ...turn, runId, spaceId: prep.recall.sourceSpace, readable: prep.contextBase.readable, userId: prep.recall.userId, materials, pages };
  const started = Date.now();
  let timer: NodeJS.Timeout | undefined;
  try {
    const found = await Promise.race([
      Promise.all(extensions("turnLeads").map((leads) => dbTurn(() => leads(app, input)))).then((lists) => lists.flat().slice(0, input.limit)),
      new Promise<null>((resolve) => { timer = setTimeout(resolve, WAIT_MS[wait], null); }),
    ]);
    if (runId) await addRunEvent(app, runId, "leads", { refs: found?.map((l) => l.ref) ?? [], ms: Date.now() - started, ...(found ? {} : { late: true }) });
    return found ?? [];
  } catch (e) {
    console.warn("[omem] 找开场线索失败：", (e as Error).message);
    return [];
  } finally { clearTimeout(timer); }
}

/** `told`: what the message puts before the agent anyway. `continuing`: the agent session goes on, its earlier turns were given some. */
type Turn = About & { told: string; continuing: boolean; section?: string };

export async function leadsForTurn(app: App, runId: string, threadId: string, prep: PreparedRun, { told, ...turn }: Turn): Promise<TurnLead[]> {
  const { first, later } = app.config.search.opening;
  const seen = (turn.continuing && leadSeen.get(threadId)) || new Set<string>();
  leadSeen.set(threadId, seen);
  const found = await find(app, runId, prep, "turn", { ...turn, exclude: new Set([...seen, ...refsIn(told)]), conversationId: turn.continuing ? threadId.split("\n")[0] : null, limit: turn.continuing ? later : first });
  for (const l of found) seen.add(l.ref);
  return found;
}

/** For a task: as many as a conversation gets at that point, without those its text names. */
export const leadsForTask = (app: App, runId: string | null, prep: Pick<PreparedRun, "tools" | "recall" | "contextBase">, { told, ...turn }: Turn) =>
  find(app, runId, prep, "task", { ...turn, exclude: refsIn(told), conversationId: null, limit: app.config.search.opening[turn.continuing ? "later" : "first"] });
