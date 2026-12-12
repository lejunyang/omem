import type { CollectOptions } from "../../../../src/loops/uidesign/probe/collect.ts";
import type { ProtoCommentDraft } from "./pick-proto";

// 侧边栏「选择」页的「走查」分段（仓库 docs/v2/loops/ui-design.md §8.6）：在当前标签页采页面快照、交给 omem 的
// POST /api/uidesign/walk 按空间的设计规范检查，显示问题清单，点一条在页面上框出那个元素。
// 这里是纯函数：omem 回答的形状、问题分组和排序、摘要、元素怎么称呼、页面变了没有、复制和提给原型的文字。
// 不碰 DOM 和 chrome API（那些在 sidepanel/walk/use-walk.ts 和 inject/walk-marks.ts）。
// omem 回答的类型照仓库 src/loops/uidesign/walk.ts 抄一份（不直接 import：那个模块连着宿主的数据库代码，扩展的类型检查不该带上）。

export interface WalkSpace {
  id: string;
  name: string;
}

/** 原型的预览页：确认的版本里有这个场景的快照时可以对照（baseline 不为 null），否则 why 说为什么不行。 */
export interface WalkProto {
  id: string;
  title: string;
  version: number;
  confirmedVersion: number | null;
  scene: string | null;
  baseline: string | null;
  why?: string;
}

export type WalkLevel = "error" | "warn" | "design";
export type WalkStatus = "open" | "fixed" | "ignored";

export interface WalkFinding {
  /** 问题这一行的 id：忽略时交给 POST /api/uidesign/findings/status */
  id: string;
  check: string;
  kind: "page" | "compare";
  rule: string;
  layer: string;
  level: WalkLevel;
  status: WalkStatus;
  note?: string;
  expected?: string;
  actual?: string;
  fix?: string;
  delta?: number;
  /** 元素在页面里的选择器（跨 Shadow DOM 和 iframe 用 “ >>> ” 分段） */
  sel?: string;
  tag?: string;
  text?: string;
  comp?: string;
  src?: string;
}

export interface WalkCheckInfo {
  id: string;
  outcome: string;
  summary: { error: number; warn: number; design: number; ignored: number; nodes?: number; note?: string };
}

export type WalkAnswer =
  | { state: "choose-space"; reason: "none" | "many"; spaces: WalkSpace[]; message: string }
  | { state: "no-spec"; space: WalkSpace; message: string }
  | { state: "bad-spec"; space: WalkSpace; spec: string; message: string }
  | { state: "ready"; space: WalkSpace; spec: string; scene: string | null; target: string; collect: CollectOptions; proto?: WalkProto }
  | {
      state: "done";
      space: WalkSpace;
      spec: string;
      scene: string | null;
      target: string;
      url: string;
      nodes: number;
      probe: string;
      note?: string;
      page: WalkCheckInfo;
      compare?: WalkCheckInfo & { baseline: string; label: string; notes: string[] };
      compareError?: string;
      findings: WalkFinding[];
      proto?: WalkProto;
    };
export type WalkDone = Extract<WalkAnswer, { state: "done" }>;

/** 规则的中文名（和规范的 rules.yaml 一一对应；对照检查按层和属性拼）。 */
const RULE_NAMES: Record<string, string> = {
  "token-color": "颜色不是 token",
  "spacing-scale": "间距不在档位里",
  "font-scale": "字号、字重或行高不在档位里",
  "raw-control": "手写了该用组件的控件",
  "component-override": "改了组件的内部样式",
  "text-overflow": "文字被裁掉了",
  contrast: "文字对比度不够",
  "pattern-consistency": "和同类块的尺寸不一致"
};
const LAYER_NAMES: Record<string, string> = { component: "组件", style: "样式", relation: "布局", size: "尺寸" };
const PROP_NAMES: Record<string, string> = {
  name: "不是同一个组件", variant: "变体不同", missing: "基准里有、页面里没有", extra: "页面多出来的",
  fontSize: "字号", fontWeight: "字重", lineHeight: "行高", text: "文字", radius: "圆角", opacity: "透明度", color: "文字颜色", bg: "背景色",
  border: "描边", shadow: "阴影", dir: "排列方向", gap: "间隔", pad: "内边距", align: "对齐", justify: "对齐", width: "宽度", height: "高度"
};

