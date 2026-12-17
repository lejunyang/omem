// The Feishu module's instance settings (docs/v2/restructure/channels-config.md 2.4): what the manifest declares
// about them, and the entry Feishu code reads its section through. The schema and `DEFAULT_SIGNATURE` are still
// the core ones (`channelsFields.lark`) until they move in here together (L1d).
import type { z } from "zod";
import type { App } from "../../../../core/app.ts";
import { channelsFields, DEFAULT_SIGNATURE } from "../../../../kernel/config/channels.ts";
import type { ModuleConfig } from "../../../../kernel/modules/manifest.ts";

export { DEFAULT_SIGNATURE };

export const larkConfigSchema = channelsFields.lark.unwrap();
export type LarkConfig = z.infer<typeof larkConfigSchema>;

/**
 * The `lark` section, as Feishu code reads it. While its schema is still the core's (`channelsFields.lark`), the
 * core configuration parses it when it loads, so this is that same object, exactly what `app.config.lark` was:
 * not parsed a second time (a binding being set up may hold duplicate bot ids the schema refuses, and the old
 * readers took it as it was), and readable with the module off (a member's Feishu connection is still read
 * then). L1d moves the schema in here and parses the section once when it loads.
 */
export const larkConfig = (app: Pick<App, "config">): LarkConfig => (app.config as unknown as { lark: LarkConfig }).lark;

/**
 * The declaration on the manifest. The section stays on the core settings path while the core tables split it
 * by field (kernel/identity/settings-sections.ts), so for now it only names the secrets: the main bot's App
 * Secret is in the variable `appSecretEnv` names, lark-cli's own app reads LARKSUITE_CLI_APP_SECRET.
 */
export const larkModuleConfig = {
  schema: larkConfigSchema,
  section: "channels",
  secretEnvKeys: ["appSecretEnv"],
  secretEnvLiterals: ["LARKSUITE_CLI_APP_SECRET"],
} satisfies ModuleConfig<typeof larkConfigSchema>;
