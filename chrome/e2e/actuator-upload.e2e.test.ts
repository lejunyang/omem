import { test } from "vitest";
import { commands } from "vitest/browser";
declare module "vitest/browser" { interface BrowserCommands { runActuatorUpload(): Promise<void> } }
test("上传文件到输入框、拖放区和未挂 DOM 的 click/showPicker 选择框", { timeout: 60_000 }, () => commands.runActuatorUpload());
