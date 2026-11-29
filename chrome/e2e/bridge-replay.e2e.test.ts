import { test } from "vitest";
import { commands } from "vitest/browser";
import type { ReplayScenario } from "./bridge-replay-command.ts";
declare module "vitest/browser" { interface BrowserCommands { runReplayBridge(mode: ReplayScenario): Promise<void> } }
test.each<ReplayScenario>(["complete", "expectation", "missing", "ambiguous", "page_error", "login", "pending-allow", "pending-deny", "site", "pause", "stop", "recovery", "timeout"])(
  "技能回放：%s", { timeout: 60_000 }, async mode => { await commands.runReplayBridge(mode); }
);
