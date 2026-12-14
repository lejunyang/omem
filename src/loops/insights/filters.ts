import { z } from "zod";
import { scenes } from "./scenes.ts";

const flag = z.preprocess(v => v === "true" || v === "1" ? true : v === "false" || v === "0" ? false : v, z.boolean().default(false));
export const insightFilters = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), space: z.string().max(200).optional(), by: z.string().max(200).optional(),
  bot: z.string().max(100).optional(), scene: z.enum(scenes).optional(), profile: z.string().max(200).optional(), model: z.string().max(200).optional(),
  chat: z.string().max(300).optional(), compare: flag, housekeeping: flag,
});
export type Filters = Partial<z.input<typeof insightFilters>>;
