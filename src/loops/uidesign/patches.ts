/**
 * Style patches (docs/v2/loops/ui-design.md §7, “先改后写”): on the preview page a person picks an element,
 * tweaks its spacing, type, colors, radius or size in the overlay's panel and sees it at once; the set
 * of changes is kept as a comment of its own (`uidesign_comments.patch`, source `preview`) with a
 * sentence written for people (“撤回按钮：上内边距 12 → 8，文字颜色换成 text.secondary”). When the
 * comments go to the prototyper (“按批注改”) a patch goes as what it is: the selector, the element's
 * text, each property's old and new value and the token it is, the source position when the page
 * gave one. The prototyper writes it back into the source with the token's variable; one it cannot
 * place (or that needs the structure changed) it marks `cannot`, and the host turns it into an
 * ordinary comment, the patch kept with it.
 *
 * What the overlay may set is a short list of properties, each value a plain CSS value (no `url()`,
 * no `;` or braces): a patch is applied as inline styles in whoever opens the page next.
 */
import { z } from "zod";
import { truncate } from "../../core/util.ts";
import type { Spec } from "./types.ts";

/** The properties the panel tweaks, with what people call them. */
export const PATCH_PROPS: Record<string, string> = {
  "padding-top": "上内边距", "padding-right": "右内边距", "padding-bottom": "下内边距", "padding-left": "左内边距",
  "margin-top": "上外边距", "margin-right": "右外边距", "margin-bottom": "下外边距", "margin-left": "左外边距",
  gap: "间距", "font-size": "字号", "font-weight": "字重", "line-height": "行高",
  color: "文字颜色", "background-color": "背景色", "border-radius": "圆角", width: "宽", height: "高",
};
const COLOR_PROPS = new Set(["color", "background-color"]);

