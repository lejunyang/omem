import { z } from "zod";

const point = z.number().int().min(0).max(4095);
export const action = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("screen") }),
  z.strictObject({ kind: z.literal("tap"), x: point, y: point }),
  z.strictObject({ kind: z.literal("swipe"), x: point, y: point, toX: point, toY: point, duration: z.number().int().min(50).max(3000).optional() }),
  z.strictObject({ kind: z.literal("key"), key: z.enum(["home", "back", "enter", "delete", "recent"]) }),
  z.strictObject({ kind: z.literal("text"), text: z.string().min(1).max(256).regex(/^[\x20-\x7e]+$/, "Android input text 只支持可打印的 ASCII 字符") }),
]);
export type Action = z.infer<typeof action>;
export type Manual = Action | { kind: "save" | "frame" };
export type Phase = "starting" | "restoring" | "ready" | "saving" | "failed";
export type State = { phase: Phase; width: number; height: number; saved: boolean; problem?: string };
export type Result = { png?: string; jpeg?: string; saved?: boolean };
