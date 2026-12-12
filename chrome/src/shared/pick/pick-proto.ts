import { type PickDraftSegment, type PickRecord, refLabel } from "./pick";

// 「选择」的去向「提给原型」：当前标签页是 omem 原型的预览（地址形如 /pv/<预览 id>/…）时，
// 把输入框的话和引用的记录整理成一条批注，发到 omem 的 POST /api/uidesign/protos/:id/comments（source: extension）。
// 定位取第一条引用的、在这个预览页面上的元素记录：选择器、元素的文字、位置和视口；它的截图随批注一起发；
// 计算样式和间距写进附注（omem 把附注放在正文后面）。纯函数，不碰 DOM 和 chrome API。

type ProtoRecord = Pick<PickRecord, "id" | "seq" | "title" | "note" | "pageUrl" | "elements" | "spacings" | "pageContext">;

/** 地址是不是某个预览的页面：是就给预览 id（omem 再判断它是不是原型的预览、本人能不能看）。 */
export function previewIdOf(url: string): string | null {
  try {
    const m = /^\/pv\/([A-Za-z0-9_-]{1,64})\//.exec(new URL(url).pathname);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

export interface ProtoCommentDraft {
  body: string;
  pageUrl: string;
  selector?: string;
  anchor?: { text?: string; rect?: { x: number; y: number; w: number; h: number }; viewport?: { w: number; h: number } };
  /** 计算样式、间距、其他引用的元素：放在批注正文后面的附注里 */
  note: string;
  /** 要随批注发的截图是哪条记录的 */
  imageRecordId?: string;
}

/**
 * 输入框的内容加引用的记录 → 一条批注。没写字也没引用时返回 null。
 * 引用了别的页面上的记录也照样写进正文和附注，但定位只取这个预览页面上的元素。
 */
export function buildProtoComment(segments: PickDraftSegment[], records: ProtoRecord[], pageUrl: string): ProtoCommentDraft | null {
  const byId = new Map(records.map((record) => [record.id, record]));
  const referenced: ProtoRecord[] = [];
  const text = segments
    .map((segment) => {
      if (segment.type === "text") return segment.text;
      const record = byId.get(segment.id);
      if (!record) return "[已删除的记录]";
      if (!referenced.includes(record)) referenced.push(record);
      return `[${refLabel(record)}]`;
    })
    .join("")
    .trim();
  if (!text && !referenced.length) return null;
  const preview = previewIdOf(pageUrl);
  const primary = referenced.find((record) => record.elements.length && preview && previewIdOf(record.pageUrl) === preview);
  const notes = referenced.filter((record) => record.note.trim()).map((record) => `${refLabel(record)}：${record.note.trim()}`);
  const body = [text || referenced.map((record) => `[${refLabel(record)}]`).join(" "), ...notes].join("\n");
  const lines: string[] = [];
  if (primary) {
    const element = primary.elements[0];
    lines.push(`- 元素：\`${element.context?.path ?? element.selector}\` ${Math.round(element.rect.width)}×${Math.round(element.rect.height)}`);
    for (const group of element.styles) lines.push(`- 样式 · ${group.title}：${group.items.map((item) => `${item.label} ${item.value}`).join("；")}`);
    for (const spacing of primary.spacings) lines.push(`- 间距：到 \`${primary.elements[spacing.to]?.selector ?? spacing.to}\` ${spacing.label}`);
  }
  for (const record of referenced.filter((item) => item !== primary)) {
    const element = record.elements[0];
    lines.push(`- 另引用 ${refLabel(record)}${element ? `：\`${element.context?.path ?? element.selector}\`` : ""}${previewIdOf(record.pageUrl) === preview ? "" : `（在别的页面：${record.pageUrl}）`}`);
  }
  if (!primary) return { body, pageUrl, note: lines.join("\n") };
  const element = primary.elements[0];
  const viewport = primary.pageContext?.viewport;
  return {
    body,
    pageUrl: primary.pageUrl,
    selector: element.context?.path ?? element.selector,
    anchor: {
      text: (element.context?.text.value ?? element.text ?? "").replace(/\s+/g, " ").trim().slice(0, 120) || undefined,
      rect: { x: element.rect.x, y: element.rect.y, w: element.rect.width, h: element.rect.height },
      ...(viewport ? { viewport: { w: viewport.width, h: viewport.height } } : {})
    },
    note: lines.join("\n"),
    imageRecordId: primary.id
  };
}
