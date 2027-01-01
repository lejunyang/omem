import { telemetryRunStatus } from "../kernel/modules/plugins/telemetry/telemetry-runs.ts";
import { EventBus } from "./event-bus.ts";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadConfig, omemHome, type Config } from "./config.ts";
import { dbBackend, type Db, stopDbThreads, dbAfter } from "./db.ts";
import { openDatabase } from "../kernel/db/database.ts";
import { disableGitFsmonitor, ensureLibraryRepo } from "./git.ts";
import { registerCommandHost } from "../kernel/base/protected-commands.ts";
import { useKeyHome } from "../kernel/agent/ai/ai-keys.ts";
import { useModelNames } from "../kernel/agent/ai/model-names.ts";
import { recordIncident } from "../kernel/base/diagnostics/incidents.ts";
import { syncModules } from "../kernel/modules/host.ts";
import { stopScheduler } from "../kernel/runs/scheduler.ts";
import "../app/module-code.ts";

export type AppEvent =
  | { type: "channel-events"; events: import("../kernel/channels/events.ts").ChannelEvent[] }
  | { type: "remote-grant-ended"; userId: string; sessionId: string; grantId: string; ended: "expired" | "revoked" | "closed" }
  | { type: "work"; workId: string }
  | { type: "network"; policyId: string }
  | { type: "run"; runId: string; status: string }
  | { type: "run-event"; runId: string; seq: number; event: { type: string; data: unknown; at: string } }
  | { type: "notification"; id: string; title: string; body: string; link?: string | null }
  | { type: "changed"; entity: "source" | "page" | "memory" | "item" | "card" | "space" | "requirement" | "code-task" | "code-tour" | "rule" | "design" | "mock-set"; id: string; spaceId?: string }
  | { type: "changed"; entity: "mock-proposal"; id: string; proposalId: string; spaceId: string; runId: string | null; conversationId: string | null }
  | { type: "changed"; entity: "browser-watch"; id: string; spaceId: string; eventId: string }
  | { type: "changed"; entity: "uidesign-spec" | "uidesign-spec-proposal" | "uidesign-check"; id: string; spaceId?: string }
  | { type: "ask"; id: string; status: string; conversationId: string | null }
  | { type: "conversation"; conversationId: string }
  | { type: "ui"; id: string; conversationId: string }
  | { type: "plugin"; plugin: string; conversationId: string; blockId?: string; settings?: boolean }
  /** Something inside omem a rule may be about (rules/omem-events.ts); not sent to pages. */
  | { type: "omem"; event: import("../loops/rules/types.ts").OmemFacts; at?: string; eventId?: string };

/** Shared process context. Services take it instead of importing globals. */
export class App {
  readonly events = new EventBus();
  readonly libraryDir: string;
  readonly filesDir: string;
  readonly runsDir: string;
  baseUrl = "";
  /** The HTTPS (HTTP/2) listener for browsers, when `https` is configured (server/secure.ts); "" otherwise. */
  secureUrl = "";
  /** Token that internal tools (MCP bridge) use to call back into the API. */
  internalToken = "";

  readonly home: string;
  readonly config: Config;
  readonly db: Db;

  constructor(home: string, config: Config, db: Db) {
    // Absolute: paths under it are handed to processes (git) that run in other directories.
    this.home = resolve(home);
    useKeyHome(this.home);
    this.config = config;
    // Which built-in modules are on is settled here, for every entry point that opens the data (kernel/modules/host.ts).
    syncModules(config);
    this.db = db;
    useModelNames(this);
    const close = db.close.bind(db);
    db.close = () => { stopScheduler(this); void stopDbThreads(db); close(); this.events.emitNow("close"); };
    this.libraryDir = join(this.home, "library");
    this.filesDir = join(this.home, "files");
    this.runsDir = join(this.home, "runs");
    for (const dir of [this.libraryDir, this.filesDir, this.runsDir]) mkdirSync(dir, { recursive: true });
    ensureLibraryRepo(this.libraryDir);
    registerCommandHost(this);
  }

  async emit(event: AppEvent) {
    if (event.type === "run") await telemetryRunStatus(this, event.runId, event.status);
    await this.events.emit("event", event);
  }

  /**
   * The SQLite file, or the PostgreSQL database `database.backend` selects. An unusable PostgreSQL
   * database (driver missing, unreachable, empty, other structure version) throws: the service does not start.
   */
  static async open(home = omemHome()) {
    disableGitFsmonitor();
    mkdirSync(home, { recursive: true });
    const config = loadConfig(home);
    const app = new App(home, config, await openDatabase(home, config, "app"));
    if (config.node.mode !== "relay" && dbBackend(app.db) === "postgres") {
      // Selects the full-text ranking (rebuilding beside the active index when it changed); queries go on meanwhile.
      void import("../context/search/postgres/postgres-text.ts").then(({ preparePostgresTextIndex }) => dbAfter(() => preparePostgresTextIndex(app))).then(({ ready }) => ready)
        .catch((error: unknown) => dbAfter(async () => {
          if (!app.db.isOpen) return;
          await recordIncident(app, { area: "search", code: "postgres-text-start", severity: "error", message: `PostgreSQL 全文检索启动失败：${String(error)}`, fingerprint: "postgres-text-start" });
        }));
    }
    return app;
  }
}
