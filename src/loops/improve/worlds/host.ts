import { fork } from "node:child_process";
import { closeSync, constants, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { cp, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { z } from "zod";
import { readConfigDocument, type configSchema } from "../../../core/config.ts";
import { setKey } from "../../../kernel/agent/ai/ai-keys.ts";
import { killTree } from "../../../kernel/base/procs.ts";
import type { JobName, JobOutput, JobParams } from "./inside.ts";

/**
 * One replay in a process of its own (docs/v2/loops/worlds.md 第 5 节): the frozen data directory is copied, a child
 * opens the copy with its clock at `at` and runs one job through the same entry points the service uses, and the copy
 * is deleted. What came out stays in `out`: `result.json`, `log.txt` and `products/` (products.ts).
 */
/** config.json as it is written: what is left out has its default. */
export type Settings = Partial<z.input<typeof configSchema>>;
export type WorldJob<N extends JobName = JobName> = {
  /** A data directory nothing has open. It is only read. */
  home: string;
  at: string;
  name: N;
  params: JobParams<N>;
  /** An empty or new directory. */
  out: string;
  /** Where the copy goes once the job went through, for a next one that takes up from there: a new directory. Otherwise it is deleted. */
  keep?: string;
  /** Settings for this replay; a section given here takes the place of the whole section in the frozen one. */
  config?: Settings;
  /** API keys the backends or the decision model need, by provider id: they go into the copy only. */
  keys?: Record<string, string>;
  timeoutMs: number;
};
export type JobResult<O = unknown> = {
  /** `failed`: the job said why; `timeout`: stopped at `timeoutMs`; `crashed`: the process ended without a word, or did not stop. */
  status: "done" | "failed" | "timeout" | "crashed";
  error?: string;
  /** The end of the log, when it did not go through. */
  log?: string;
  output?: O;
  ms: number;
};
/** What the child is told (`out/job.json`). Settings and keys are in the copy, not here. */
export type ChildJob = Pick<WorldJob, "at" | "name" | "params" | "timeoutMs"> & { home: string; out: string };

/** How long after its own limit a child may take to put its products away. */
const GRACE_MS = 60_000;
const LOG_TAIL = 4000;

/** Settings of a replay whatever the frozen ones say: it talks on no channel, looks nothing up outside, opens no other port and leaves no agent behind. */
function worldConfig(frozen: Record<string, unknown>, given: Settings = {}) {
  const config = { ...frozen, ...given } as Record<string, Record<string, unknown> | undefined>;
  const { modules, web, agents, longTasks } = config;
  return {
    ...config,
    modules: { ...modules, disabled: [...new Set([...(modules?.disabled as string[] | undefined ?? []), "lark", "telegram", "onebot"])] },
    web: { ...web, search: { ...(web?.search as object | undefined), providers: [] } },
    // A held agent outlives the process on purpose, for a restart that never comes here.
    agents: { ...agents, restartHold: { enabled: false } },
    // Work under way when it was frozen is not taken up again, and what it hangs on may not have been frozen with it.
    longTasks: { ...longTasks, auto: { ...(longTasks?.auto as object | undefined), studies: false, code: false, agentWork: false } },
    https: undefined, preview: undefined,
  };
}

/** Plugins stay behind: they are code of their own, with services and logins of their own. */
const copied = (home: string) => (path: string) => path !== join(home, "plugins");

export async function runInWorld<N extends JobName>(job: WorldJob<N>): Promise<JobResult<JobOutput<N>>> {
  const started = Date.now(), home = resolve(job.home), out = resolve(job.out), copy = join(out, "home");
  mkdirSync(out, { recursive: true });
  if (readdirSync(out).length) throw new Error(`产物目录不是空的：${out}`);
  // Earlier than the library tells of, it would work with what had not happened yet. Only a past run's text is asked for so.
  const frozen = existsSync(join(home, "world.json")) ? (JSON.parse(readFileSync(join(home, "world.json"), "utf8")) as { at: string }).at : null;
  if (frozen && job.name !== "task-text" && Date.parse(job.at) < Date.parse(frozen)) throw new Error(`回放的时刻 ${job.at} 早于冻结的时刻 ${frozen}：库里已经有那之后的内容`);
  try {
    await cp(home, copy, { recursive: true, filter: copied(home), mode: constants.COPYFILE_FICLONE });
    writeFileSync(join(copy, "config.json"), JSON.stringify(worldConfig(readConfigDocument(home), job.config), null, 2));
    for (const [id, key] of Object.entries(job.keys ?? {})) setKey(copy, id, key);
    const told: ChildJob = { home: copy, out, at: job.at, name: job.name, params: job.params, timeoutMs: job.timeoutMs };
    writeFileSync(join(out, "job.json"), JSON.stringify(told, null, 2));
    const ended = await runChild(told);
    const result: JobResult<JobOutput<N>> = ended.done
      ? JSON.parse(readFileSync(join(out, "result.json"), "utf8"))
      : { status: "crashed", error: ended.why, ms: Date.now() - started };
    if (result.status !== "done") result.log = readFileSync(join(out, "log.txt"), "utf8").slice(-LOG_TAIL);
    writeFileSync(join(out, "result.json"), JSON.stringify(result, null, 2));
    // The keys were for this process alone.
    if (job.keep && result.status === "done") await cp(copy, resolve(job.keep), { recursive: true, errorOnExist: true, force: false, filter: path => path !== join(copy, "secrets") });
    return result;
  } finally {
    // Windows lets go of a killed process's files a moment later.
    await rm(copy, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
}

/** The child says when it is done and waits: it is stopped from here together with everything it started, whichever way it ended. */
function runChild(job: ChildJob): Promise<{ done: true } | { done: false; why: string }> {
  const file = join(dirname(fileURLToPath(import.meta.url)), import.meta.url.endsWith(".ts") ? "child.ts" : "child.js");
  // The address and token of the omem this runs beside are not the child's to use.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("OMEM_")));
  const log = openSync(join(job.out, "log.txt"), "a");
  const child = fork(file, [join(job.out, "job.json")], {
    execArgv: [], stdio: ["ignore", log, log, "ipc"],
    env: { ...env, OMEM_HOME: job.home, GIT_AUTHOR_DATE: job.at, GIT_COMMITTER_DATE: job.at },
  });
  closeSync(log);
  return new Promise((ok, fail) => {
    const limit = setTimeout(() => stop({ done: false, why: `超过 ${Math.round((job.timeoutMs + GRACE_MS) / 1000)} 秒没有停下来，整个进程被结束了` }), job.timeoutMs + GRACE_MS);
    let ended: { done: true } | { done: false; why: string } | undefined;
    const stop = (how: typeof ended) => { ended ??= how; if (child.pid) killTree(child.pid); };
    child.once("message", () => stop({ done: true }));
    child.once("error", fail);
    child.once("exit", (code, signal) => {
      clearTimeout(limit);
      ok(ended ?? { done: false, why: `进程自己退出了（${signal ?? `退出码 ${code}`}）` });
    });
  });
}
