import type { MockContent } from "./schema.ts";

type Match = MockContent["interfaces"][number]["match"];
type MockJson = NonNullable<Match["body"]>[number]["equals"];
type MockRequest = { url: string; method: string; body?: string };

export function isObject(value: MockJson | undefined): value is { [key: string]: MockJson } {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Missing fields and explicit null must stay distinct.
export function atPath(value: MockJson | undefined, path: string): MockJson | undefined {
  for (const [, field, index] of path.matchAll(/\.([\w-]+)|\[(\d+)\]/g)) {
    if (index !== undefined) {
      if (!Array.isArray(value)) return undefined;
      value = value[Number(index)];
    } else {
      if (!isObject(value) || !Object.hasOwn(value, field)) return undefined;
      value = value[field];
    }
  }
  return value;
}

export function readBody(body?: string): MockJson | undefined {
  if (!body) return undefined;
  try { return JSON.parse(body); } catch { return undefined; }
}

// Key order and whitespace in the wire representation are not part of JSON equality.
function jsonEquals(value: MockJson | undefined, expected: MockJson): boolean {
  if (value === expected) return true;
  if (Array.isArray(expected)) return Array.isArray(value) && value.length === expected.length &&
    expected.every((item, index) => jsonEquals(value[index], item));
  if (!isObject(value) || !isObject(expected)) return false;
  return Object.keys(expected).length === Object.keys(value).length &&
    Object.entries(expected).every(([key, item]) => Object.hasOwn(value, key) && jsonEquals(value[key], item));
}

// Only :id is special, and it takes exactly one nonempty segment. Everything else is literal.
function matchesPath(pattern: string, path: string[]) {
  const parts = pattern.split("/");
  return parts.length === path.length && parts.every((part, i) =>
    /^:[\w-]+$/.test(part) ? path[i].length > 0 : part === path[i]);
}

/** Let the proxy narrow candidates before consuming a request body. */
export function mockAddressMatcher(url: URL, method: string): (match: Match) => boolean {
  const path = url.pathname.split("/");
  return match => match.method === method && (!match.host || match.host.toLowerCase() === url.hostname) &&
    matchesPath(match.path, path) && Object.entries(match.query ?? {}).every(([key, value]) => url.searchParams.getAll(key).includes(value)) &&
    (!match.operationName || method !== "GET" || url.searchParams.get("operationName") === match.operationName);
}

export function mockNeedsBody(match: Match, method: string): boolean {
  return !!match.body?.length || (!!match.operationName && method !== "GET");
}

export function matchMockInterface<T extends { match: Match }>(entries: readonly T[], request: MockRequest): T | undefined {
  const url = URL.parse(request.url);
  if (!url) return undefined;
  const method = request.method.toUpperCase();
  const matchesAddress = mockAddressMatcher(url, method);
  let body: MockJson | undefined;
  let read = false;
  return entries.find(({ match }) => {
    if (!matchesAddress(match)) return false;
    if (!mockNeedsBody(match, method)) return true;
    if (!read) {
      body = readBody(request.body);
      read = true;
    }
    if (match.operationName && method !== "GET" && (!isObject(body) || body.operationName !== match.operationName)) return false;
    return !match.body || match.body.every(rule => jsonEquals(atPath(body, rule.jsonPath), rule.equals));
  });
}
