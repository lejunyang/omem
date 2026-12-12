import type { CollectOptions, CompMatcher } from "../../../../src/loops/uidesign/probe/collect.ts";
import type { ProbeNode } from "../../../../src/loops/uidesign/types.ts";
import { redactPageText } from "../recording/page-redaction.ts";

/** 扩展在连接 omem 时声明自己会采页面快照（和仓库 src/loops/uidesign/probe/browser.ts 的 PROBE_CAPABILITY 一致）。 */
export const UI_PROBE_CAPABILITY = "uidesign-probe-v1";

const str = (v: unknown, max: number) => typeof v === "string" && v.length <= max ? v : undefined;
const int = (v: unknown, min: number, max: number) => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : undefined;

/**
 * 任务参数里的采集选项按不可信输入校验：只留认得的字段、限长限量。
 * 组件识别规则来自 omem 的设计规范，只是类名和属性的比对，不含脚本。
 */
export function parseProbeArgs(raw: unknown): CollectOptions {
  const input = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const out: CollectOptions = {};
  const selector = str(input.selector, 500);
  if (selector) out.selector = selector;
  const maxNodes = int(input.maxNodes, 1, 20_000);
  if (maxNodes) out.maxNodes = maxNodes;
  const maxDepth = int(input.maxDepth, 1, 200);
  if (maxDepth) out.maxDepth = maxDepth;
  if (Array.isArray(input.srcAttrs)) out.srcAttrs = input.srcAttrs.filter((a): a is string => typeof a === "string" && /^data-[\w-]{1,60}$/.test(a)).slice(0, 10);
  if (Array.isArray(input.components)) {
    const list: CompMatcher[] = [];
    for (const c of input.components.slice(0, 500)) {
      if (!c || typeof c !== "object") continue;
      const m = c as Record<string, unknown>;
      const name = str(m.name, 200);
      if (!name) continue;
      const classes = Array.isArray(m.classes) ? m.classes.filter((x): x is string => typeof x === "string" && x.length <= 100).slice(0, 20) : [];
      const attrs = Array.isArray(m.attrs) ? m.attrs.flatMap((a) => {
        const r = a && typeof a === "object" ? a as Record<string, unknown> : {};
        const n = str(r.name, 60), v = str(r.value, 200);
        return n && /^data-[\w-]+$/.test(n) && v !== undefined ? [{ name: n, value: v }] : [];
      }).slice(0, 20) : [];
      const variants: Record<string, Record<string, string>> = {};
      if (m.variants && typeof m.variants === "object") for (const [prop, values] of Object.entries(m.variants as Record<string, unknown>).slice(0, 20)) {
        if (!values || typeof values !== "object") continue;
        for (const [value, cls] of Object.entries(values as Record<string, unknown>).slice(0, 50)) if (typeof cls === "string" && cls.length <= 100) (variants[prop] ??= {})[value] = cls;
      }
      list.push({ name, ...(m.custom === true ? { custom: true } : {}), classes, attrs, ...(Object.keys(variants).length ? { variants } : {}) });
    }
    out.components = list;
  }
  return out;
}

/** 节点上的文字先遮盖再交出去（和「读页面」的正文同一套规则），树的形状不变。 */
export function redactProbeTexts(root: ProbeNode): ProbeNode {
  const stack = [root];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.text) node.text = redactPageText(node.text);
    stack.push(...node.children);
  }
  return root;
}