/** 一条规则给人看的名字：页面规则查表，对照检查是“对照 · 样式 · 字号”。认不出的原样给。 */
export function ruleName(rule: string): string {
  if (RULE_NAMES[rule]) return RULE_NAMES[rule];
  const m = /^compare\.([a-z]+)\.([A-Za-z]+)$/.exec(rule);
  if (m) return `对照 · ${LAYER_NAMES[m[1]] ?? m[1]} · ${PROP_NAMES[m[2]] ?? m[2]}`;
  return rule;
}

export const LEVEL_WORDS: Record<WalkLevel, string> = { error: "错误", warn: "提醒", design: "规范要改" };
const LEVEL_ORDER: Record<WalkLevel, number> = { error: 0, warn: 1, design: 2 };

/** 选择器的最后一段（跨 Shadow DOM 的也取最里面那段）：清单里称呼元素用，完整的留给悬停和复制。 */
export function lastSegment(sel: string | undefined): string {
  if (!sel) return "";
  const scope = sel.split(" >>> ").pop() ?? sel;
  return (scope.split(/\s*>\s*/).pop() ?? scope).trim();
}

/** 清单里怎么称呼一个元素：选择器最后一段，加上元素文字的开头（有的话）。 */
export function elementLabel(f: Pick<WalkFinding, "sel" | "text" | "comp">): { name: string; text: string } {
  const name = f.comp ? `${f.comp} · ${lastSegment(f.sel)}` : lastSegment(f.sel) || "（整页）";
  const text = (f.text ?? "").replace(/\s+/g, " ").trim();
  return { name, text: text.length > 24 ? `${text.slice(0, 24)}…` : text };
}

/** 期望 → 实际那一行：两样都有时用箭头连，只有一样时就给那一样。 */
export function expectLine(f: Pick<WalkFinding, "expected" | "actual">): string {
  if (f.expected && f.actual) return `${f.expected} → ${f.actual}`;
  return f.actual ?? f.expected ?? "";
}

export interface WalkGroup {
  rule: string;
  name: string;
  /** 组里最严重的一级（组标题的颜色） */
  level: WalkLevel;
  items: WalkFinding[];
}

/**
 * 问题按规则分组：组按最严重的一级、再按条数排，组内按级别、再按在页面上出现的顺序（omem 给的顺序）。
 * which 选看“要处理的”（open）还是“已忽略的”；改好了的（fixed）都不列，走查里不会有人标它。
 */
export function groupFindings(findings: readonly WalkFinding[], which: "open" | "ignored" = "open"): WalkGroup[] {
  const groups = new Map<string, WalkGroup>();
  findings.forEach((f) => {
    if (f.status !== which) return;
    const group = groups.get(f.rule) ?? { rule: f.rule, name: ruleName(f.rule), level: f.level, items: [] };
    if (LEVEL_ORDER[f.level] < LEVEL_ORDER[group.level]) group.level = f.level;
    group.items.push(f);
    groups.set(f.rule, group);
  });
  const order = new Map(findings.map((f, i) => [f.id, i]));
  const list = [...groups.values()];
  for (const group of list) group.items.sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level] || order.get(a.id)! - order.get(b.id)!);
  return list.sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level] || b.items.length - a.items.length || a.name.localeCompare(b.name, "zh"));
}

export interface WalkSummary {
  error: number;
  warn: number;
  design: number;
  ignored: number;
  nodes: number;
  /** 顶上那一行：“2 个错误 · 3 个提醒 · 查了 412 个元素” */
  line: string;
  /** 用的哪份规范、哪个空间 */
  spec: string;
  clean: boolean;
}

