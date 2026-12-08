import { test } from "vitest";
import { commands } from "vitest/browser";
declare module "vitest/browser" { interface BrowserCommands { runActuatorReach(): Promise<void> } }
test("执行器等待、Shadow DOM、跨框架定位和分页读取", { timeout: 120_000 }, () => commands.runActuatorReach());
