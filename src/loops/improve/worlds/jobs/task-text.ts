import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { allProfiles } from "../../../../core/config.ts";
import { one } from "../../../../core/db.ts";
import { cancelRun, createRun, getRun, runUser, type Run, type RunKind } from "../../../../kernel/agent/run/runs.ts";
import { promptOfEvent } from "../../../../kernel/agent/prompt/prompt-log.ts";
import type { App, AppEvent } from "../../../../core/app.ts";
import type { World } from "../inside.ts";

/** What a run was started from, enough to start it again somewhere else. */
export type Task = Pick<Run, "title" | "spaceId" | "input"> & { kind: RunKind; userId: string };
export type Texts = { system: string | null; message: string };

/** The first thing a run told an agent, as the prompt log kept it; null when it said nothing or the text is gone. */
export async function firstPrompt(app: App, runId: string): Promise<Texts | null> {
  const seq = (await one<{ seq: number }>(app.db, "select seq from run_events where run_id = ? and type = 'prompt' order by seq limit 1", runId))?.seq;
  const kept = seq === undefined ? null : await promptOfEvent(app, runId, seq);
  return kept?.message ? { system: kept.system, message: kept.message } : null;
}

export const taskOf = async (app: App, { kind, title, spaceId, input, id }: Run): Promise<Task> => ({ kind, title, spaceId, input, userId: await runUser(app, id) });

/** Every backend keeps its name and model, which the choice of AI goes by, and starts an agent that says nothing. */
function silence({ config }: App) {
  const file = join(dirname(fileURLToPath(import.meta.url)), import.meta.url.endsWith(".ts") ? "../silent-agent.ts" : "../silent-agent.js");
  const profiles = allProfiles(config).map(p => ({ id: p.id, name: p.name, source: p.source, model: p.model, effort: p.effort, transport: "acp" as const, command: process.execPath, args: [file], env: {}, idleTimeoutMs: p.idleTimeoutMs }));
  // Backends on an API key come from `ai.providers` and could not be replaced while it lists them.
  config.ai = { ...config.ai, providers: [] };
  config.agents = { ...config.agents, profiles };
}

/** Starts a run again and stops it once it has told an agent its first task; nobody answers it. */
export async function taskText({ app, signal }: World, task: Task): Promise<{ run: string; texts: Texts }> {
  silence(app);
  const run = await createRun(app, { ...task, userId: task.userId });
  await new Promise<void>((ok, fail) => {
    const listen = (e: AppEvent) => {
      if (e.type === "run-event" && e.runId === run.id && e.event.type === "prompt") ok();
      // Over without having told one anything: it failed, or what it was to do has been done since.
      else if (e.type === "run" && e.runId === run.id && ["done", "failed", "cancelled"].includes(e.status)) ok();
    };
    app.events.on("event", listen);
    signal.addEventListener("abort", () => fail(signal.reason), { once: true });
  });
  await cancelRun(app, run.id);
  const texts = await firstPrompt(app, run.id);
  if (!texts) {
    const { error, output } = await getRun(app, run.id);
    throw new Error(`「${task.title}」没有走到给 AI 发任务那一步：${error ?? output.summary ?? "没有留下原文"}`);
  }
  return { run: run.id, texts };
}
