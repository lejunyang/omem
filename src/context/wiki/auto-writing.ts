import type { App } from "../../core/app.ts";

/**
 * Whether the Wiki is written without anyone asking (`wiki.autoWrite`, 设置 → 检索与记忆). Off, none of these start:
 * the batches written from nominations and a new space's first outline (distill.ts), the nightly pages for key
 * documents (coverage.ts), the nightly look into open questions (verify.ts), sorting pages into folders (upkeep.ts)
 * and rewriting what the audit found (sources/quality/audit.ts). What is already under way is finished, nominations
 * go on piling up, and whatever a person asks for is written as before.
 */
export const wikiWritesItself = (app: App) => app.config.wiki.autoWrite;
