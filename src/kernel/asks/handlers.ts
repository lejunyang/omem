import type { Ask } from "../../agents/asks.ts";
import type { App } from "../../core/app.ts";
import { modules, onModuleSync } from "../modules/sync.ts";

/** A persisted card must stop working even when its module's handler was loaded before sync. */
const disabledHandlers = new Map<string, string>();
onModuleSync((enabled) => {
  disabledHandlers.clear();
  for (const m of modules()) {
    if (enabled.includes(m)) continue;
    for (const name of m.askHandlers ?? []) disabledHandlers.set(name, m.id);
  }
});
export const disabledAskModule = (handler: string | null) => handler ? disabledHandlers.get(handler) : undefined;

/** The host acts on these answers instead of sending them to an agent as a message. */
type AskHandler = (app: App, ask: Ask, context: Record<string, unknown>) => Promise<void>;
type AskGuard = (app: App, ask: Ask, context: Record<string, unknown>, by: string, answer: Ask) => void;
type AnswerScope = (app: App, context: Record<string, unknown>, answer: () => Promise<Ask>) => Promise<Ask>;
/** A small receipt or state change that must commit with the answer. The handler still delivers it. */
type AnswerCommit = (app: App, ask: Ask, context: Record<string, unknown>) => string | undefined;
export const askHandlers = new Map<string, { handle: AskHandler; guard?: AskGuard; scope?: AnswerScope; commit?: AnswerCommit }>();
/** Small deterministic actions commit with the answer, before acknowledging the click. */
export const askActions = new Map<string, (app: App, ask: Ask, context: Record<string, unknown>) => string>();
export function registerAskAction(name: string, action: (app: App, ask: Ask, context: Record<string, unknown>) => string) {
  askActions.set(name, action);
}
export const isImmediateAsk = (ask: Ask) => !!ask.handler && askActions.has(ask.handler);
export function registerAskHandler(name: string, handle: AskHandler, guard?: AskGuard, scope?: AnswerScope, commit?: AnswerCommit) {
  askHandlers.set(name, { handle, guard, scope, commit });
}
