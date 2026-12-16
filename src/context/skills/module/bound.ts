import type { FastifyInstance } from "fastify";
import type { App } from "../../../core/app.ts";

// Set when the implementation loads (src/app/http/skills.ts, loaded by src/app/module-code.ts): the catalog's
// routes use the assembly's helpers, which this module may not import.
export const bound: {
  registerSkillRoutes?: (server: FastifyInstance, app: App) => void;
} = {};
