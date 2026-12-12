import { Worker } from "node:worker_threads";
import type { Correlations } from "./correlate.ts";
import type { Endpoint, Req } from "./requests.ts";
import type { BrowserRecordedStep } from "../browser/browser-steps.ts";
import type { Submission } from "./recording-submissions.ts";

export type RecordingRequest = Pick<Req, "id" | "method" | "url" | "path" | "status" | "step"> & {
  sent: string;
  got: string;
};

export type RecordingEndpoint = Omit<Endpoint, "requests"> & {
  requests: RecordingRequest[];
  exampleIndex: number;
};

export type RecordingEvidence = {
  browserSteps: BrowserRecordedStep[];
  submissions: Submission[];
  endpoints: RecordingEndpoint[];
  correlations: Correlations;
  titles: [number, string][];
  filesLimited: ("steps" | "requests")[];
};

// A large recording may take hundreds of MB to parse. Reuse concurrent reads of the same one
// and run one worker at a time across recordings; only the compact display data comes back.
const active = new Map<string, Promise<RecordingEvidence>>();
let previous: Promise<unknown> = Promise.resolve();

export function readRecordingEvidence(dir: string, cacheable: boolean) {
  const key = `${dir}\0${cacheable}`;
  const running = active.get(key);
  if (running) return running;

  const job = previous.then(() => new Promise<RecordingEvidence>((resolve, reject) => {
    const ext = import.meta.url.endsWith(".ts") ? "ts" : "js";
    const worker = new Worker(new URL(`./recording-worker.${ext}`, import.meta.url), { workerData: { dir, cacheable } });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", code => reject(new Error(`录制对应关系读取中断（${code}）`)));
  })).finally(() => active.delete(key));
  active.set(key, job);
  previous = job.catch(() => {});
  return job;
}
