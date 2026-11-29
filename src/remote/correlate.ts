import { endpoints, isPathId, type Endpoint, type Req } from "./requests.ts";
import { OPAQUE, REDACTED, sensitiveKey } from "./redact.ts";

export const RECORDING_LIMITS = { steps: 2000, requests: 5000 } as const;
const CAUSE_MS = 2500;
const BODY_SIZE = 64 * 1024;
const BODY_NODES = 512;
const BODY_DEPTH = 16;
const MAX_PATH_LENGTH = 512;
const RESPONSE_NODES = 500_000;
const RESPONSE_CHARS = 128 * 1024 * 1024;
const PARAMETERS = 50_000;
const PARAMETERS_PER_REQUEST = 128;
const SOURCES = 3;

export type RecordedStep = {
  id: number;
  at_ms?: number;
  page_id?: string;
  frame_id?: string;
  kind: string;
  action?: {
    kind?: string;
    at_ms?: number;
    label?: string;
    name?: string;
    text?: string;
    title?: string;
    note?: string;
    control?: { name?: string };
    url?: string;
    value?: string | number | null;
    protected?: boolean;
    truncated?: boolean;
    value_truncated?: boolean;
  };
};

export type RecordedRequest = {
  id?: string;
  page_id?: string;
  frame_id?: string;
  started_ms?: number;
  finished_ms?: number;
  duration_ms?: number;
  body_truncated?: boolean;
  responseBodyTruncated?: boolean;
  body_base64?: boolean;
  requestBodyTruncated?: boolean;
  request?: { method?: string; url?: string; postData?: unknown; postDataTruncated?: boolean; hasPostData?: boolean };
  response?: { status?: number; body?: unknown; body_truncated?: boolean };
};

type ResponseSource = { kind: "response"; requestId: string; path: string };
type InputSource = { kind: "input"; stepId: number };
type AddressSource = { kind: "address"; stepId: number; parameter: string };
export type ParameterSource = ResponseSource | InputSource | AddressSource;
type Match<T> = { sources: T[]; ambiguous: boolean };
type Parameter = { part: "query" | "body" | "path"; path: string };
export type RequestCorrelation = {
  requestId: string;
  causedBy?: number;
  parameters: (Parameter & Match<ParameterSource>)[];
  allParametersMatched: boolean;
};
export type PageCorrelation = Match<ResponseSource> & { stepId: number; element: "text" | "label" | "name" | "note" };
export type Correlations = {
  requests: RequestCorrelation[];
  pageContent: PageCorrelation[];
  coverage: {
    responsesScanned: number;
    responseFields: number;
    limitedResponses: { requestId: string; fields: number }[];
    responsesSkipped: number;
    parametersScanned: number;
    limitedRequests: number;
    requestsSkipped: number;
    stepsSkipped: number;
  };
};

type ValueIndex<T> = Map<string, T[]>;

function matchable(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return;
  const key = String(value).trim();
  if (/^.{0,2}$/su.test(key) || key === "true" || key === "false" || key.includes(REDACTED) || key.includes(OPAQUE) || key === "[REDACTED URL]") return;
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(key) && (Number(key) === 0 || Number(key) === 1)) return;
  return key;
}

function indexValue<T>(index: ValueIndex<T>, key: string, source: T) {
  const sources = index.get(key);
  if (!sources) {
    index.set(key, [source]);
  } else {
    if (sources.length === SOURCES) sources.shift();
    sources.push(source);
  }
}

/** Keep the three candidates diverse when a value occurs in more than one kind of source. */
function matches<T>(...candidates: (T[] | undefined)[]): Match<T> {
  const count = candidates.reduce((sum, candidate) => sum + (candidate?.length ?? 0), 0);
  const sources: T[] = [];
  for (let i = 0; i < SOURCES && sources.length < Math.min(SOURCES, count); i++) {
    for (const candidate of candidates) {
      if (candidate?.[i] !== undefined) sources.push(candidate[i]);
      if (sources.length === SOURCES) break;
    }
  }
  return { sources, ambiguous: count > 1 };
}

const fieldPath = (parent: string, key: string, array: boolean) =>
  array ? `${parent}[${key}]` : /^[A-Za-z_$][\w$]*$/.test(key) ? `${parent ? parent + "." : ""}${key}` : `${parent}[${JSON.stringify(key)}]`;

function jsonBody(body: unknown): unknown {
  if (typeof body !== "string") return body ?? undefined;
  if (body === OPAQUE || body.length > BODY_SIZE) return;
  try { return JSON.parse(body); } catch { return; }
}

/** Count containers as nodes too, so very wide and very deep JSON both have bounded traversal. */
function visitFields(body: unknown, budget: number, visit: (path: string, value: unknown) => boolean) {
  let nodes = 0;
  let fields = 0;
  function walk(value: unknown, path: string, depth: number): boolean {
    if (nodes >= budget || depth > BODY_DEPTH || path.length > MAX_PATH_LENGTH) return false;
    nodes++;
    if (value === null || typeof value !== "object") {
      if (!visit(path || "$", value)) return false;
      fields++;
      return true;
    }
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      if (!walk((value as Record<string, unknown>)[key], fieldPath(path, key, Array.isArray(value)), depth + 1)) return false;
    }
    return true;
  }
  const complete = walk(body, "", 0);
  return { nodes, fields, complete };
}

