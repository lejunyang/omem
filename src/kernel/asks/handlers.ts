import type { Ask } from "./asks.ts";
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

export const CHANGED_ASK = "这个提问的内容刚刚变了，请看过新的再回答";
export type AnswerInput = {
  choice?: number | null; text?: string; value?: Record<string, unknown>; approved?: boolean; by: string;
  viaMessage?: boolean; viaCommandCard?: boolean; deferEffects?: boolean; at?: { chatId: string | null; messageId?: string | null };
  /** What the question was about when the answerer read it (fields of its context): answered only if it still is. */
  expect?: Record<string, unknown>;
};

/** The host acts on these answers instead of sending them to an agent as a message. */
type AskHandler = (app: App, ask: Ask, context: Record<string, unknown>) => Promise<void>;
type AskGuard = (app: App, ask: Ask, context: Record<string, unknown>, by: string, answer: Ask, viaCommandCard?: boolean) => unknown;
type AnswerScope = (app: App, context: Record<string, unknown>, answer: () => Promise<Ask>) => Promise<Ask>;
/** A small receipt or state change that must commit with the answer. The handler still delivers it. */
type AnswerCommit = (app: App, ask: Ask, context: Record<string, unknown>) => string | undefined | Promise<string | undefined>;
/**
 * An awaitable check (a domain validation) before the answer is written. Throwing leaves the ask pending
 * and its card open; after it resolves the answer transaction still re-checks that the ask is pending and
 * the answerer on its list, so of two concurrent answers only one is recorded.
 */
type AnswerPrepare = (app: App, ask: Ask, context: Record<string, unknown>, by: string, answer: Ask) => Promise<void>;
export const askHandlers = new Map<string, { handle: AskHandler; guard?: AskGuard; scope?: AnswerScope; commit?: AnswerCommit; prepare?: AnswerPrepare }>();
/** Small deterministic actions commit with the answer, before acknowledging the click. */
export const askActions = new Map<string, (app: App, ask: Ask, context: Record<string, unknown>) => string | Promise<string>>();
export function registerAskAction(name: string, action: (app: App, ask: Ask, context: Record<string, unknown>) => string | Promise<string>) {
  askActions.set(name, action);
}
/** 卡片没等到回答就收起时，发卡的模块跟着更新自己那条记录。 */
type AskLapse = (app: App, ask: Ask, context: Record<string, unknown>, reason: string) => unknown;
export const askLapses = new Map<string, AskLapse>();
export function registerAskLapse(name: string, lapse: AskLapse) {
  askLapses.set(name, lapse);
}
/** A domain can let the original requester withdraw a question sent to a different decision maker. */
type Withdrawal = (app: App, ask: Ask, by: string, conversationId: string, reason?: string) => Promise<string>;
const withdrawals = new Map<string, Withdrawal>();
export const registerAskWithdrawal = (name: string, handle: Withdrawal) => { withdrawals.set(name, handle); };
export const withdrawalFor = (handler: string | null) => handler && !disabledAskModule(handler) ? withdrawals.get(handler) : undefined;

export const isImmediateAsk = (ask: Ask) => !!ask.handler && askActions.has(ask.handler);
export function registerAskHandler(name: string, handle: AskHandler, guard?: AskGuard, scope?: AnswerScope, commit?: AnswerCommit, prepare?: AnswerPrepare) {
  askHandlers.set(name, { handle, guard, scope, commit, prepare });
}
