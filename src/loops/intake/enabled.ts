import { HttpError } from "../../core/util.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";

export const intakeEnabled = () => moduleEnabled("intake");
export function requireIntake() {
  if (!intakeEnabled()) throw new HttpError(409, "关注模块已关闭");
}