/** 摘要按清单里现在的状态数（忽略之后不必重查也对得上），元素数和规范取 omem 的回答。 */
export function walkSummary(result: Pick<WalkDone, "findings" | "nodes" | "spec" | "space">): WalkSummary {
  const open = result.findings.filter((f) => f.status === "open");
  const error = open.filter((f) => f.level === "error").length;
  const warn = open.filter((f) => f.level === "warn").length;
  const design = open.filter((f) => f.level === "design").length;
  const ignored = result.findings.filter((f) => f.status === "ignored").length;
  const parts = [error ? `${error} 个错误` : "", warn ? `${warn} 个提醒` : "", design ? `${design} 处规范要改` : ""].filter(Boolean);
  return {
    error, warn, design, ignored, nodes: result.nodes,
    line: `${parts.length ? parts.join(" · ") : "没有要处理的问题"} · 查了 ${result.nodes} 个元素`,
    spec: `规范 ${result.spec} · ${result.space.name}`,
    clean: !open.length
  };
}

/**
 * 侧边栏留着的上一次走查和当前标签页比：页面刷新了、地址变了都算变了（hash 也算，单页应用常用它换页），
 * 变了的话清单里的元素多半对不上，提示重新走查。没变返回 null。
 */
export function pageChange(walked: { url: string; loadedAt: number }, tab: { url: string; loadedAt: number }): "reloaded" | "moved" | null {
  if (walked.url !== tab.url) return "moved";
  if (tab.loadedAt > walked.loadedAt) return "reloaded";
  return null;
}

export const PAGE_CHANGE_WORDS = { reloaded: "页面刷新过", moved: "地址变了" } as const;

/** 复制一条问题：规则、元素的完整选择器、期望 → 实际、建议，几行纯文字。 */
export function findingCopyText(f: WalkFinding): string {
  const lines = [`${LEVEL_WORDS[f.level]} · ${ruleName(f.rule)}`];
  if (f.sel) lines.push(`元素：${f.sel}${f.text ? `（${f.text}）` : ""}`);
  if (f.expected) lines.push(`期望：${f.expected}`);
  if (f.actual) lines.push(`实际：${f.actual}`);
  if (f.fix) lines.push(`建议：${f.fix}`);
  if (f.src) lines.push(`源码：${f.src}`);
  return lines.join("\n");
}

/**
 * 「提给原型」：把一条问题连同元素记成原型的批注（和「选择」的提给原型同一个接口和格式，shared/pick/pick-proto.ts）。
 * 定位用问题的选择器、元素文字和页面上量到的位置（rect 有就带上）。
 */
export function findingProtoComment(f: WalkFinding, pageUrl: string, at?: { rect: { x: number; y: number; w: number; h: number }; viewport: { w: number; h: number } }): ProtoCommentDraft {
  const body = `[走查] ${ruleName(f.rule)}：${lastSegment(f.sel) || "整页"}${f.text ? `「${f.text}」` : ""} ${expectLine(f)}`.trim();
  const lines = [`- 规则：${f.rule}（${LEVEL_WORDS[f.level]}）`];
  if (f.expected) lines.push(`- 期望：${f.expected}`);
  if (f.actual) lines.push(`- 实际：${f.actual}`);
  if (f.fix) lines.push(`- 建议：${f.fix}`);
  if (f.src) lines.push(`- 源码：${f.src}`);
  return {
    body,
    pageUrl,
    ...(f.sel ? { selector: f.sel } : {}),
    ...(f.sel ? { anchor: { ...(f.text ? { text: f.text } : {}), ...(at ? { rect: at.rect, viewport: at.viewport } : {}) } } : {}),
    note: lines.join("\n")
  };
}

/** 页面上框元素时气泡里的那句话：级别、规则、实际值（短）。 */
export function markLabel(f: WalkFinding): string {
  const value = f.actual ?? f.expected ?? "";
  return `${LEVEL_WORDS[f.level]} · ${ruleName(f.rule)}${value ? `：${value.length > 40 ? `${value.slice(0, 40)}…` : value}` : ""}`;
}

/** 地址怎么显示在走查页顶上：主机加路径（不要查询参数，太长）。 */
export function pageLabel(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname === "/" ? "" : u.pathname}`;
  } catch {
    return url;
  }
}
