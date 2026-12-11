// What a built-in module declares about itself (docs/v2/restructure.md §4, docs/v2/restructure/modules.md §3.2).
// A module is a directory of the repository plus this manifest; the host (host.ts) reads the manifests
// from one static list and leaves out the modules the settings turn off. Fields are wired in as the
// registration kinds move: a field the host does not read yet says so.
import type { Command } from "commander";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { z } from "zod";
import type { RouteRule } from "../../auth/routes.ts";
import type { Section } from "../../auth/settings-sections.ts";
import type { App } from "../../core/app.ts";
import type { Table } from "../../core/pull-data.ts";
import type { ExtensionPoints } from "./extension-points.ts";

export type ModuleManifest = {
  /** Lower-case letters and digits, as a plugin id. Names the settings key, the capability prefix and `/api/<id>/`. */
  id: string;
  label: string;
  description?: string;
  /** Other built-in modules this one needs. One of them off turns this one off too. */
  requires?: string[];
  /** The bundled plugin (plugins/<id>) that carries its agent profiles and skills; not loaded while the module is off. Not read yet. */
  plugin?: string;
  /** The groups its tools are in (tool-help.ts TOOL_GROUPS): `capability` is a capability or permission name, `doc` the page skills/omem/references/<doc>.md. */
  toolGroups?: { id: string; label: string; capability: string; doc: string; tools: string[] }[];
  /** Tool names with a mark only core tools had: `handIn` a role's hand-in tools (listed directly, not given out with the group), `startsCode` starters of coding or review rounds; `review` (tools review checks may use) is not read yet. */
  toolMarks?: { handIn?: string[]; startsCode?: string[]; review?: string[] };
  /** Capabilities, keys starting with `<id>.`; values as in auth/capabilities.ts. */
  capabilities?: Record<string, readonly ["global" | "space", string, string]>;
  /** HTTP routes under `/api/<id>/` and their permission rules. */
  routes?: { rules: Record<string, RouteRule>; register(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string): void | Promise<void> };
  /** Instance settings under the top-level key `<id>`. Not read yet. */
  config?: { schema: z.ZodObject; section: Section };
  /** The key `<id>` of a space's settings: called when the value changes, returns the cleaned value or throws. Not read yet. */
  spaceSettings?: { normalize(next: unknown, prev: unknown): unknown };
  /** The module's own migrations, from version 1, append only. Not read yet. */
  migrations?: readonly string[];
  /** Its tables in a pull between devices; `device`: tables that stay on this device. Not read yet. */
  pull?: { tables?: Table[]; device?: string[] };
  /** Handlers for the extension points of the core paths. */
  extends?: { [K in keyof ExtensionPoints]?: ExtensionPoints[K][] };
  /** Called once after start-up, before runs begin; awaited when asynchronous; the returned function runs at shutdown. */
  start?(ctx: { app: App; background: boolean }): void | (() => void) | Promise<void | (() => void)>;
  /** Sub-commands of the omem command line. Not read yet. */
  cli?(program: Command, open: () => App): void;
};
