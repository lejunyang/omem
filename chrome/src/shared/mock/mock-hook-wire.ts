import type { CompiledInterface } from "./mock-compile.ts";
import type { MockScriptInput } from "./mock-script.ts";

export const MOCK_ENGINE_SYNC = "omem-mock:engine-sync";
export const MOCK_HIT = "omem:mock-hit";
export const MOCK_ACK = "omem:mock-ack";
export const MOCK_SAMPLING = "omem:mock-sampling";
export const MOCK_SAMPLE = "omem:mock-sample";

export interface MockEnginePayload { entries: CompiledInterface[]; enabled: boolean; sampling: boolean; cdp: boolean }
export interface HookHit {
  setId: string; interfaceId: string; variantId: string;
  method: string; url: string; body: string; patchMiss: boolean; returned: boolean;
}

function bounded(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max;
}

export function parseHit(raw: unknown): { id: string; hit: HookHit } | null {
  if (!bounded(raw, 220000)) return null;
  try {
    const { id, hit } = JSON.parse(raw);
    if (!bounded(id, 100) || !hit || Object.keys(hit).length !== 8 ||
      ![hit.setId, hit.interfaceId, hit.variantId].every(v => bounded(v, 128)) ||
      !bounded(hit.method, 32) || !bounded(hit.url, 8192) || !URL.canParse(hit.url) ||
      !bounded(hit.body, 32768) || typeof hit.patchMiss !== "boolean" || typeof hit.returned !== "boolean") return null;
    return { id, hit };
  } catch { return null; }
}

/** 沙箱只拿有界的数据副本。脚本正文始终从扩展自己的存储中取。 */
export function parseScriptRequest(raw: unknown) {
  if (!bounded(raw, 2 * 1024 * 1024)) return null;
  try {
    const { id, ruleId, input } = JSON.parse(raw);
    if (!bounded(id, 100) || !bounded(ruleId, 512) || !input?.request || !input?.response) return null;
    const { request, response } = input;
    if (!bounded(request.url, 8192) || !bounded(request.method, 32) || !bounded(request.body, 262144) ||
        !bounded(response.body, 262144) || !Number.isInteger(response.status)) return null;
    for (const headers of [request.headers, response.headers]) {
      if (!headers || Array.isArray(headers) || typeof headers !== "object" ||
          !Object.entries(headers).every(([k, v]) => k.length <= 256 && bounded(v, 8192))) return null;
    }
    return { id, ruleId, input: { request: { method: request.method, url: request.url, headers: request.headers, body: request.body },
      response: { status: response.status, headers: response.headers, body: response.body } } as MockScriptInput };
  } catch { return null; }
}

export const scriptKey = (e: CompiledInterface) => JSON.stringify([e.setId, e.interfaceId, e.variant.id]);
