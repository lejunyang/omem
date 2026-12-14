import type { App } from "../../../core/app.ts";

export const bound: {
  learningTick?: (app: App) => void;
} = {};
