// The extension points of the flows a module keeps its own record of (src/loops/flows/engine.ts and
// engine/*): a kind of stage object whose stage the module drives itself, step by step, and the ledger the
// module keeps of a flow's rounds (what is left of an earlier choice, what a planning stage reads, what a
// round leaves, who follows the flow and answers its cards for the owner). The flow walks the registered
// handlers and does not import the module, which registers in its hooks without importing the flow (the
// shapes are given here). While no module provides them, a driven stage and a planning stage are blocked
// as "<module>功能不可用", and the rest of the flow goes on without them.
import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import type { Ask, createAsk } from "../../../kernel/asks/asks.ts";
import type { Execution } from "../../../kernel/agent/execution.ts";
import { extensions } from "../../../kernel/modules/extension-points.ts";
import type { Item } from "../../../context/items/store.ts";
import type { FlowStage } from "../definitions.ts";
import type { ItemFlow, StageRow } from "../store.ts";

/** How a stage's model is chosen (engine/execution.ts's stageAI), handed to a driver for the runs it starts. */
export type StageAIChooser = (app: App, f: ItemFlow, d: FlowStage, s: StageRow, at: Date) => Promise<{ s: StageRow; execution: Execution | undefined; waitUntil: string | null }>;

/** Whoever follows a flow for the module that keeps its ledger (a follow-up): the flow only hands it back. */
export type FlowFollower = { readonly id: string };

declare module "../../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints {
    /**
     * A kind of stage object (`by: { object: kind }`) whose stage a module drives itself: the flow neither
     * runs an Agent for it nor holds it to its time budget, and its result is not handed in by stage_report.
     * `order` is the order the drivers' work is stopped in when a flow ends.
     */
    flowStageDrivers: {
      order: number;
      kind: string;
      /**
       * The note the stage starts with. `round`: it works through the round's own queue, so starting it
       * counts toward the unattended streak and uses up the go-ahead the owner gave it.
       */
      start: { note: string; round: boolean };
      /** Before it starts: why there is nothing for it to do (it is then done with this note), or null. */
      idle?(app: App, itemId: string): string | null | Promise<string | null>;
      /** One step while the stage is doing; true when it changed the stage. A step that throws blocks the stage with `failed` and the reason. */
      tick(app: App, item: Item, f: ItemFlow, d: FlowStage, s: StageRow, at: Date, chooseAI: StageAIChooser): Promise<boolean>;
      failed: string;
      /** Stops what it runs or has queued for the item: the stage is done, skipped, reopened or stopped, or the flow ends. */
      cancel(app: App, itemId: string): Promise<void>;
      /** The minutes the stage has used, when it counts them its own way. */
      usedMinutes?(app: App, s: StageRow, at: Date): number | Promise<number>;
      /** For one of its runs (run kind `study-trial`): the stage whose model and AI the run goes by, from the run's input. */
      runStage(app: App, f: ItemFlow, d: FlowStage, input: Record<string, unknown>): FlowStage | Promise<FlowStage>;
      /** One of its runs that has to wait after all goes back into its queue. */
      requeue(app: App, input: Record<string, unknown>, runId: string): unknown;
      /** Whether one of its runs may push the change it makes. */
      canPush(app: App, itemId: string): boolean | Promise<boolean>;
    };
    /**
     * A module that keeps its own ledger of some flows (studies: directions, trials, findings): one today.
     * `keeps` says which; the rest answers for a flow it keeps.
     */
    flowLedgers: {
      keeps(f: Pick<ItemFlow, "definition">): boolean;
      /** Rounds in a row that added nothing to the ledger (`includeCurrent`: the current round too, as ended at `at`). */
      idleRounds(app: App, itemId: string, includeCurrent?: boolean, at?: string): number | Promise<number>;
      /** A stage whose note sums up the round: `roundSummary` is added to it when it is done, and it is kept when the flow ends. */
      wrapsUp(d: FlowStage): boolean;
      roundSummary(app: App, f: ItemFlow): string | Promise<string>;
      /** What is left of an earlier choice: a planning stage (tool `propose_directions`) is skipped while there is. */
      continuing(app: App, itemId: string): { goal: string; remaining: number } | null | Promise<{ goal: string; remaining: number } | null>;
      /** What a planning stage's task carries: the ledger so far, and where its work can run. */
      planning(app: App, item: Item): Promise<string>;
      environments(app: App, itemId: string): string | Promise<string>;
      /** Where a stage with the skill `study-map` writes its feature list. */
      featureList(itemId: string): string;
      /** A follow-up for a flow it keeps, started with the flow or a new round. */
      followRound(app: App, f: ItemFlow, runId?: string, note?: string): unknown;
      /** The owner hands the item's running flow to a follow-up. */
      followNow(app: App, itemId: string, userId: string): unknown;
      /** Who follows the item's flow now; what the flow view shows of it. */
      follower(app: App, itemId: string): FlowFollower | null | Promise<FlowFollower | null>;
      followView(app: App, itemId: string): { id: string; status: string; ai: string } | null | Promise<{ id: string; status: string; ai: string } | null>;
      /** A card put to the follower instead of the owner: whether to start the next round, or one of the flow's own. */
      askNextRound(app: App, f: ItemFlow, follow: FlowFollower, idle: number): unknown;
      gate(app: App, follow: FlowFollower, input: Parameters<typeof createAsk>[1]): Ask | Promise<Ask>;
      /** Who may answer such a card and whether it still stands; the item's flow when it does. */
      checkGate(app: App, ask: Ask, ctx: Record<string, unknown>, by: string, choice: number | null, startsWork: boolean): ItemFlow | Promise<ItemFlow>;
      /** What it listens to while flows run, attached once per app with them. */
      attach?(app: App): void;
    };
  }
}

