// The host's tool registry (docs/v2/restructure.md §4): every omem tool is one entry, whichever module defines it.
import type { z } from "zod";
import type { App } from "../../core/app.ts";
import type { ImageToolOutput } from "../../agents/mcp-server.ts";
import type { ToolContext } from "../../agents/tools.ts";

export type Tool = {
  name: string;
  description: string;
  schema: z.ZodObject;
  /** The arguments as JSON Schema, when the tool checks them elsewhere (an isolated plugin's process). */
  jsonSchema?: Record<string, unknown>;
  /** Offered to a run only when this says so for its person (a platform tool, once they connected one). */
  available?: (app: App, userId: string) => boolean;
  write?: boolean;
  handler: (ctx: ToolContext, args: any) => Promise<string | ImageToolOutput> | string;
};

export const tools: Tool[] = [];

export const def = <S extends z.ZodObject>(t: { name: string; description: string; schema: S; write?: boolean; available?: (app: App, userId: string) => boolean; handler: (ctx: ToolContext, args: z.infer<S>) => Promise<string | ImageToolOutput> | string }) => {
  tools.push(t as unknown as Tool);
};
