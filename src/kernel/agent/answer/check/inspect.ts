// 查之前先收拾文字：去掉标签、链接地址和折叠的部分，取出第一句。纯函数，不评好坏，docs/v2/kernel/output-check.md 第 4 节。
import type { Template } from "../files.ts";

/** 判断的模型看的两段。 */
export type Looked = { first: string; body: string };

type Shape = Pick<Template, "fold" | "for">;

/** 正文少于这么多字不查。 */
const MIN_CHARS = 40;

/** 去掉链接的地址、标签和折叠块，留下人看得到的字。 */
function visible(text: string) {
  return text
    .replace(/<details\b[\s\S]*?(?:<\/details>|$)/gi, "\n")
    .replace(/!?\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, "$1")
    .replace(/!?\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, "$1")
    .replace(/<?https?:\/\/[^\s<>()（）\]，。；、"']+>?/g, "")
    .replace(/<(?:h\d|title)\b[^<>]*>/gi, "\n# ")
    .replace(/<\/(?:h\d|title|p|li|tr|td|th|div|blockquote|callout)>|<br\s*\/?>/gi, "\n")
    .replace(/<\/?[A-Za-z][^<>]*>/g, "");
}

/** 一行小标题写的是什么：`## 依据`、`**数据**：…`，或单独占一行的“明细：”。 */
function titleOf(line: string) {
  const marked = /^[\s▸▶►]*(?:#{1,6}\s+(.+?)|\*\*(.+?)\*\*.*)\s*$/.exec(line);
  return (marked?.[1] ?? marked?.[2] ?? line).replace(/[*▸▶►]/g, "").trim().replace(/[：:]$/, "").trim();
}
/** “排查依据”“请求与日志”“详细数据”也是；“影响数据”“关键数据”是正文，不算。 */
const FOLDED = /^(?:查到的)?(?:排查|核对|判断|查询|请求|原始|详细|技术|监控)*(?:代码|日志|数据|明细|依据|记录|证据|详情|链接|在哪|请求|监控|和|与|、)+$/;
const isFold = (line: string, { fold, for: kind }: Shape) => fold.includes(titleOf(line)) || kind === "message" && (FOLDED.test(titleOf(line)) || /^\s*依据[：:]/.test(line));

/** 折叠的那一段从它的小标题起，往后都不算。文档里叫“数据”的一节是正文，只认模板写明要折叠的。 */
function withoutFold(text: string, shape: Shape) {
  const lines = text.split("\n"), start = lines.findIndex(line => line.trim());
  const at = lines.findIndex((line, i) => i > start && !!line.trim() && isFold(line, shape));
  return (at < 0 ? lines : lines.slice(0, at)).join("\n").trim();
}

const heading = (line: string) => /^\s*#{1,6}\s/.test(line);
/** 一行里的正文：去掉列表符号、加粗和开头 @ 的人；只 @ 了人的是空的。 */
const said = (line: string) => line
  .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+(?:[.)]\s+|、))+/, "").replace(/\*/g, "")
  .replace(/^\s*(?:@[^\s@，,：:。]{1,30}(?:[\s，,：:]+|$))+/, "").trim();
/** 第一句：标题行不算，只 @ 了人的那一行不算。 */
function firstSentence(body: string) {
  const lines = body.split("\n").filter(said), line = said(lines.find(l => !heading(l)) ?? lines[0] ?? "");
  return /^.*?(?:[。！？!?]|\.(?=\s|$)|$)/.exec(line)![0].trim();
}

const chars = (text: string) => [...text.replace(/[\s*`|]|-{3,}/g, "")].length;

/** 收拾出人看得到的正文和第一句；太短的不查，返回 null。 */
export function inspect(text: string, shape: Shape): Looked | null {
  const body = withoutFold(visible(text), shape);
  return chars(body) < MIN_CHARS ? null : { first: firstSentence(body), body };
}
