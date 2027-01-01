import type { App } from "../../../core/app.ts";
import { listSections } from "./sections.ts";

/** 以空间当前的提纲为准。套用模板后可以单独改栏目，改名或移动不影响是否收录。 */
export function acceptsDefinitions(app: App, space: string): boolean {
  return listSections(app, space).some(section => section.definitions === true);
}
