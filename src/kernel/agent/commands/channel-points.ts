import type { App } from "../../../core/app.ts";
import { extensions } from "../../modules/extension-points.ts";

export type CommandInstallation = { root: string; binary: string; script: string };
export type CommandMount = { command: string; installation(): CommandInstallation };
export type LoginTrouble = {
  command: string;
  loginGone(app: App, userId: string): string | undefined;
};

declare module "../../modules/extension-points.ts" {
  interface ExtensionPoints {
    commandMounts: CommandMount;
    loginTroubles: LoginTrouble;
  }
}

export const commandMountHandlers = (): CommandMount[] => extensions("commandMounts");
export const loginTroubleHandlers = (): LoginTrouble[] => extensions("loginTroubles");
