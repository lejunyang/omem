import type { App } from "../../core/app.ts";
import { listSections } from "../wiki/outline/sections.ts";

/** 有栏目把口径列进自己的内容，这个空间才收新的口径。以现在的提纲为准，全部去掉以后写好的正文和引用留着。 */
export const acceptsDefinitions = (app: App, space: string) =>
  listSections(app, space).some(s => s.contents?.some(c => c.kind === "definitions"));
