import type { App } from "../../../core/app.ts";
import type { StudySummary } from "../../../kernel/agent/jobs/periodic.ts";

export const bound: {
  learningTick?: (app: App) => void;
  studySummary?: (app: App, userId: string) => StudySummary;
} = {};
