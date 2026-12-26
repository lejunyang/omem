import type { App } from "../../../core/app.ts";
import type { FastifyInstance } from "fastify";
import type { RunHandler } from "../../../kernel/runs/handlers.ts";
import type { StudySummary } from "../../../kernel/agent/jobs/periodic.ts";

export const bound: {
  learningTick?: (app: App) => unknown;
  tutor?: RunHandler;
  feedGoal?: RunHandler;
  registerLearningRoutes?: (server: FastifyInstance, app: App) => void;
  studySummary?: (app: App, userId: string) => StudySummary | Promise<StudySummary>;
} = {};
