import type { InitiatorStackFrame, RequestInitiator } from "../../shared/network/network";

export interface FetchPausedEvent {
  frameId?: string;
  resourceType?: string;
  requestId: string;
  request: {
    method: string;
    url: string;
    headers?: Record<string, string>;
    postData?: string;
  };
  responseStatusCode?: number;
  responseHeaders?: Array<{ name: string; value: string }>;
}

export interface FetchBodyResult {
  body?: string;
  base64Encoded?: boolean;
}

export interface NetworkRequestWillBeSentEvent {
  request: {
    method: string;
    url: string;
  };
  type?: string;
  documentURL?: string;
  initiator?: RawCdpInitiator;
}

interface RawCdpInitiator {
  type?: string;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
  stack?: {
    callFrames?: Array<{
      functionName?: string;
      url?: string;
      lineNumber?: number;
      columnNumber?: number;
    }>;
    parent?: RawCdpInitiator["stack"];
  };
}
export const tabInitiators = new Map<number, Map<string, RequestInitiator>>();
export const tabMockedRequests = new Map<number, Set<string>>();

export function decodeBody(result: FetchBodyResult): string {
  if (!result.body) {
    return "";
  }
  if (!result.base64Encoded) {
    return result.body;
  }
  const binary = atob(result.body);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export function encodeBase64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

export function rememberInitiator(tabId: number, event: NetworkRequestWillBeSentEvent): void {
  const initiator = normalizeCdpInitiator(event.initiator);
  if (!initiator) {
    return;
  }
  const initiators = tabInitiators.get(tabId) ?? new Map<string, RequestInitiator>();
  initiators.set(requestKey(event.request.method, event.request.url), initiator);
  tabInitiators.set(tabId, initiators);
}

export function rememberMockedRequest(tabId: number, method: string, url: string): void {
  const mockedRequests = tabMockedRequests.get(tabId) ?? new Set<string>();
  const key = requestKey(method, url);
  mockedRequests.delete(key);
  mockedRequests.add(key);
  if (mockedRequests.size > 400) mockedRequests.delete(mockedRequests.values().next().value!);
  tabMockedRequests.set(tabId, mockedRequests);
}

function normalizeCdpInitiator(initiator: RawCdpInitiator | undefined): RequestInitiator | null {
  if (!initiator) {
    return null;
  }
  return {
    type: initiator.type ?? "unknown",
    url: initiator.url ?? "",
    lineNumber: toNullableNumber(initiator.lineNumber),
    columnNumber: toNullableNumber(initiator.columnNumber),
    stack: flattenStackFrames(initiator.stack)
  };
}

function flattenStackFrames(stack: RawCdpInitiator["stack"] | undefined): InitiatorStackFrame[] {
  if (!stack) {
    return [];
  }
  return [
    ...(stack.callFrames ?? []).map((frame) => ({
      functionName: frame.functionName || "(anonymous)",
      url: frame.url ?? "",
      lineNumber: toNullableNumber(frame.lineNumber),
      columnNumber: toNullableNumber(frame.columnNumber)
    })),
    ...flattenStackFrames(stack.parent)
  ];
}

export function requestKey(method: string, url: string): string {
  return `${method.toUpperCase()} ${url}`;
}

function toNullableNumber(value: number | undefined): number | null {
  return typeof value === "number" ? value : null;
}
