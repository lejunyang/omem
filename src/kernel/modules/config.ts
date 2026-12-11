import type { z } from "zod";
import type { App } from "../../core/app.ts";
import { moduleEnabled } from "./switch.ts";

/** Read a module's instance settings without adding its keys to the core Config type. */
export function moduleConfig<S extends z.ZodObject>(app: Pick<App, "config">, id: string, schema: S): z.infer<S> {
  if (!moduleEnabled(id)) throw new Error(`模块 ${id} 已关闭`);
  const value = (app.config as Record<string, unknown>)[id];
  return schema.parse(value === undefined ? {} : value);
}
