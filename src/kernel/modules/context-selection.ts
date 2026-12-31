import { z } from "zod";

export const selection = z.strictObject({
  fields: z.array(z.string().min(1).max(48)).min(1).max(16).optional(),
  key: z.string().trim().min(1).max(180).optional(),
  revision: z.string().min(1).max(128).optional(),
  effectiveAt: z.iso.datetime({ offset: true }).optional(),
  knownAt: z.iso.datetime({ offset: true }).optional(),
});
