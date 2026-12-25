import { Session } from "node:inspector/promises";
import { parentPort, workerData } from "node:worker_threads";
import { summarize } from "./cpu-samples.ts";

/** The other half of cpu-sampling.ts: in a thread of its own, so reading the samples does not hold the thread they are of. */
const { seconds, root } = workerData as { seconds: number; root: string };
// The inspector's answers do not keep a thread alive.
const alive = setInterval(() => {}, 1000);
const session = new Session();
try {
  session.connectToMainThread();
  await session.post("Profiler.enable");
  await session.post("Profiler.setSamplingInterval", { interval: 10_000 });
  await session.post("Profiler.start");
  await new Promise((done) => setTimeout(done, seconds * 1000));
  const { profile } = await session.post("Profiler.stop");
  parentPort!.postMessage({ result: summarize(profile, root) });
} catch (e) {
  parentPort!.postMessage({ error: (e as Error).message });
} finally {
  session.disconnect();
  clearInterval(alive);
}