/** A plain CSS value: nothing that loads, ends the declaration or opens a block. */
const cssValue = z.string().trim().min(1).max(120).refine((v) => !/[;{}<>\\@]|url\s*\(|expression\s*\(|javascript:/i.test(v), "只能是普通的样式值（不含 url()、分号和括号块）");

export const patchChangeSchema = z.strictObject({
  prop: z.string().refine((p) => Object.hasOwn(PATCH_PROPS, p), "不能调这个属性"),
  from: z.string().trim().max(120),
  to: cssValue,
  /** The spec's token this value is (`space.8`, `font.size.14`, `color.text-secondary`…). */
  token: z.string().trim().max(80).optional(),
  /** The value is not on the spec's scale (the panel said so). */
  offScale: z.boolean().optional(),
});
export type PatchChange = z.infer<typeof patchChangeSchema>;

export const stylePatchSchema = z.strictObject({
  selector: z.string().trim().min(1).max(1000),
  /** The element's tag and what it says (its start). */
  tag: z.string().trim().max(40).optional(),
  text: z.string().trim().max(120).optional(),
  /** `one`: only the element picked; `all`: every element the selector finds (`count` of them). */
  scope: z.enum(["one", "all"]).default("one"),
  count: z.number().int().min(1).max(5000).optional(),
  /** Where in the source, when the page said (`data-insp-path` and the like): `file:line`. */
  src: z.string().trim().max(300).optional(),
  changes: z.array(patchChangeSchema).min(1).max(20),
});
export type StylePatch = z.infer<typeof stylePatchSchema> & {
  /** The prototyper could not write it back: the comment became an ordinary one. */
  writeback?: { state: "cannot"; note: string; runId: string | null; at: string };
};

/** Checks a patch sent by the overlay; the cleaned value, or an error saying what is wrong. */
export function checkPatch(raw: unknown): StylePatch {
  const r = stylePatchSchema.safeParse(raw);
  if (!r.success) {
    const i = r.error.issues[0];
    throw new Error(`样式补丁写得不对：${i.path.join(".") || "整体"} ${i.message}`);
  }
  const seen = new Set<string>();
  for (const c of r.data.changes) {
    if (seen.has(c.prop)) throw new Error(`样式补丁里 ${c.prop} 写了两次`);
    seen.add(c.prop);
  }
  return r.data;
}

const TAG_WORD: Record<string, string> = { button: "按钮", a: "链接", input: "输入框", textarea: "输入框", select: "下拉框", img: "图片", li: "列表项", label: "标签", th: "表头", td: "单元格", h1: "标题", h2: "标题", h3: "标题", h4: "标题", p: "段落" };

/** What people call the element: its words and what it is (“撤回按钮”), else the last part of its selector. */
export function elementLabel(p: Pick<StylePatch, "tag" | "text" | "selector">): string {
  const text = (p.text ?? "").replace(/\s+/g, " ").trim().slice(0, 16);
  const word = p.tag ? TAG_WORD[p.tag.toLowerCase()] ?? "" : "";
  if (text) return `${text}${word && !text.endsWith(word) ? word : ""}`;
  return word || truncate(p.selector.split(/\s*>\s*/).pop() ?? p.selector, 40);
}

const short = (v: string) => v.trim().replace(/^(-?\d+(?:\.\d+)?)px$/, "$1");

/** One change for people: “上内边距 12 → 8”, “文字颜色换成 text.secondary”. */
export function changeText(c: PatchChange): string {
  const label = PATCH_PROPS[c.prop] ?? c.prop;
  const token = c.token?.replace(/^color\./, "");
  if (COLOR_PROPS.has(c.prop) && token) return `${label}换成 ${token}`;
  return `${label} ${c.from ? short(c.from) : "（原来没有）"} → ${short(c.to)}${token ? `（${token}）` : c.offScale ? "（不在档位里）" : ""}`;
}

/** The sentence a patch's comment says: the element, then each change. */
export function patchSentence(p: StylePatch): string {
  const where = p.scope === "all" && (p.count ?? 0) > 1 ? `（这一类 ${p.count} 个）` : "";
  return `${elementLabel(p)}${where}：${p.changes.map(changeText).join("，")}`;
}

/** The patch as the prototyper reads it (the hand-off, `uidesign_proto_comments`): exact values, tokens, where. */
export function patchLines(p: StylePatch): string[] {
  const head = [
    p.scope === "all" ? `改这一类（选择器命中 ${p.count ?? "多"} 个元素）` : "只改这一个元素",
    `选择器 \`${truncate(p.selector, 200)}\``,
    p.text ? `元素的文字“${truncate(p.text, 60)}”` : "",
    p.src ? `源码位置 ${p.src}` : "",
  ].filter(Boolean).join("；");
  const lines = [`样式补丁（${head}）：`];
  for (const c of p.changes) lines.push(`- ${c.prop}: ${c.from || "（原来没写）"} → ${c.to}${c.token ? `（token ${c.token}）` : ""}${c.offScale ? "（不在规范的档位里，设计同学自己填的值）" : ""}`);
  if (p.writeback) lines.push(`（处理者写不回这条补丁：${truncate(p.writeback.note, 300)}。它已退成普通批注，等提的人说怎么办）`);
  return lines;
}

/** The spec's values the panel offers, compact: scales as numbers, colors with their names (the first theme). */
export type OverlayTokens = {
  spec: string;
  space: number[];
  radius: number[];
  fontSize: number[];
  fontWeight: number[];
  lineHeight: { name: string; value: number }[];
  colors: { name: string; value: string }[];
};

export function overlayTokens(spec: Spec): OverlayTokens {
  const t = spec.tokens;
  const mode = t.modes?.[0];
  const colors = Object.entries(t.color ?? {}).flatMap(([name, v]) => {
    const value = typeof v === "string" ? v : (mode && v[mode]) ?? Object.values(v)[0];
    return value ? [{ name, value }] : [];
  }).slice(0, 80);
  return {
    spec: spec.name,
    space: [...(t.space ?? [])], radius: [...(t.radius ?? [])],
    fontSize: [...(t.font?.size ?? [])], fontWeight: [...(t.font?.weight ?? [])],
    lineHeight: Object.entries(t.font?.lineHeight ?? {}).map(([name, value]) => ({ name, value })),
    colors,
  };
}
