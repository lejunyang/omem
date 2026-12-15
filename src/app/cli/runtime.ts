import { OWNER } from "../../core/users.ts";
import { useProcessZone } from "../../core/util.ts";
import { resolve } from "node:path";
import type { Command } from "commander";
import { cancelRun, getRun, waitForAnswerRun, waitForRun, type Run } from "../../kernel/agent/run/runs.ts";
import { App, type AppEvent } from "../../core/app.ts";
import { omemHome } from "../../core/config.ts";
import { ensurePersonalSpace } from "../../core/spaces.ts";
import { boot } from "../../main.ts";
import { loadProbedModelNames } from "../../loops/improve/probe.ts";

export function cliRuntime(program: Command) {
  const home = () => (program.opts().home ? resolve(program.opts().home) : omemHome());
  // Commands this one starts (a device's agent bridge, `omem peer acp`) use the same data directory.
  program.hook("preAction", () => {
    if (program.opts().home) process.env.OMEM_HOME = home();
  });
  const open = () => {
    const app = App.open(home());
    useProcessZone(app.config.timezone);
    ensurePersonalSpace(app);
    // Model names an older version's probes kept (`probe:*`) carried into the one table before anything is printed,
    // as the service does at startup (main.ts); runs are named there, not here.
    loadProbedModelNames(app, false);
    return app;
  };

  // Standalone imports need the same trusted format registrations as the server.
  let closeImportFormats: (() => void) | undefined;
  program.hook("postAction", () => closeImportFormats?.());
  async function loadImportFormats(app: App) {
    const { loadPlugins, forgetPlugin } = await import("../../kernel/modules/plugins/registry.ts");
    const plugins = await loadPlugins(app, undefined, manifest => manifest.permissions.sourceParser);
    closeImportFormats = () => {
      for (const plugin of plugins) if (plugin.source === "data") forgetPlugin(plugin.manifest.id);
    };
  }

  /** Is an omem service already running on this library? Then let it run the job. */
  async function runningServer(app: App) {
    try {
      const res = await fetch(`http://127.0.0.1:${app.config.port}/api/settings`, { signal: AbortSignal.timeout(800), headers: app.config.token ? { authorization: `Bearer ${app.config.token}` } : {} });
      if (!res.ok) return null;
      const body = (await res.json()) as { home?: string };
      return body.home && resolve(body.home) === resolve(app.home) ? `http://127.0.0.1:${app.config.port}` : null;
    } catch {
      return null;
    }
  }

  function printEvent(ev: { type: string; data: { text?: string; title?: string; status?: string } }, stream: boolean, state: { last: string }) {
    if (stream && ev.type === "text-delta") process.stdout.write(ev.data.text ?? "");
    else if (ev.type === "tool" && ev.data.status !== "completed") process.stderr.write(`\x1b[2m· ${ev.data.title}\x1b[0m\n`);
    else if (ev.type === "status" && ev.data.text !== state.last) process.stderr.write(`\x1b[2m${(state.last = ev.data.text ?? "")}\x1b[0m\n`);
  }

  /**
   * Run jobs and stream the first one’s progress. Uses the running service when there is
   * one (it holds the agent tools); otherwise starts a temporary in-process one.
   */
  function abortQuiet(booted: { server: { close(): unknown } } | null) {
    try {
      booted?.server.close();
    } catch {}
  }

  async function runJob(make: (app: App, userId: string) => Run | Run[] | { runId: string | null; reply?: string | null } | Promise<Run[] | { runId: string | null; reply?: string | null }>, opts: { stream?: boolean; children?: boolean; answer?: boolean } = {}) {
    const local = open();
    const remote = await runningServer(local);
    const booted = remote ? null : await boot(home(), { port: 0, quiet: true, background: false });
    const app = booted?.app ?? local;
    const requested = await make(app, OWNER);
    const created = Array.isArray(requested) ? requested[0] : requested;
    const remaining = Array.isArray(requested) ? requested.slice(1) : [];
    if ("reply" in created && created.reply) {
      console.log(created.reply);
      abortQuiet(booted);
      return { status: "done", output: { answer: created.reply } } as unknown as Run;
    }
    const runId = ("runId" in created ? created.runId : created.id)!;
    const state = { last: "" };
    const front = opts.answer && getRun(app, runId).kind === "front";
    const stream = opts.stream !== false && !front;
    let abortSse: AbortController | undefined;
    if (remote) {
      abortSse = new AbortController();
      void (async () => {
        try {
          const res = await fetch(`${remote}/api/events?run=${runId}${app.config.token ? `&token=${app.config.token}` : ""}`, { signal: abortSse!.signal });
          const reader = res.body!.getReader();
          const dec = new TextDecoder();
          let buf = "";
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let i;
            while ((i = buf.indexOf("\n\n")) >= 0) {
              const line = buf.slice(0, i);
              buf = buf.slice(i + 2);
              if (line.startsWith("data: ")) {
                const e = JSON.parse(line.slice(6)) as AppEvent;
                if (e.type === "run-event") printEvent(e.event as never, stream, state);
              }
            }
          }
        } catch {}
      })();
    } else
      app.events.on("event", (e: AppEvent) => {
        if (e.type === "run-event" && e.runId === runId) printEvent(e.event as never, stream, state);
      });
    let awaiting = runId;
    const cancelRequested = () => {
      for (const id of new Set([runId, awaiting, ...remaining.map(r => r.id)])) {
        if (!["queued", "running"].includes(getRun(app, id).status)) continue;
        // Running jobs must be stopped by the service that owns their abort controllers.
        if (remote) void fetch(`${remote}/api/runs/${id}/cancel`, {
          method: "POST", headers: app.config.token ? { authorization: `Bearer ${app.config.token}` } : {},
        }).then(async res => {
          const out = await res.json() as { error?: string };
          if (!res.ok) throw new Error(out.error ?? res.statusText);
        }).catch(e => console.error(`取消运行 ${id} 失败：${(e as Error).message}`));
        else cancelRun(app, id);
      }
    };
    process.on("SIGINT", cancelRequested);
    const r = opts.answer ? await waitForAnswerRun(app, runId, id => { awaiting = id; }) : await waitForRun(app, runId);
    if (opts.answer && (front || r.id !== runId) && typeof r.output.answer === "string") process.stdout.write(r.output.answer);
    if (opts.children) {
      const { listRuns } = await import("../../kernel/agent/run/runs.ts");
      for (const child of listRuns(app, { parentId: runId, limit: 200 }).reverse()) {
        process.stderr.write(`\x1b[2m等待：${child.title}\x1b[0m\n`);
        const c = await waitForRun(app, child.id);
        process.stderr.write(`${c.status === "done" ? "✓" : "✗"} ${c.title}${c.error ? "：" + c.error : ""}\n`);
      }
    }
    for (const next of remaining) {
      awaiting = next.id;
      const batch = await waitForRun(app, next.id);
      process.stderr.write(`${batch.status === "done" ? "✓" : "✗"} ${batch.title}${batch.error ? "：" + batch.error : ""}\n`);
    }
    process.off("SIGINT", cancelRequested);
    process.stdout.write("\n");
    if (r.status === "failed") console.error(`\n运行失败：${r.error}`);
    abortSse?.abort();
    await booted?.server.close();
    return r;
  }

  return { home, open, runJob, runningServer, loadImportFormats };
}

export type CliRuntime = ReturnType<typeof cliRuntime>;
