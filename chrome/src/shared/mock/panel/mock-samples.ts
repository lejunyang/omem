/** 与宿主录制的接口归并一致；扩展构建不依赖宿主的录制处理模块。 */
function isPathId(segment: string) {
  return /^\d+$/.test(segment) || /^[0-9a-f]{8,}(-[0-9a-f]{4,})*$/i.test(segment) ||
    (segment.length >= 20 && /^[A-Za-z0-9_-]+$/.test(segment) && /\d/.test(segment));
}

import type { HookBodyPayload } from "../../network/page-hook-protocol.ts";
import { clipBody, OPAQUE, redactUrl } from "../../recording/recording.ts";

const SAMPLE_LIMIT = 60;
const ADDRESS_LIMIT = 2048;

type MockSampleEvent = HookBodyPayload & { requestBody?: string; requestBodyTruncated?: boolean };

export interface MockSample {
  pageUrl: string;
  host: string;
  path: string;
  at: number;
  method: string;
  url: string;
  status: number;
  contentType: string;
  requestBody?: string;
  responseBody?: string;
  requestBodyTruncated?: boolean;
  responseBodyTruncated?: boolean;
}

function httpUrl(raw: string, base?: string): URL | null {
  try {
    const url = new URL(raw, base);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/** 进标签页样本缓存前遮盖；页面事件上的其他字段（如原始请求头）不随样本传递。 */
export function sampleFromEvent(event: MockSampleEvent, pageUrl: string): MockSample | null {
  if (event.mocked) return null;
  const page = httpUrl(pageUrl);
  const url = page && httpUrl(event.url, page.href);
  if (!page || !url) return null;
  const safePage = redactUrl(page.href);
  const safeUrl = redactUrl(url.href);
  const method = event.method.toUpperCase();
  const path = url.pathname.split("/").map(segment => isPathId(segment) ? ":id" : segment).join("/");
  const host = url.hostname;
  // 场景入口、匹配项和 assist 各有长度限制；截短地址会让规则命中另一个接口。
  if (safePage.length > ADDRESS_LIMIT || safeUrl.length > 8192 || path.length > ADDRESS_LIMIT ||
    path.startsWith("//") || !/^[A-Z][A-Z0-9-]{0,31}$/.test(method) ||
    !(event.at >= 0 && event.at < Date.UTC(10000, 0, 1))) return null;
  if (host.length > 253 || !(host.startsWith("[") || host.split(".").every(label =>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)))) return null;

  const request = clipBody(event.requestBody);
  const response = clipBody(event.body);
  const mime = event.mimeType.split(";", 1)[0].trim();
  return {
    at: event.at, pageUrl: safePage, method, url: safeUrl, host, path, status: event.status,
    contentType: /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(mime) && mime.length <= 200 ? mime : "",
    requestBody: request.body, responseBody: event.body === "" ? "" : response.body,
    requestBodyTruncated: request.truncated || !!event.requestBodyTruncated,
    responseBodyTruncated: response.truncated || event.truncated
  };
}

/** 响应可能乱序到达，同一接口按事件时间选样本。 */
export function recentMockSamples(samples: readonly MockSample[]): MockSample[] {
  const recent = new Map<string, MockSample>();
  for (const sample of samples) {
    const key = `${sample.method} ${sample.path}`;
    const previous = recent.get(key);
    if (!previous || sample.at >= previous.at) recent.set(key, sample);
  }
  return [...recent.values()].sort((a, b) => b.at - a.at).slice(0, SAMPLE_LIMIT);
}

const sourceOf = (sample: MockSample) => ({
  kind: "sample" as const, at: new Date(sample.at).toISOString(), pageUrl: sample.pageUrl
});

// 对象和数组可在集里逐字段修改。字符串需保留引号，执行器按原文返回字符串正文。
function variantBody(body: string) {
  try {
    const value = JSON.parse(body);
    return typeof value === "string" ? body : value;
  } catch {
    return body;
  }
}

/** 每个归并后的接口只保留一个真实变体；截断和不透明正文只作线索。 */
function sampledInterface(sample: MockSample, index: number) {
  const { host, method, path, status, contentType, responseBody } = sample;
  const from = sourceOf(sample);
  const playable = !sample.responseBodyTruncated && responseBody !== undefined && responseBody !== OPAQUE && status >= 200;
  const response = playable ? {
    body: variantBody(responseBody), status, ...(contentType && { headers: { "content-type": contentType } })
  } : { passthrough: true };
  return {
    id: `api-${index + 1}`, label: `${method} ${path}`.slice(0, 200), match: { method, host, path }, from,
    variants: [{ id: "real", label: "真实", from, ...response }]
  };
}

/** 场景通过一个开关选中所有采样变体，未采到的接口仍按默认行为放行。 */
export function mockContentFromSamples(samples: readonly MockSample[]) {
  const recent = recentMockSamples(samples);
  const interfaces = recent.map(sampledInterface);
  const from = interfaces[0]?.from;
  const variants = Object.fromEntries(interfaces.map(api => [api.id, api.variants[0].id]));
  const content = {
    interfaces, dimensions: [], flows: [],
    switches: from ? [{ id: "sampled", label: "采样响应", variants }] : [],
    scenes: from ? [{ id: "sample", label: "采样场景", from, switches: ["sampled"], entryUrl: from.pageUrl }] : []
  };

  // JSON 字符串转义和出处也占整集的 2M 预算。优先留下最近接口的正文。
  let size = JSON.stringify(content).length;
  for (let i = content.interfaces.length - 1; size > 2 * 1024 * 1024 && i >= 0; i--) {
    const variant = content.interfaces[i].variants[0];
    if (!("body" in variant)) continue;
    const before = JSON.stringify(variant).length;
    const fallback = { id: variant.id, label: variant.label, from: variant.from, passthrough: true };
    content.interfaces[i].variants[0] = fallback;
    size -= before - JSON.stringify(fallback).length;
  }
  return content;
}

/** 只挑 assist 接口接受的字段；脚本地址只需主机和路径，查询及片段里的值都不外发。 */
export function mockAssistFields(samples: readonly MockSample[], scripts: readonly string[] = [], pageUrl?: string) {
  const recent = recentMockSamples(samples);
  const scriptUrls = new Set<string>();
  for (const script of scripts) {
    if (!script.trim()) continue;
    const url = httpUrl(script, pageUrl ?? recent[0]?.pageUrl);
    if (url) {
      const clue = url.origin + url.pathname;
      if (clue.length <= ADDRESS_LIMIT) scriptUrls.add(clue);
    }
    if (scriptUrls.size === SAMPLE_LIMIT) break;
  }
  return {
    samples: recent.map(({ method, url, status, contentType, requestBody, responseBody, requestBodyTruncated, responseBodyTruncated }) => ({
      method, url, status, contentType, requestBody, responseBody, truncated: requestBodyTruncated || responseBodyTruncated
    })),
    clues: { scripts: [...scriptUrls], apiPaths: [...new Set(recent.map(sample => sample.path))] }
  };
}