type Page = {
  responses: ValueIndex<ResponseSource>;
  addresses: Map<string, { url: string; values: ValueIndex<AddressSource> }>;
};

function* queryFields(params: URLSearchParams) {
  const occurrences = new Map<string, number>();
  for (const [name, value] of params) {
    const occurrence = (occurrences.get(name) ?? 0) + 1;
    occurrences.set(name, occurrence);
    yield { name, value, path: occurrence === 1 ? name : `${name}（第 ${occurrence} 个）` };
  }
}

function setAddress(page: Page, step: RecordedStep) {
  const url = step.action?.url;
  const frame = step.frame_id ?? "";
  if (!url || url === page.addresses.get(frame)?.url) return;
  const values: ValueIndex<AddressSource> = new Map();
  if (URL.canParse(url)) {
    for (const { name, value, path } of queryFields(new URL(url).searchParams)) {
      const key = matchable(value);
      if (key && !sensitiveKey(name)) indexValue(values, key, { kind: "address", stepId: step.id, parameter: path });
    }
  }
  page.addresses.set(frame, { url, values });
}

function addressAt(page: Page, frame = "") {
  return (page.addresses.get(frame) ?? page.addresses.get(""))?.values;
}

function pageText(step: RecordedStep, responses: Page["responses"]): PageCorrelation[] {
  const a = step.action;
  if (!a || (step.kind !== "mark" && a.kind !== "click")) return [];
  // aad marks only have a note. Use it only when it records the exact visible text.
  const values = { text: a.text, label: a.label, name: a.name ?? a.control?.name, note: step.kind === "mark" && !(a.text || a.label || a.name || a.control?.name) ? a.note : undefined };
  const seen = new Set<string>();
  const result: PageCorrelation[] = [];
  for (const element of ["text", "label", "name", "note"] as const) {
    const key = matchable(values[element]);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const found = matches(responses.get(key));
    if (found.sources.length) result.push({ stepId: step.id, element, ...found });
  }
  return result;
}

const decodeSegment = (segment: string) => {
  try { return decodeURIComponent(segment); } catch { return segment; }
};

type EarlierValues = { inputs: ValueIndex<InputSource>; responses: ValueIndex<ResponseSource> };

function requestParameters(q: RecordedRequest, req: Req, earlier: EarlierValues, address: ValueIndex<AddressSource> | undefined, budget: number) {
  const parameters: RequestCorrelation["parameters"] = [];
  let scanned = 0;
  let complete = true;
  let limited = false;
  const inspect = (part: Parameter["part"], path: string, value: unknown, required = true) => {
    if (scanned >= budget || path.length > MAX_PATH_LENGTH) {
      limited = true;
      return false;
    }
    scanned++;
    const key = matchable(value);
    const found = key ? matches<ParameterSource>(earlier.inputs.get(key), earlier.responses.get(key), address?.get(key)) : undefined;
    if (found?.sources.length) parameters.push({ part, path, ...found });
    if (required || found?.sources.length) complete &&= !!found?.sources.length && !found.ambiguous;
    return true;
  };
  if (URL.canParse(req.url)) {
    const url = new URL(req.url);
    for (const { path, value } of queryFields(url.searchParams)) {
      if (!inspect("query", path, value)) break;
    }
    let index = 0;
    for (const segment of url.pathname.split("/")) {
      if (!segment) continue;
      const value = decodeSegment(segment);
      if (!inspect("path", String(++index), value, isPathId(value) || value.startsWith("[REDACTED"))) break;
    }
  } else {
    complete = false;
  }
  const hasBody = req.sent != null && req.sent !== "";
  if (q.requestBodyTruncated || q.request?.postDataTruncated || (!hasBody && q.request?.hasPostData)) {
    complete = false;
  } else if (hasBody && !limited) {
    const body = jsonBody(req.sent);
    if (body === undefined) {
      complete = false;
    } else {
      const scan = visitFields(body, BODY_NODES, (path, value) => inspect("body", path, value));
      limited ||= !scan.complete;
    }
  }
  return { parameters, scanned, limited, complete: complete && !limited };
}

type Event =
  | { at: number; kind: "page" | "input"; pageId: string; step: RecordedStep }
  | { at: number; kind: "request" | "response"; pageId: string; req: Req; record: RecordedRequest };
const eventOrder = { page: 0, request: 1, input: 2, response: 3 } as const;

/** Index evidence as it became available. Page text uses its own tab's index, while a request can
 * carry a value copied from another tab. Only evidence pointers leave this function. */
