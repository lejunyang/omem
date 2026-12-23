// 程序能看出来的几条：字数、不能出现的话、第一句里的代码名。纯函数，docs/v2/kernel/output-check.md 第 4 节。
import type { Audience, Template } from "../files.ts";

/** 没过的一条。`text` 给写的人看：哪里没做到；`words` 是碰到的那几个词。 */
export type Problem = { rule: "first" | "body" | "avoid" | "code" | "question" | "facts"; text: string; words?: string[] };
/** 收拾干净以后的正文和第一句：判断的模型看的也是这两段。 */
export type Looked = { first: string; body: string };

type Shape = Pick<Template, "fold" | "for">;

/** 正文少于这么多字不查。 */
const MIN_CHARS = 40;
/** 超过上限这么多倍才算。 */
const SLACK = 1.3;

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

/** 账号、单号这类编号：几个字母加一串数字，或者只有数字。 */
const isNumber = (word: string) => /^[A-Za-z]{0,6}[-_#]?\d+$/.test(word);
const CODE = [
  // 带 _ . / # 连起来的：PAY_TIMEOUT、refund/check.ts。
  /[A-Za-z][A-Za-z0-9]*(?:[_./#]+[A-Za-z0-9]+)+/g,
  // 驼峰：userId、RefundService。iPhone 这样开头只有一个小写字母的不算。
  /\b[a-z]{2,}[a-z0-9]*[A-Z][A-Za-z0-9]*/g,
  /\b(?:[A-Z][a-z0-9]{2,}){2,}[A-Za-z0-9]*/g,
  /[A-Za-z_]\w*\(\)/g,
];
/** “A/B”“P0/P1”“iOS/Android”是平常的说法，斜杠连起来的要全是小写才像路径。 */
const isPhrase = (word: string) => word.split(/[_./#]+/).every(part => part.length < 2 || isNumber(part)) || /^[A-Za-z0-9]+(?:\/[A-Za-z0-9]+)+$/.test(word) && /[A-Z]/.test(word);
/** 一句话里的代码名、接口名和错误码。 */
export function codeNames(sentence: string): string[] {
  const quoted = [...sentence.matchAll(/`([^`]+)`/g)].map(m => m[1].trim()).filter(word => /^[\x20-\x7e]*[A-Za-z][\x20-\x7e]*$/.test(word));
  const bare = sentence.replace(/`[^`]*`/g, " ");
  const found = CODE.flatMap(pattern => bare.match(pattern) ?? []).filter(word => !isPhrase(word));
  return [...new Set([...quoted, ...found])].filter(word => !isNumber(word));
}

const over = (text: string, limit: number | undefined) => limit !== undefined && chars(text) > limit * SLACK;

/** 查一段文字；太短的不查，返回 null。 */
export function inspect(text: string, template: Shape & Pick<Template, "limits" | "avoid">, audience: Pick<Audience, "name" | "plainFirst"> | undefined): (Looked & { problems: Problem[] }) | null {
  const body = withoutFold(visible(text), template);
  if (chars(body) < MIN_CHARS) return null;
  const first = firstSentence(body), { limits } = template;
  const avoided = template.avoid.filter(word => body.includes(word));
  const codes = audience?.plainFirst ? codeNames(first.slice(0, 500)) : [];
  return {
    first, body,
    problems: [
      ...(over(first, limits.first) ? [{ rule: "first" as const, text: `第一句 ${chars(first)} 字，要在 ${limits.first} 字以内` }] : []),
      ...(over(body, limits.body) ? [{ rule: "body" as const, text: `正文 ${chars(body)} 字，要在 ${limits.body} 字以内，细节折叠起来` }] : []),
      ...(avoided.length ? [{ rule: "avoid" as const, text: `出现了不能写的话：${avoided.join("、")}`, words: avoided }] : []),
      ...(codes.length ? [{ rule: "code" as const, text: `第一句里有${audience!.name}看不懂的代码名：${codes.join("、")}`, words: codes }] : []),
    ],
  };
}
