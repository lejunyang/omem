import { createCodeRound } from "../supervise/supervisor-code.ts";
import type { App } from "../../core/app.ts";
import { linkRunToItem } from "../../context/items/work/materials.ts";

/** Shared enqueue path for explicit delegations, including study findings. */
export async function queueCodeWork(app: App, request: Omit<Parameters<typeof createCodeRound>[1], "kind">) {
  const input = request.input ?? {};
  const r = await createCodeRound(app, { ...request, kind: "code", input: {
    ...(!input.peerCoder && !input.syncOnly && app.config.agents.autoAdvance.taskLoop ? { taskMode: true } : {}), ...input,
  } });
  if (typeof input.itemId === "string") await linkRunToItem(app, r, input.itemId, request.userId);
  return r;
}
