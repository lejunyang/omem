// 改后的消息有没有多出原来没有、这次运行也没查到过的数字和链接。docs/v2/kernel/output-check.md 第 5 节。
import type { App } from "../../../../core/app.ts";
import { all } from "../../../../core/db.ts";
import { json } from "../../../../core/util.ts";

const LINK = /(?:https?:\/\/|src:|mem:|#\/)[^\s<>()（）\]，。；、"'”]+/g;
/** 引用只看是哪份材料：换了行号不算新的。 */
const links = (text: string) => (text.match(LINK) ?? []).map(link => /^(?:src|mem):/.test(link) ? link.split("#")[0] : link.replace(/[.,;:!?]+$/, ""));
/** 三位以上、带小数或百分号的数；“2,380”和“2380”是同一个数，百分号不参加比较。两位的多半是新写的时间和归并出来的条数，不核对。 */
const numbers = (text: string) => (text.replace(LINK, " ").match(/\d+(?:,\d{3})*(?:\.\d+)?%?/g) ?? [])
  .filter(n => /[.%]/.test(n) || n.replace(/\D/g, "").length > 2).map(n => n.replace(/[,%]/g, ""));

/** 工具返回过的内容；Agent 自己写的参数不算材料。 */
function toolResults(app: App, runId: string) {
  return all<{ data: string }>(app.db, "select data from run_events where run_id = ? and type in ('tool','tool-write')", runId)
    .map(e => json<{ output?: unknown; result?: unknown }>(e.data, {})).flatMap(e => [e.output, e.result]).filter(x => typeof x === "string").join("\n");
}

/** 多出来的数字和链接，没有就是空的。 */
export function extraFacts(app: App, runId: string, before: string, after: string): string[] {
  const had = new Set([...links(before), ...numbers(before)]);
  const extra = [...new Set([...links(after), ...numbers(after)])].filter(fact => !had.has(fact));
  if (!extra.length) return [];
  const material = toolResults(app, runId), found = new Set([...links(material), ...numbers(material)]);
  return extra.filter(fact => !found.has(fact));
}
