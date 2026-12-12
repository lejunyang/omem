import { randomUUID } from "node:crypto";
import { createReadStream, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parentPort, workerData } from "node:worker_threads";
import { truncate } from "../../../core/util.ts";
import { correlate, RECORDING_LIMITS, type RecordedRequest, type RecordedStep } from "./correlate.ts";
import type { RecordingEndpoint, RecordingEvidence } from "./recording-evidence.ts";
import { endpoints, example, type Endpoint } from "./requests.ts";
import { recordedLocator, type BrowserRecordedStep } from "../browser/browser-steps.ts";
import { recordingSubmissions } from "./recording-submissions.ts";

const CACHE_VERSION = 5;
const MAX_FILE_BYTES = 384 * 1024 * 1024;
const { dir, cacheable }: { dir: string; cacheable: boolean } = workerData;
const stepsFile = join(dir, "steps.jsonl");
const requestsFile = join(dir, "evidence", "network.jsonl");
const cacheFile = join(dir, "correlations.json");

const fileStat = (file: string) => statSync(file, { bigint: true, throwIfNoEntry: false });
function stamp() {
  return JSON.stringify([CACHE_VERSION, ...[stepsFile, requestsFile].map(file => {
    const stat = fileStat(file);
    return stat ? [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String) : null;
  })]);
}

async function readRows<T>(file: string, limit: number) {
  const stat = fileStat(file);
  const rows: T[] = [];
  if (!stat?.size) return { rows, bytesLimited: false };
  const bytesLimited = stat.size > MAX_FILE_BYTES;
  const stream = createReadStream(file, { encoding: "utf8", end: MAX_FILE_BYTES - 1 });
  const reader = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of reader) {
      try {
        const row = JSON.parse(line);
        if (row && typeof row === "object" && !Array.isArray(row)) rows.push(row);
      } catch { /* a partially written line */ }
      // Keep one extra row so correlate can report that it did not read the whole recording.
      if (rows.length > limit) break;
    }
  } finally {
    reader.close();
    stream.destroy();
  }
  return { rows, bytesLimited };
}

const bodyExcerpt = (value: unknown) => value == null || value === "" ? "" : truncate(typeof value === "string" ? value : JSON.stringify(value), 1500);

function displayEndpoint(endpoint: Endpoint): RecordingEndpoint {
  return {
    ...endpoint,
    requests: endpoint.requests.map(({ id, method, path, url, status, step, sent, got }) => ({
      id, method, path, url, status, step, sent: bodyExcerpt(sent), got: bodyExcerpt(got),
    })),
    exampleIndex: endpoint.requests.indexOf(example(endpoint)),
  };
}

function stepTitle(step: RecordedStep) {
  const action = step.action;
  return truncate(String(action?.label || action?.name || action?.control?.name || action?.title || (step.kind === "mark" ? action?.note : "") || action?.kind || step.kind).replace(/\s+/g, " "), 80);
}

async function readEvidence(): Promise<RecordingEvidence> {
  const signature = stamp();
  if (cacheable) {
    try {
      const cached: { stamp: string; evidence: RecordingEvidence } = JSON.parse(readFileSync(cacheFile, "utf8"));
      if (cached.stamp === signature) return cached.evidence;
    } catch { /* no usable cache */ }
  }
  const steps = await readRows<RecordedStep>(stepsFile, RECORDING_LIMITS.steps);
  const requests = await readRows<RecordedRequest>(requestsFile, RECORDING_LIMITS.requests);
  const grouped = endpoints(requests.rows.slice(0, RECORDING_LIMITS.requests));
  const evidence: RecordingEvidence = {
    browserSteps: steps.rows.slice(0, RECORDING_LIMITS.steps).map(step => {
      const a = step.action as BrowserRecordedStep["action"];
      return { id: step.id, kind: step.kind, at_ms: step.at_ms, page_id: step.page_id, frame_id: step.frame_id, action: {
        kind: a?.kind, role: a?.role, tag: a?.tag, type: a?.type, url: a?.url?.slice(0, 8192),
        label: a?.label?.slice(0, 500), name: a?.name?.slice(0, 500), title: a?.title?.slice(0, 500),
        value: a?.protected ? null : typeof a?.value === "string" ? a.value.slice(0, 60_000) : a?.value,
        protected: a?.protected, locator: recordedLocator(step as BrowserRecordedStep),
      } };
    }),
    submissions: recordingSubmissions(steps.rows.slice(0, RECORDING_LIMITS.steps) as BrowserRecordedStep[]),
    endpoints: grouped.map(displayEndpoint),
    correlations: correlate(steps.rows, requests.rows, grouped),
    titles: steps.rows.slice(0, RECORDING_LIMITS.steps).map(step => [step.id, stepTitle(step)]),
    filesLimited: [
      ...(steps.bytesLimited ? ["steps" as const] : []),
      ...(requests.bytesLimited ? ["requests" as const] : []),
    ],
  };
  if (cacheable && signature === stamp()) {
    const temp = `${cacheFile}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify({ stamp: signature, evidence }), { mode: 0o600 });
      renameSync(temp, cacheFile);
    } catch {
      // A read-only or concurrently removed recording can still be read without the cache.
      rmSync(temp, { force: true });
    }
  }
  return evidence;
}

parentPort!.postMessage(await readEvidence());
