import { test } from "vitest";
import { commands } from "vitest/browser";
import type { ChooserCleanupScenario } from "./actuator-upload-command.ts";
declare module "vitest/browser" { interface BrowserCommands {
  runActuatorUpload(): Promise<void>;
  runChooserCleanup(kind: "act" | "replay", mode: ChooserCleanupScenario): Promise<void>;
} }
test("上传文件到输入框、拖放区和未挂 DOM 的 click/showPicker 选择框", { timeout: 60_000 }, () => commands.runActuatorUpload());
test.each<["act" | "replay", ChooserCleanupScenario]>(["act", "replay"].flatMap(kind =>
  ["switch", "open", "failure", "stop"].map(mode => [kind, mode] as ["act" | "replay", ChooserCleanupScenario])))
  ("%s 多标签页任务收尾恢复文件选择框：%s", { timeout: 60_000 }, (kind, mode) => commands.runChooserCleanup(kind, mode));
