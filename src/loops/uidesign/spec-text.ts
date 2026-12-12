import YAML from "yaml";
import type { Spec } from "./types.ts";

/** What uidesign_spec returns, for an agent to read: small by default, one part in full on request. */
export const SPEC_TEXT_MAX = 12_000;

const cap = (text: string, hint: string) =>
  text.length <= SPEC_TEXT_MAX ? text : `${text.slice(0, SPEC_TEXT_MAX)}\n…（超过 ${SPEC_TEXT_MAX} 字，后面略去；${hint}）`;
const list = (xs: (string | number)[]) => (xs.length ? xs.join("、") : "（无）");

function summary(spec: Spec, from: string | null): string {
  const t = spec.tokens;
  const colors = Object.keys(t.color);
  const lib = spec.components.filter((c) => c.kind !== "custom");
  const own = spec.components.filter((c) => c.kind === "custom");
  const on = spec.rules.filter((r) => r.level !== "off");
  const lines = [
    `设计规范 ${spec.name}${spec.extends ? `（继承 ${spec.extends}）` : ""}${from ? `，由空间 ${from} 的设置指定` : ""}`,
    "",
    "token：",
    `- 颜色 ${colors.length} 个${t.modes?.length ? `（主题 ${t.modes.join("、")}）` : ""}：${list(colors.slice(0, 40))}${colors.length > 40 ? " 等" : ""}`,
    `- 间距：${list(t.space)}`,
    `- 圆角：${list(t.radius)}`,
    `- 字号：${list(t.font.size)}；字重：${list(t.font.weight)}${t.font.lineHeight ? `；行高：${Object.entries(t.font.lineHeight).map(([k, v]) => `${k} ${v}`).join("、")}` : ""}`,
    ...(t.shadow ? [`- 阴影：${list(Object.keys(t.shadow))}`] : []),
    "",
    `组件（${lib.length}）：${list(lib.map((c) => `${c.name}${c.overrides?.length ? `（允许的覆盖 ${c.overrides.length} 条）` : ""}`))}`,
    `自有块（${own.length}）：${list(own.map((c) => c.name))}`,
    "",
    `页面模式（${spec.patterns.length}）：`,
    ...(spec.patterns.length ? spec.patterns.map((p) => `- ${p.id}：${p.title}${p.states?.length ? `；状态：${p.states.join("、")}` : ""}`) : ["（无）"]),
    "",
    `开着的规则：${list(on.map((r) => `${r.id} ${r.level}${r.allow?.length ? `（另允许 ${r.allow.join("、")}）` : ""}${r.min !== undefined ? `（最低 ${r.min}）` : ""}`))}`,
    `例外 ${spec.exceptions.length} 条；容差：长度 ${spec.tolerance.length}px、字号 ${spec.tolerance.fontSize}、行高 ${spec.tolerance.lineHeight}、颜色每通道 ${spec.tolerance.color}、圆角 ${spec.tolerance.radius}`,
    `README ${spec.readme.length} 字`,
    "",
    "看细节：part=tokens / components（name 筛选）/ pattern:<id> / rules / readme。要改规范用 uidesign_spec_propose 提议。",
  ];
  return lines.join("\n");
}

/** One part of a spec as text. `name` narrows components to those whose name or Figma names contain it. */
export function specText(spec: Spec, part = "summary", opts: { from?: string | null; name?: string } = {}): string {
  if (part === "summary") return summary(spec, opts.from ?? null);
  if (part === "tokens") return cap(JSON.stringify(spec.tokens, null, 2), "token 全文在规范的 tokens.json");
  if (part === "components") {
    const q = opts.name?.trim().toLowerCase();
    const hits = q ? spec.components.filter((c) => [c.name, ...(c.figma?.names ?? [])].some((n) => n.toLowerCase().includes(q))) : spec.components;
    if (!hits.length) return q ? `规范 ${spec.name} 里没有名字含“${opts.name}”的组件或自有块` : `规范 ${spec.name} 还没有组件对照`;
    return cap(YAML.stringify(hits).trimEnd(), "用 name 只看某几个组件");
  }
  if (part === "rules") return cap(YAML.stringify({ rules: spec.rules, exceptions: spec.exceptions, tolerance: spec.tolerance }).trimEnd(), "例外太多，按规则在规范的 rules.yaml 里看");
  if (part === "readme") return spec.readme ? cap(spec.readme, "README 全文在规范目录里") : `规范 ${spec.name} 没有 README`;
  const m = /^pattern:(.+)$/.exec(part);
  if (m) {
    const p = spec.patterns.find((x) => x.id === m[1].trim());
    if (!p) return `规范 ${spec.name} 里没有页面模式 ${m[1]}；有：${list(spec.patterns.map((x) => x.id))}`;
    const { body, ...meta } = p;
    return cap(`${YAML.stringify(meta).trimEnd()}\n\n${body}`, "正文太长");
  }
  return `part 不认识：${part}（summary、tokens、components、pattern:<id>、rules、readme）`;
}
