import type { App } from "../../../../../core/app.ts";
import type { Ask } from "../../../../../kernel/asks/asks.ts";
import { onModuleSync } from "../../../../../kernel/modules/sync.ts";
import type { CardImage } from "../lark-ui.ts";
import { renderers as rules } from "./rules-cards.ts";
import { renderers as commands } from "./commands.ts";
import { renderers as meetings } from "./intake-meetings.ts";
import { renderers as chat } from "./chat.ts";
import { renderers as mentions } from "./mentions.ts";
import { renderers as supervise } from "./supervise.ts";
import { renderers as context } from "./context.ts";

export type AskRenderOptions = { mention?: string | null; note?: string; title?: string; images?: Map<string, CardImage> };
export type AskRenderer = (app: App, ask: Ask, opts: AskRenderOptions) => Record<string, unknown> | Promise<Record<string, unknown>>;

/** Handler names and context purposes share the keys; a handler takes precedence. */
export const askRenderers = new Map<string, AskRenderer>();

onModuleSync(enabled => {
  askRenderers.clear();
  if (!enabled.some(module => module.id === "lark")) return;
  for (const batch of [rules, commands, meetings, chat, mentions, supervise, context])
    for (const [key, render] of batch) askRenderers.set(key, render);
});
