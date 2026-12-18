import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import { tools } from "./module/tools.ts";
import { http } from "./module/http.ts";
import { consumers } from "./module/consumers.ts";
import { data } from "./module/data.ts";
import { start } from "./module/start.ts";
import { cli } from "./module/cli.ts";
import { larkModuleConfig } from "./module/config.ts";

// Names that came from the core lists unchanged (queued runs, the owner's own kb-scout text and schedule rows keep them).
declare module "../../../kernel/agent/role-catalog.ts" {
  interface ModuleRoles { curator: true; "kb-scout": true }
}
declare module "../../../kernel/agent/run/run-kinds.ts" {
  interface ModuleRunKinds { guest: true; "lark-command": true; "lark-resource-parse": true; curate: true; "kb-scout": true }
}

export const larkModule: ModuleManifest = {
  id: "lark",
  label: "飞书",
  adopts: {
    roles: ["curator", "kb-scout"],
    runKinds: ["guest", "lark-command", "lark-resource-parse", "curate", "kb-scout"],
    schedules: ["lark-curate", "lark-docs-watch", "lark-readers", "lark-poll", "lark-kb-discover", "lark-kb-read"],
  },
  roles: ["curator", "kb-scout"].map(name => ({ name, file: new URL(`./roles/${name}.md`, import.meta.url), group: "intake", upkeep: true })),
  consumers,
  config: larkModuleConfig,
  channelSetup: async (app, out) => (await import("./module/setup.ts")).prepareLarkSetup(app, out),
  ...tools, ...http, ...data, ...start, ...cli,
};
