import { sha256Prefix } from "./watch-sha256.ts";

/** omem 收到的每份文本上限，与哈希的输入长度无关。 */
export const WATCH_TEXT_MAX = 8000;

export interface WatchText {
  text: string;
  hash: string;
  truncated: boolean;
}

/** 先去掉完整的日期时间，再处理独立时间和相对时间，避免留下时区或日期的尾巴。 */
export const WATCH_TIME_RULES = [
  { label: "日期、日期时间和时区", pattern: /(?<![\d])\d{4}[-/.](?:0?[1-9]|1[0-2])[-/.](?:0?[1-9]|[12]\d|3[01])(?:(?:T|\s+)(?:[01]?\d|2[0-3])[:：][0-5]\d(?:[:：][0-5]\d(?:[.,]\d{1,9})?)?(?:\s?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d))?)?(?![\d])/gi },
  { label: "中文年月日", pattern: /(?<!\d)\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*[日号]/g },
  { label: "时分或时分秒", pattern: /(?<![\d:：])(?:[01]?\d|2[0-3])[:：][0-5]\d(?:[:：][0-5]\d)?(?![\d:：])(?:\s?[ap]m\b)?/gi },
  { label: "中文相对时间", pattern: /(?<![\d.])\d+(?:\.\d+)?\s*(?:秒钟?|分钟|小时|天|周|个?月|年)\s*前|刚刚/g },
  { label: "英文相对时间", pattern: /\b\d+(?:\.\d+)?\s*(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?)\s+ago\b|\bjust now\b/gi }
] as const;

export function normalizeWatchText(text: string): string {
  for (const { pattern } of WATCH_TIME_RULES) text = text.replace(pattern, " ");
  return text.replace(/\s+/g, " ").trim();
}

/** 截断点不拆开 UTF-16 的代理对。发送和存储的长度仍以字符串 .length 为准。 */
export function clipWatchText(text: string): string {
  if (text.length <= WATCH_TEXT_MAX) return text;
  const last = text.charCodeAt(WATCH_TEXT_MAX - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? WATCH_TEXT_MAX - 1 : WATCH_TEXT_MAX);
}

export async function fingerprintWatchText(raw: string): Promise<WatchText> {
  const text = normalizeWatchText(raw);
  const bytes = new TextEncoder().encode(text);
  const digest = crypto.subtle && await crypto.subtle.digest("SHA-256", bytes);
  return {
    text: clipWatchText(text),
    hash: digest ? Array.from(new Uint8Array(digest, 0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("") : sha256Prefix(bytes),
    truncated: text.length > WATCH_TEXT_MAX
  };
}
