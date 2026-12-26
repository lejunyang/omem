import type { App } from "../../../core/app.ts";

export const bound: {
  queueWorkState?: (app: App) => unknown;
} = {};
