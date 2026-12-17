import type { App } from "../../../core/app.ts";
import { extensions } from "../../modules/extension-points.ts";

/**
 * Asking a channel whether one person may view one of its documents (visibility.ts, “按飞书权限显示”),
 * with that person's own connection there: never the owner's or a bot's in their place.
 *
 * `canView` answers true / false only when the platform answered; null is “not answered” (no
 * connection, an error code). visibility.ts keeps a real answer a day; anything else, a throw and a
 * channel whose module is off included, keeps the person out for now and asks again after a while.
 */
export type DocAccess = {
  channel: string;
  canView(app: App, userId: string, docToken: string, objType: string): Promise<boolean | null>;
};

declare module "../../modules/extension-points.ts" {
  interface ExtensionPoints {
    docAccess?: DocAccess;
  }
}

/** The channel's check, or null while its module is off. */
export const docAccessOf = (channel: string): DocAccess | null =>
  extensions("docAccess").find((handler): handler is DocAccess => handler?.channel === channel) ?? null;
