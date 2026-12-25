import { Worker } from "node:worker_threads";
import { HttpError } from "../../../core/util.ts";
import type { Sampled } from "./cpu-samples.ts";

/**
 * What the main thread does, function by function, for a stretch of time (docs/v2/kernel/db/async-db.md stage 0): the loop
 * monitor tells how long it was held and by what kind of step, this tells whose. V8's own sampler, a hundred times a
 * second, read by a worker thread; no port is opened. It costs next to nothing while it runs, but starting it holds the
 * thread for up to a second (every function compiled so far is listed), so it is run when asked for, never by itself.
 */
let running: Promise<Sampled> | null = null;

export function sampleMainThread(seconds: number, root: string): Promise<Sampled> {
  if (running) throw new HttpError(409, "已经在采样，等它结束再来");
  const file = new URL(import.meta.url.endsWith(".ts") ? "./cpu-sampling-worker.ts" : "./cpu-sampling-worker.js", import.meta.url);
  running = new Promise<Sampled>((done, fail) => {
    const worker = new Worker(file, { workerData: { seconds, root } });
    worker.unref();
    worker.once("message", (m: { result?: Sampled; error?: string }) => (m.result ? done(m.result) : fail(new HttpError(500, `没采到样：${m.error}`))));
    worker.once("error", (e) => fail(new HttpError(500, `没采到样：${e.message}`)));
    worker.once("exit", () => fail(new HttpError(500, "没采到样：采样线程提前结束了")));
  }).finally(() => { running = null; });
  return running;
}
