// Which channel apps Doubao is authorized through (docs/v2/restructure/channels-config.md 1.2, items 1 and 3).
// The Doubao OpenAPI takes a user token issued for a Feishu app: the app and its secret are the channel's settings,
// so the channel module answers here (Feishu: adapters/channels/lark/hooks/doubao.ts) and Doubao reads no channel
// configuration. With the module off there is no handler: no app to authorize with, no member connection to use.
import type { App } from "../../../core/app.ts";
import { extensions } from "../../../kernel/modules/extension-points.ts";

export type DoubaoAppSource = {
  channel: string;
  /** The app a person's connection of this channel was granted through, the one their token works with; null when not set up. */
  connectionApp(app: App): string | null;
  /** Apps omem holds a secret for, the main bot's first: the ones the owner can authorize Doubao through. */
  apps(app: App): Promise<{ appId: string; secret: string; name?: string }[]>;
};

declare module "../../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints { doubaoAppSources: DoubaoAppSource }
}

/** The handler of the first module that is on; none while the channel module is off. */
export function doubaoAppSource(): DoubaoAppSource | null {
  return extensions("doubaoAppSources")[0] ?? null;
}