export function correlate(steps: RecordedStep[], records: RecordedRequest[], grouped: Endpoint[] = endpoints(records.slice(0, RECORDING_LIMITS.requests))): Correlations {
  const result: Correlations = {
    requests: [], pageContent: [],
    coverage: {
      responsesScanned: 0, responseFields: 0, limitedResponses: [], responsesSkipped: 0,
      parametersScanned: 0, limitedRequests: 0,
      requestsSkipped: Math.max(0, records.length - RECORDING_LIMITS.requests),
      stepsSkipped: Math.max(0, steps.length - RECORDING_LIMITS.steps),
    },
  };
  const keptSteps = steps.slice(0, RECORDING_LIMITS.steps);
  const keptRecords = records.slice(0, RECORDING_LIMITS.requests);
  const pageIds = new Set([...keptSteps, ...keptRecords].map(row => row.page_id).filter(id => id && id !== "tab"));
  const onlyPage = pageIds.size === 1 ? [...pageIds][0] : undefined;
  const pageIdOf = (row: { page_id?: string }) => row.page_id === "tab" ? onlyPage ?? "tab" : row.page_id ?? "";
  const keptRequests = new Map(grouped.filter(e => !e.noise).flatMap(e => e.requests.filter(req => req.id).map(req => [req.id, req] as const)));
  const byStep = new Map(keptSteps.map(step => [step.id, step]));
  const events: Event[] = [];
  for (const step of keptSteps) {
    const at = step.at_ms;
    const pageId = pageIdOf(step);
    if (at == null) continue;
    if (pageId) events.push({ at, kind: "page", pageId, step });
    const a = step.action;
    if (a?.kind === "input" && !a.protected && !a.truncated && !a.value_truncated) {
      events.push({ at: Math.max(at, a.at_ms ?? at), kind: "input", pageId, step });
    }
  }
  for (const record of keptRecords) {
    const req = keptRequests.get(String(record.id ?? ""));
    const at = record.started_ms;
    if (!req || at == null) continue;
    const pageId = pageIdOf(record);
    events.push({ at, kind: "request", pageId, req, record });
    const finished = record.finished_ms ?? (record.duration_ms != null ? at + record.duration_ms : undefined);
    if (finished != null && finished >= at && req.got != null && !record.body_truncated && !record.responseBodyTruncated && !record.response?.body_truncated && !record.body_base64) {
      events.push({ at: finished, kind: "response", pageId, req, record });
    }
  }
  events.sort((a, b) => a.at - b.at || eventOrder[a.kind] - eventOrder[b.kind]);
  const pages = new Map<string, Page>();
  const earlier: EarlierValues = { inputs: new Map(), responses: new Map() };
  const c = result.coverage;
  let responseNodes = 0;
  let responseChars = 0;
  for (const event of events) {
    let page = pages.get(event.pageId);
    if (!page) pages.set(event.pageId, page = { responses: new Map(), addresses: new Map() });
    if (event.kind === "page") {
      setAddress(page, event.step);
      result.pageContent.push(...pageText(event.step, page.responses));
    } else if (event.kind === "input") {
      const key = matchable(event.step.action?.value);
      if (key) indexValue(earlier.inputs, key, { kind: "input", stepId: event.step.id });
    } else if (event.kind === "response") {
      const length = typeof event.req.got === "string" ? event.req.got.length : 0;
      if (responseNodes >= RESPONSE_NODES || length > BODY_SIZE || responseChars + length > RESPONSE_CHARS) {
        c.responsesSkipped++;
        continue;
      }
      responseChars += length;
      const body = jsonBody(event.req.got);
      if (body === undefined) continue;
      const scan = visitFields(body, Math.min(BODY_NODES, RESPONSE_NODES - responseNodes), (path, value) => {
        const key = matchable(value);
        if (key) {
          const source = { kind: "response" as const, requestId: event.req.id, path };
          indexValue(earlier.responses, key, source);
          if (event.pageId) indexValue(page.responses, key, source);
        }
        return true;
      });
      responseNodes += scan.nodes;
      c.responsesScanned++;
      c.responseFields += scan.fields;
      if (!scan.complete) c.limitedResponses.push({ requestId: event.req.id, fields: scan.fields });
    } else if (event.kind === "request") {
      const { req, record, at } = event;
      const step = req.step == null ? undefined : byStep.get(req.step);
      const causedBy = step?.kind === "action" && step.at_ms != null && at >= step.at_ms && at - step.at_ms <= CAUSE_MS
        && (!event.pageId || !step.page_id || event.pageId === pageIdOf(step)) ? step.id : undefined;
      const scan = requestParameters(record, req, earlier, addressAt(page, record.frame_id), Math.min(PARAMETERS_PER_REQUEST, PARAMETERS - c.parametersScanned));
      c.parametersScanned += scan.scanned;
      if (scan.limited) c.limitedRequests++;
      result.requests.push({
        requestId: req.id,
        ...(causedBy == null ? {} : { causedBy }),
        parameters: scan.parameters,
        allParametersMatched: scan.complete,
      });
    }
  }
  return result;
}
