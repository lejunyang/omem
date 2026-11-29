// UiCode 和 UiDiff 里有逻辑的部分：JSON 着色的切分、差异里没变的行折叠。纯函数，测试在 code.test.ts。
// 着色只切成带种类的小段，由组件用文本节点画出来，不拼 HTML（内容来自网页和接口，不能当 HTML 用）。

export type CodeTokenKind = "key" | "str" | "num" | "lit" | "punct" | "text";
export interface CodeToken {
  kind: CodeTokenKind;
  text: string;
}

const JSON_TOKEN = /("(?:[^"\\]|\\.)*")(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b|([{}[\],:])/g;

/**
 * 把一行 JSON（或像 JSON 的文本）切成着色的小段：键、字符串、数字、true/false/null、标点，其余原样。
 * 不要求是合法 JSON：截断的响应体、带注释的片段也能画，认不出的部分当普通文字。
 */
export function jsonLineTokens(line: string): CodeToken[] {
  const out: CodeToken[] = [];
  let last = 0;
  const push = (kind: CodeTokenKind, text: string) => {
    if (!text) return;
    const prev = out[out.length - 1];
    if (prev && prev.kind === kind) prev.text += text;
    else out.push({ kind, text });
  };
  for (const match of line.matchAll(JSON_TOKEN)) {
    const at = match.index ?? 0;
    push("text", line.slice(last, at));
    if (match[1] !== undefined) {
      if (match[2] !== undefined) {
        push("key", match[1]);
        push("punct", match[2]);
      } else push("str", match[1]);
    } else if (match[3] !== undefined) push("num", match[3]);
    else if (match[4] !== undefined) push("lit", match[4]);
    else push("punct", match[5]);
    last = at + match[0].length;
  }
  push("text", line.slice(last));
  return out;
}

export interface DiffLine {
  kind: "same" | "add" | "del";
  text: string;
}
export type DiffSegment = { type: "lines"; lines: DiffLine[] } | { type: "fold"; count: number; lines: DiffLine[] };

/**
 * 差异里没变的行太多时折起来：改动前后各留 context 行，中间连续没变的超过 minFold 行折成一段“N 行没变”。
 * 开头、结尾的没变行同样处理（只留靠近改动的那几行）。没有改动时整段不折（调用方自己决定显示什么）。
 */
export function foldDiff(lines: readonly DiffLine[], context = 1, minFold = 2): DiffSegment[] {
  if (!lines.some((line) => line.kind !== "same")) return [{ type: "lines", lines: [...lines] }];
  const keep = lines.map((line) => line.kind !== "same");
  lines.forEach((line, index) => {
    if (line.kind === "same") return;
    for (let k = Math.max(0, index - context); k <= Math.min(lines.length - 1, index + context); k++) keep[k] = true;
  });
  const segments: DiffSegment[] = [];
  let index = 0;
  while (index < lines.length) {
    let end = index;
    const kept = keep[index];
    while (end < lines.length && keep[end] === kept) end++;
    const run = lines.slice(index, end);
    if (!kept && run.length >= minFold) segments.push({ type: "fold", count: run.length, lines: run });
    else {
      const prev = segments[segments.length - 1];
      if (prev?.type === "lines") prev.lines.push(...run);
      else segments.push({ type: "lines", lines: run });
    }
    index = end;
  }
  return segments;
}
