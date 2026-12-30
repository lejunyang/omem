// The host's tool registry (docs/v2/restructure.md §4): every omem tool is one entry, whichever module defines it.
import type { z } from "zod";
import type { App } from "../../core/app.ts";
import type { ImageToolOutput } from "./mcp-server.ts";
import type { ToolContext } from "./context.ts";
import { moduleEnabled } from "../modules/switch.ts";

/**
 * What a tool writes for people to read, looked over before it is written (docs/v2/kernel/output-check.md §2).
 * `text` empty: this call is not checked; `target`: where it goes, so the call that corrects one sent back is known.
 */
export type Writes<A = any> = {
  output: string; kind: "message" | "document"; label: string;
  /** Read by the person the run works for, whoever else it answers. */
  own?: boolean;
  text: (args: A) => string | undefined; target: (args: A) => string;
};

export type Tool = {
  name: string;
  description: string;
  schema: z.ZodObject;
  /** The arguments as JSON Schema, when the tool checks them elsewhere (an isolated plugin's process). */
  jsonSchema?: Record<string, unknown>;
  /**
   * Parameters with a large shape or a long description that few calls use, by name with what to say of them in the tool
   * list of a run that has omem_help: the list sits in every session's context, so the rest is only in the tool's help.
   * Checked in full either way.
   */
  brief?: Record<string, string>;
  /** Other names models call an argument by, with the tool's own: `slug` for `page`, as page links are written. Taken as given, never listed. */
  also?: Record<string, string>;
  /** Offered to a run only when this says so for its person (a platform tool, once they connected one). */
  available?: (app: App, userId: string, turn?: Pick<ToolContext, "role" | "runId" | "spec" | "plugin">, phase?: "prepare") => boolean | Promise<boolean>;
  /**
   * Whether it changes anything; `false` says for sure that it does not. Those are listed with MCP's `readOnlyHint`, by
   * which Codex and Claude Code run several of them called in one answer at the same time, and any other tool on its own.
   */
  write?: boolean;
  /** Uses personal data of the calling account. Cannot run for a second reader. */
  readsOwnerData?: boolean;
  writes?: Writes;
  /** The built-in module the tool belongs to (kernel/modules/switch.ts); none for the ones still in agents/tools.ts and for plugins'. */
  module?: string;
  handler: (ctx: ToolContext, args: any) => Promise<string | ImageToolOutput> | string;
};

export const tools: Tool[] = [];

export const def = <S extends z.ZodObject>(t: { name: string; description: string; schema: S; write?: boolean; readsOwnerData?: boolean; writes?: Writes<z.infer<S>>; available?: Tool["available"]; brief?: { [K in keyof z.infer<S>]?: string }; also?: Record<string, keyof z.infer<S> & string>; handler: (ctx: ToolContext, args: z.infer<S>) => Promise<string | ImageToolOutput> | string }) => {
  tools.push(t as unknown as Tool);
};

/** Every tool a built-in module defined, whether its module is on or not. */
const moduleTools: Tool[] = [];

/** The `def` of a built-in module: its tools are in the registry only while the module is on (syncModuleTools). */
export const moduleDef = (module: string): typeof def => (t) => {
  const tool = { ...(t as unknown as Tool), module };
  moduleTools.push(tool);
  if (moduleEnabled(module)) tools.push(tool);
};

/** The registry by the modules that are on now (kernel/modules/host.ts syncModules). Returns the names left out. */
export function syncModuleTools() {
  for (let i = tools.length - 1; i >= 0; i--) if (tools[i].module) tools.splice(i, 1);
  const out: string[] = [];
  for (const t of moduleTools) if (moduleEnabled(t.module!)) tools.push(t); else out.push(t.name);
  return out;
}
