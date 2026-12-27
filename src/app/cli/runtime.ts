import { resolve } from "node:path";
import type { Command } from "commander";
import { cancelRun, getRun, waitForAnswerRun, waitForRun, type Run } from "../../kernel/agent/run/runs.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import type { App, AppEvent } from "../../core/app.ts";
import { omemHome } from "../../core/config.ts";
import { dbAfter } from "../../core/db.ts";
import { boot } from "../../main.ts";
import { openCliApp } from "./open.ts";

/**
 * Is an omem service already running on this library? Then let it run the job. Its first answer after a start
 * loads the settings page code (most of a second on a slow disk): a closed port fails at once, so only a slow
 * service waits the longer limit, rather than being taken for none and the job run here on the same library.
 */
export async function runningServer(app: App) {
  try {
    const res = await fetch(`http://127.0.0.1:${app.config.port}/api/settings`, { signal: AbortSignal.timeout(3000), headers: app.config.token ? { authorization: `Bearer ${app.config.token}` } : {} });
    if (!res.ok) return null;
    const body = (await res.json()) as { home?: string };
    return body.home && resolve(body.home) === resolve(app.home) ? `http://127.0.0.1:${app.config.port}` : null;
  } catch {
    return null;
  }
}

type Made = Run | Run[] | { runId: string | null; reply?: string | null };
type JobOptions = { stream?: boolean; children?: boolean; answer?: boolean };
export function cliRuntime(program: Command) {
  const home = () => (program.opts().home ? resolve(program.opts().home) : omemHome());
  // Commands this one starts (a device's agent bridge, `omem peer acp`) use the same data directory.
  program.hook("preAction", () => {
    if (program.opts().home) process.env.OMEM_HOME = home();
  });
  const open = () => openCliApp(home());
  const openAt = (dir?: string) => openCliApp(dir ?? home());

  // Standalone imports need the same trusted format registrations as the server.
  let closeImportFormats: (() => void) | undefined;
  program.hook("postAction", () => closeImportFormats?.());
  async function loadImportFormats(app: App) {
    const { loadPlugins, forgetPlugin } = await import("../../kernel/modules/plugins/registry.ts");
    const plugins = await loadPlugins(app, undefined, manifest => manifest.permissions.sourceParser || !!manifest.permissions.material);
    closeImportFormats = () => {
      for (const plugin of plugins) if (plugin.source === "data") forgetPlugin(plugin.manifest.id);
    };
  }

  function printEvent(ev: { type: string; data: { text?: string; title?: string; status?: string } }, stream: boolean, state: { last: string; wrote: boolean }) {
    if (stream && ev.type === "text-delta" && ev.data.text) {
      state.wrote = true;
      process.stdout.write(ev.data.text);
    } else if (ev.type === "tool" && ev.data.status !== "completed") process.stderr.write(`\x1b[2m· ${ev.data.title}\x1b[0m\n`);
    else if (ev.type === "status" && ev.data.text !== state.last) process.stderr.write(`\x1b[2m${(state.last = ev.data.text ?? "")}\x1b[0m\n`);
  }

  /**
   * Run jobs and stream the first one’s progress. Uses the running service when there is
   * one (it holds the agent tools); otherwise starts a temporary in-process one.
   */
  async function runJob(make: (app: App, userId: string) => Made | Promise<Made>, opts: JobOptions = {}) {
    const local = await open();
    const remote = await runningServer(local);
    const booted = remote ? null : await boot(home(), { port: 0, quiet: true, background: false });
    const app = booted?.app ?? local;
    try {
      const requested = await make(app, (await hostAccount(app)).userId);
      const created = Array.isArray(requested) ? requested[0] : requested;
      const runId = created && ("runId" in created ? created.runId : created.id);
      const answer = created && "reply" in created ? created.reply : null;
      if (!runId || answer) {
        if (answer) console.log(answer);
        return { status: "done" as const, output: { answer }, id: null, error: null };
      }
      return await waitForJobs(app, remote, runId, Array.isArray(requested) ? requested.slice(1) : [], opts);
    } finally { await booted?.server.close(); }
  }

  async function waitForJobs(app: App, remote: string | null, runId: string, remaining: Run[], opts: JobOptions) {
    const state = { last: "", wrote: false };
    const front = opts.answer && (await getRun(app, runId)).kind === "front";
    const stream = opts.stream !== false && !front;
    const onEvent = (e: AppEvent) => {
      if (e.type === "run-event" && e.runId === runId) printEvent(e.event as never, stream, state);
    };
    const abortSse = new AbortController();
    if (remote) {
      void (async () => {
        try {
          const res = await fetch(`${remote}/api/events?run=${encodeURIComponent(runId)}`, {
            signal: abortSse.signal, headers: app.config.token ? { authorization: `Bearer ${app.config.token}` } : {},
          });
          const reader = res.body!.getReader();
          const dec = new TextDecoder();
          let buf = "";
          for (;;) {
            const { value, done } = await reader.read();
            if (done || abortSse.signal.aborted) break;
            buf += dec.decode(value, { stream: true });
            let i;
            while ((i = buf.indexOf("\n\n")) >= 0) {
              const line = buf.slice(0, i);
              buf = buf.slice(i + 2);
              if (line.startsWith("data: ")) {
                onEvent(JSON.parse(line.slice(6)) as AppEvent);
              }
            }
          }
        } catch {}
      })();
    } else app.events.on("event", onEvent);
    let awaiting = runId;
    const cancelRequested = () => dbAfter(async () => {
      for (const id of new Set([runId, awaiting, ...remaining.map(r => r.id)])) {
        if (!["queued", "running"].includes((await getRun(app, id)).status)) continue;
        // Running jobs must be stopped by the service that owns their abort controllers.
        if (remote) void fetch(`${remote}/api/runs/${id}/cancel`, {
          method: "POST", headers: app.config.token ? { authorization: `Bearer ${app.config.token}` } : {},
        }).then(async res => {
          const out = await res.json() as { error?: string };
          if (!res.ok) throw new Error(out.error ?? res.statusText);
        }).catch(e => console.error(`取消运行 ${id} 失败：${(e as Error).message}`));
        else await cancelRun(app, id);
      }
    });
    const waitOther = async (next: Run) => {
      awaiting = next.id;
      const batch = await waitForRun(app, next.id);
      process.stderr.write(`${batch.status === "done" ? "✓" : "✗"} ${batch.title}${batch.error ? "：" + batch.error : ""}\n`);
      if (batch.status === "failed") process.exitCode = 1;
    };
    process.on("SIGINT", cancelRequested);
    try {
      const r = opts.answer ? await waitForAnswerRun(app, runId, id => { awaiting = id; }) : await waitForRun(app, runId);
      // The subscription is live only. A fast answer can finish before it connects.
      if (opts.answer && (!state.wrote || r.id !== runId) && typeof r.output.answer === "string") process.stdout.write(r.output.answer);
      if (opts.children) {
        const { listRuns } = await import("../../kernel/agent/run/runs.ts");
        for (const child of (await listRuns(app, { parentId: runId, limit: 200 })).reverse()) {
          process.stderr.write(`\x1b[2m等待：${child.title}\x1b[0m\n`);
          await waitOther(child);
        }
      }
      for (const next of remaining) await waitOther(next);
      process.stdout.write("\n");
      if (r.status === "failed") {
        process.exitCode = 1;
        console.error(`\n运行失败：${r.error}`);
      }
      return r;
    } finally {
      process.off("SIGINT", cancelRequested);
      abortSse.abort();
      if (!remote) app.events.off("event", onEvent);
    }
  }

  return { home, open, openAt, runJob, runningServer, loadImportFormats };
}

export type CliRuntime = ReturnType<typeof cliRuntime>;
