import { Session } from "node:inspector/promises";
import { HttpError } from "../../../core/util.ts";
import { summarize, type Sampled } from "./cpu-samples.ts";

/**
 * What the main thread does, function by function, for a stretch of time (docs/v2/kernel/db/async-db.md stage 0): the loop
 * monitor tells how long it was held and by what kind of step, this tells whose. V8's own sampler, a hundred times a
 * second; no port is opened. It costs next to nothing while it runs, but starting it holds the thread for up to a second
 * (every function compiled so far is listed), so it is run when asked for, never by itself.
 *
 * Asked for on this thread, not from a worker (`connectToMainThread`): when the worker lets go of the session, Node has the
 * main thread answer it, and aborts the whole process if the worker is gone by then. One time in three on a busy machine.
 */
let running: Promise<Sampled> | null = null;

export function sampleMainThread(seconds: number, root: string): Promise<Sampled> {
  if (running) throw new HttpError(409, "已经在采样，等它结束再来");
  running = sample(seconds, root)
    .catch((e: unknown) => { throw new HttpError(500, `没采到样：${(e as Error).message}`); })
    .finally(() => { running = null; });
  return running;
}

async function sample(seconds: number, root: string): Promise<Sampled> {
  const session = new Session();
  session.connect();
  try {
    await session.post("Profiler.enable");
    await session.post("Profiler.setSamplingInterval", { interval: 10_000 });
    await session.post("Profiler.start");
    await new Promise((done) => setTimeout(done, seconds * 1000).unref());
    const { profile } = await session.post("Profiler.stop");
    return summarize(profile, root);
  } finally {
    session.disconnect();
  }
}