/**
 * The driven kinds a flow definition may name (definitions.ts), with the module that drives them, for the
 * message while it is off: such a stage then cannot start or go on, and the flow still does not run it itself.
 */
export const drivenKinds: Record<string, string> = { fixes: "研究", trials: "研究" };
/** The module that keeps the ledger of a flow with a planning stage, for the message while it is off. */
const ledgerModule = "研究";

const kindOf = (d: FlowStage) => typeof d.by === "object" && "object" in d.by ? d.by.object : null;
/** The drivers of the modules that are on, in their order; a kind registered twice keeps its first registration. */
export function stageDrivers() {
  const all = extensions("flowStageDrivers");
  return all.filter((x, i) => all.findIndex((y) => y.kind === x.kind) === i).sort((a, b) => a.order - b.order);
}
/** The driver of a stage, while its module is on. */
export function stageDriver(d: FlowStage) {
  const kind = kindOf(d);
  return kind ? stageDrivers().find((x) => x.kind === kind) : undefined;
}
/** Whether a module drives the stage, on or off. */
export function drivenStage(d: FlowStage) {
  const kind = kindOf(d);
  return !!kind && (Object.hasOwn(drivenKinds, kind) || !!stageDriver(d));
}
/** The driver of a driven stage; it cannot go on while its module is off. */
export function requireDriver(d: FlowStage) {
  const driver = stageDriver(d);
  if (!driver) throw new HttpError(409, `${drivenKinds[kindOf(d) ?? ""] ?? ledgerModule}功能不可用`);
  return driver;
}

/** The module that keeps flows' ledgers, while it is on. */
export const ledger = () => extensions("flowLedgers")[0];
/** The ledger kept of this flow, if any. */
export const ledgerOf = (f: Pick<ItemFlow, "definition">) => extensions("flowLedgers").find((l) => l.keeps(f));
/** The ledger, for what cannot go on without it (a planning stage, a card its follower answers). */
export function requireLedger() {
  const l = ledger();
  if (!l) throw new HttpError(409, `${ledgerModule}功能不可用`);
  return l;
}
/** What the ledgers listen to while flows run (engine.ts's attachFlows). */
export function attachLedgers(app: App) {
  for (const l of extensions("flowLedgers")) l.attach?.(app);
}
/** Whether a stage's note sums up the round for a ledger. */
export const wrapsUp = (d: FlowStage) => extensions("flowLedgers").some((l) => l.wrapsUp(d));
