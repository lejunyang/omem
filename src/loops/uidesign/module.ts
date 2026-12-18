// The design module (docs/v2/loops/ui-design.md): specs, briefs, prototypes, checks and the Figma canvas.
// The manifest is put together from the parts in module/, one per kind of registration, so that work on
// routes, settings or hooks does not meet in one file.
import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import { consumers } from "./module/consumers.ts";
import { access } from "./module/access.ts";
import { data } from "./module/data.ts";
import { hooks } from "./module/hooks.ts";
import { http } from "./module/http.ts";
import { owned } from "./module/owned.ts";
import { start } from "./module/start.ts";
import { tools } from "./module/tools.ts";

export const uidesignModule: ModuleManifest = {
  id: "uidesign",
  requires: ["coding"],
  consumers,
  label: "界面设计",
  description: "设计规范、简报、原型、走查和 Figma 画布",
  plugin: "uidesign",
  pluginDir: new URL("./plugin/", import.meta.url),
  ...tools, ...http, ...access, ...data, ...hooks, ...start, ...owned,
};
