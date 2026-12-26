// What a built-in module declares about itself (docs/v2/restructure.md §4, docs/v2/restructure/modules.md §3.2).
// A module is a directory of the repository plus this manifest; the host (host.ts) reads the manifests
// from one static list and leaves out the modules the settings turn off. Fields are wired in as the
// registration kinds move: a field the host does not read yet says so.
import type { Command } from "commander";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { z } from "zod";
import type { RunHandler } from "../agent/run/runs.ts";
import type { RouteRule } from "../identity/routes.ts";
import type { SpacePerm } from "../identity/permissions.ts";
import type { Section } from "../identity/settings-sections.ts";
import type { App } from "../../core/app.ts";
import type { Config } from "../../core/config.ts";
import type { Table } from "../peers/pull-data.ts";
import type { Schedule } from "../runs/scheduler.ts";
import type { ExtensionPoints } from "./extension-points.ts";
import type { ConsumerDeclaration, ContextDeclaration } from "./context-types.ts";

/** A module's instance settings under the top-level key `<id>` (docs/v2/restructure/channels-config.md 2.4). */
export type ModuleConfig<S extends z.ZodObject = z.ZodObject> = {
  schema: S;
  section: Section;
  /** Paths relative to this section; the empty path controls the entire section. */
  fields?: Record<string, { section?: Section; owner?: boolean; public?: boolean }>;
  /**
   * Fields of the section whose value names an environment variable holding a secret (`appSecretEnv`): read from
   * the section as stored, never parsed, for every module the host knows, on or off. A sandboxed run never sees them
   * (agent/run/own-run.ts sandboxSecretEnv).
   */
  secretEnvKeys?: readonly (string | { key: string; defaultName: string })[];
  /** Environment variables the module keeps secret whatever its settings say. Kept out of the sandbox the same way. */
  secretEnvLiterals?: readonly string[];
};

export const noJudgeActions = ["run", "hold", "skip"] as const;
export type ModelTask = {
  id: string;
  label: string;
  /** 向量、重排等任务内的步骤没有独立通道。 */
  lane?: "P0" | "P1" | "P2" | "P3";
  /** 只有经过轻判的任务才填。A2 由心跳巡检读取，其余入口在 B1 接入。 */
  onNoJudge?: (typeof noJudgeActions)[number];
  /** 回放沿用原任务的判断路线，单独计费，结果只返回给发起人。 */
  replayOf?: string;
};

/** Assignment and compatibility rules shared by the role editor and permission evaluator. */
export type CapabilityDefinition = readonly [scope: "global" | "space", name: string, description: string, policy?: {
  /** Requires an explicit grant, not a preset heuristic such as the observer's ".view" suffix. */
  explicitOnly?: true;
  /** Do not infer this grant even for a read-only observer with a legacy space editor membership. */
  observerDefault?: false;
  /** Coarse space permission that already covered this operation (including its global @* form). */
  legacySpacePermission?: SpacePerm;
  denyOnMirror?: true;
}];

export type ModuleManifest = {
  /** Lower-case letters and digits, as a plugin id. Names the settings key, the capability prefix and `/api/<id>/`. */
  id: string;
  label: string;
  description?: string;
  /** Other built-in modules this one needs. One of them off turns this one off too. */
  requires?: string[];
  /** 提供的 context 种类；这一期还没有读取方。 */
  context?: readonly ContextDeclaration[];
  /** 消费者的 context 读写关系；这一期还没有读取方。 */
  consumers?: readonly ConsumerDeclaration[];
  /** 从核心移除后由本模块声明的旧角色、运行种类、定时名；每个名字只能由一个模块接管，关闭时保留数据。 */
  adopts?: { roles?: readonly string[]; runKinds?: readonly string[]; schedules?: readonly string[] };
  /** The bundled plugin whose profiles and skills come with this module. */
  plugin?: string;
  /** Profiles and skills colocated with the module, resolved beside its manifest in src or dist. */
  pluginDir?: URL;
  /** Pending cards and runs still belong to their module even after a restart with it disabled. */
  askHandlers?: string[];
  runInputKeys?: string[];
  /** Veto a saved outbound reply owned by this module, even after restart. Non-owned replies must pass. */
  recoveredReplyAllowed?: (app: App, from: { userId: string; createdAt: number; threadSettings: Readonly<Record<string, unknown>> }) => boolean | Promise<boolean>;
  roles?: { name: string; file: URL; group: string; upkeep?: boolean }[];
  runKinds?: Record<string, RunHandler>;
  /** 历史计数也要查，按全部内置角色展开，含已关闭模块。 */
  modelTasks?: (roles: readonly string[]) => readonly ModelTask[];
  schedules?: { id: string; kind: string; cron: string; enabled: boolean; label: string; run(app: App, s: Schedule): unknown | Promise<unknown> }[];
  /** The groups its tools are in (tool-help.ts TOOL_GROUPS): `capability` is a capability or permission name, `doc` the page skills/omem/references/<doc>.md. */
  toolGroups?: { id: string; label: string; capability: string; doc: string; tools: string[]; /** Hardly ever used: the index in every session has only the tools' names. */ names?: boolean }[];
  /** Hand-in tools are only granted directly. Starters can launch coding or review. Review checks may use the tools marked for review. */
  toolMarks?: { handIn?: string[]; startsCode?: string[]; review?: string[] };
  /** Capabilities, keys starting with `<id>.`; values as in auth/capabilities.ts. */
  capabilities?: Record<string, CapabilityDefinition>;
  /** HTTP routes under `/api/<id>/` and their permission rules. */
  routes?: {
    rules: Record<string, RouteRule>;
    /** Exact method and path of existing, authenticated routes outside the module prefix. */
    legacy?: string[];
    /**
     * Core routes live under `/api/<id>/` too (paths about one of its records, served by other parts): while
     * the module is off only its own rules close, not the whole prefix (src/app/http/server.ts).
     */
    sharedPrefix?: boolean;
    spaceOf?(app: App, through: string, value: string): Promise<string | null>;
    register(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string): void | Promise<void>;
  };
  /** Instance settings under the top-level key `<id>`. */
  config?: ModuleConfig;
  /** The key `<id>` of a space's settings: called when the value changes, returns the cleaned value or throws. */
  spaceSettings?: { normalize(next: unknown, prev: unknown): unknown };
  /** The module's own migrations, from version 1, append only. */
  migrations?: readonly string[];
  /** Its tables in a pull between devices; `device`: tables that stay on this device. */
  pull?: {
    tables?: Table[];
    device?: string[];
    /** Leave existing rows in place and stop syncing new data while the module is disabled. */
    enabledOnly?: boolean;
    /** Place a moved table after its existing predecessor; unanchored tables remain appended. */
    after?: Record<string, string>;
  };
  /** Handlers for the extension points of the core paths. */
  extends?: { [K in keyof ExtensionPoints]?: ExtensionPoints[K][] };
  /** Called once after start-up, before runs begin; awaited when asynchronous; the returned function runs at shutdown. */
  start?(ctx: { app: App; background: boolean }): void | (() => void) | Promise<void | (() => void)>;
  /** Setup wizard entry for an enabled built-in channel. */
  channelSetup?(app: App, out: (line: string) => void): Promise<{ label: string; enabled: boolean; configure(enabled: boolean): Promise<void> }>;
  channelSettings?: {
    restart?: { label: string; snapshot(config: Config): unknown };
    /** Legacy private-chat command settings, shown only to the owner. */
    privateChat?(app: App): { enabled: boolean; ai: string; group: string };
  };
  /** Sub-commands of the omem command line. */
  cli?(program: Command, open: () => App | Promise<App>): void;
};
