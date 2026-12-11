// The host's tool registry (docs/v2/restructure.md §4): every omem tool is one entry, whichever module defines it.
import type { z } from "zod";
import type { App } from "../../core/app.ts";
import type { ImageToolOutput } from "../../agents/mcp-server.ts";
import type { ToolContext } from "../../agents/tools.ts";
import { moduleOn } from "../modules/switch.ts";

export type Tool = {
  name: string;
  description: string;
  schema: z.ZodObject;
  /** The arguments as JSON Schema, when the tool checks them elsewhere (an isolated plugin's process). */
  jsonSchema?: Record<string, unknown>;
  /** Offered to a run only when this says so for its person (a platform tool, once they connected one). */
  available?: (app: App, userId: string) => boolean;
  write?: boolean;
  /** The built-in module the tool belongs to (kernel/modules/switch.ts); none for the ones still in agents/tools.ts and for plugins'. */
  module?: string;
  handler: (ctx: ToolContext, args: any) => Promise<string | ImageToolOutput> | string;
};

export const tools: Tool[] = [];

export const def = <S extends z.ZodObject>(t: { name: string; description: string; schema: S; write?: boolean; available?: (app: App, userId: string) => boolean; handler: (ctx: ToolContext, args: z.infer<S>) => Promise<string | ImageToolOutput> | string }) => {
  tools.push(t as unknown as Tool);
};

/**
 * The `def` of a built-in module: its tools are offered and callable only while the module is on
 * (the same gate as `available`, which listing and calling already honour).
 */
export const moduleDef = (module: string): typeof def => (t) => {
  const own = t.available;
  def({ ...t, available: (app, userId) => moduleOn(app, module) && (own ? own(app, userId) : true) });
  tools[tools.length - 1].module = module;
};

/** Start-up: the tools of the modules that are off leave the registry (kernel/modules/host.ts). Returns their names. */
export function unregisterModuleTools(off: ReadonlySet<string>) {
  const gone: string[] = [];
  for (let i = tools.length - 1; i >= 0; i--) if (tools[i].module && off.has(tools[i].module!)) gone.push(...tools.splice(i, 1).map((t) => t.name));
  return gone.reverse();
}
