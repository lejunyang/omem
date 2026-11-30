import { redactUrl, sensitiveKey, REDACTED } from "./recording.ts";

export interface TextRedaction { start: number; end: number; text: string }

/** 规范化地址本身不算遮盖；只有凭据、敏感查询或片段被移除时才替换页面文字。 */
function pageUrl(text: string): string {
  const safe = redactUrl(text);
  try { return new URL(text).toString() === safe ? text : safe; }
  catch { return safe; }
}

/** 替换范围来自原文字；按范围拼接，保留缩进和未遮盖字段的字面写法。 */
export function applyTextRedactions(text: string, edits: TextRedaction[]): string {
  const parts: string[] = []; let offset = 0;
  for (const edit of edits) { parts.push(text.slice(offset, edit.start), edit.text); offset = edit.end; }
  parts.push(text.slice(offset)); return parts.join("");
}

/** 先由 JSON.parse 校验，再只定位值的范围；不重排 JSON，也不把字符串里的括号当结构。 */
export function jsonTextRedactions(text: string): TextRedaction[] | undefined {
  if (!/^\s*[[{]/.test(text)) return undefined;
  try { JSON.parse(text); } catch { return undefined; }
  const tokens = [...text.matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}\[\]:,]|[^\s{}\[\]:,]+/g)];
  const ends = new Map<number, number>(); const stack: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (/^[{[]$/.test(tokens[i]![0])) stack.push(i);
    else if (/^[}\]]$/.test(tokens[i]![0])) ends.set(stack.pop()!, i);
  }
  const edits: TextRedaction[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (!token[0].startsWith('"')) continue;
    const value = JSON.parse(token[0]) as string;
    if (tokens[i + 1]?.[0] === ":") {
      if (!sensitiveKey(value) && !/^(location|referer)$/i.test(value)) continue;
      const first = i + 2; const last = ends.get(first) ?? first;
      const start = tokens[first]!.index; const end = tokens[last]!.index + tokens[last]![0].length;
      const replacement = JSON.stringify(REDACTED);
      if (text.slice(start, end) !== replacement) edits.push({ start, end, text: replacement });
      i = last;
    } else {
      const key = tokens[i - 1]?.[0] === ":" ? JSON.parse(tokens[i - 2]![0]) as string : "";
      const safe = /^(url|href|documentURL)$/.test(key) ? pageUrl(value) : redactPageText(value);
      if (safe !== value) edits.push({ start: token.index, end: token.index + token[0].length, text: JSON.stringify(safe) });
    }
  }
  return edits;
}

/** 普通文本也给出原文范围，跨高亮节点的键和值仍能一起遮盖。 */
export function plainTextRedactions(text: string): TextRedaction[] {
  const edits: TextRedaction[] = [];
  for (const match of text.matchAll(/((["']?)(\b[a-z][\w-]*)\2\s*[:=：]\s*)("[^"\n]*"|'[^'\n]*'|[^\s,;&}\n]+)/gi)) {
    if ((sensitiveKey(match[3]!) || /^(location|referer)$/i.test(match[3]!)) && ![REDACTED, JSON.stringify(REDACTED), `'${REDACTED}'`].includes(match[4]!))
      edits.push({ start: match.index + match[1]!.length, end: match.index + match[0].length, text: REDACTED });
  }
  for (const match of text.matchAll(/\b(Bearer\s+)[\w.+/=-]+/gi))
    edits.push({ start: match.index + match[1]!.length, end: match.index + match[0].length, text: REDACTED });
  for (const match of text.matchAll(/https?:\/\/[^\s<>"']+/g)) {
    const safe = pageUrl(match[0]);
    if (safe !== match[0]) edits.push({ start: match.index, end: match.index + match[0].length, text: safe });
  }
  const ordered = edits.sort((a, b) => a.start - b.start || b.end - a.end);
  const result: TextRedaction[] = [];
  for (const edit of ordered) if (!result.length || edit.start >= result[result.length - 1]!.end) result.push(edit);
  return result;
}

/** 完整 JSON 先遮盖整个敏感值；普通文本沿用录制的键、Bearer 与地址规则。 */
export function redactPageText(text: string): string {
  return applyTextRedactions(text, jsonTextRedactions(text) ?? plainTextRedactions(text));
}
