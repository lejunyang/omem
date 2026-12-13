import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import { tools } from "./module/tools.ts";
import { http } from "./module/http.ts";
import { data } from "./module/data.ts";
import { start } from "./module/start.ts";
import { cli } from "./module/cli.ts";

export const larkModule: ModuleManifest = {
  id: "lark",
  label: "飞书",
  ...tools, ...http, ...data, ...start, ...cli,
};
