// The extension points of a flow's objects (src/loops/flows/objects.ts, engine/execution.ts, engine.ts):
// where a module adds a kind of object a stage can follow or be done on, and, for a kind a stage
// produces, how the object is made and the Agent that writes it is run. The flow itself keeps `fixes`
// and `code-work`; the rest come from the modules that own them, which register in their hooks without
// importing the flow (the shapes are given here).
import type { App } from "../../../core/app.ts";
import type { Item } from "../../../context/items/store.ts";
import type { RunContext } from "../../../kernel/runs/handlers.ts";

/** What a stage shows of an object it follows (the same shape as objects.ts's FlowObject, kept structural). */
export type FlowObjectFound = { ref: string; title: string; status: string; done: boolean; link: string };

/** What the flow reads for a registered kind and passes in lazily: the root run of the delegation this item follows. */
export type FlowObjectLookup = { latestCodeWorkRoot(): string | null | Promise<string | null> };

/** A stage's report on its own result (the fields of advance.ts's StageReport a stage object uses). */
export type FlowObjectStageReport = { state: "done" | "blocked"; note: string; evidence?: string[]; waitingOn?: string };

declare module "../../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints {
    /**
     * A kind of object a flow stage follows (`by: { object }`) or is done on (`done: { object }`).
     * `order` places it among all kinds (the flow's own: `fixes` 10, `code-work` 30); `kind` is the
     * name a flow definition writes and the prefix of the object's ref.
     */
    flowObjectKinds: { order: number; kind: string; label: string; find(app: App, item: Item, lookup: FlowObjectLookup): FlowObjectFound | null | Promise<FlowObjectFound | null> };
    /**
     * A kind of object a stage produces: when the stage starts without one, `create` makes it and
     * returns its id, kept on the stage's run input under `inputKey`; the run then goes to `run`
     * instead of an ordinary stage Agent, and the flow files `report` as the stage's report by `actor`.
     */
    flowObjectStages: {
      kind: string;
      inputKey: string;
      actor: string;
      create(app: App, item: Item): string | Promise<string>;
      run(ctx: RunContext, o: { id: string; task: string; spaces: string[] }): Promise<{ result: Record<string, unknown>; report: FlowObjectStageReport }>;
    };
  }
}

/**
 * The kinds a stage produces that a flow definition may name (definitions.ts), for the message while no
 * module provides them: a stage of one is blocked as "<label>功能不可用", and so is a run made for one earlier.
 */
export const producedObjects: Record<string, { label: string; inputKey: string }> = { design: { label: "方案", inputKey: "designId" } };
