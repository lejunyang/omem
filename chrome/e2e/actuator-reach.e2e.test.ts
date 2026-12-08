import { test } from "vitest";
import { commands } from "vitest/browser";
declare module "vitest/browser" { interface BrowserCommands { runActuatorReach(): Promise<void> } }
test("执行器等待、Shadow DOM、iframe、指针动作、坐标与拖拽", { timeout: 120_000 }, () => commands.runActuatorReach());
