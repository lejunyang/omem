import { noteBrought } from "../../erasure/access.ts";
import { browserOrigin } from "../../../adapters/remote/browser/browser-tools.ts";
import { OWNER } from "../../../core/users.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ask, scheduleIngest } from "../../../kernel/agent/jobs.ts";
import type { App } from "../../../core/app.ts";
import { getSpace } from "../../../core/spaces.ts";
import { hasStoredFile, markStoredFileAdded } from "../../../kernel/db/stored-files.ts";
import { HttpError, newId, sha256 } from "../../../core/util.ts";
import { diagnosticMarkdown, diagnosticSchema, diagnosticText, diagnosticUrl } from "./clip-diagnostic.ts";
import { bringIn } from "../filter/intake.ts";

/**
 * A clip from a client that is not omem itself (the side panel of the browser extension, its 「选择」 page): text with
 * screenshots, either asked as a question or kept as an original.
 *
 * Each screenshot becomes an image original (`kind: image`, `meta.original`), so an agent reading it
 * gets the file path from read_source and can look at it; the text embeds it as `omem-file:` (the
 * pages render it) and names its `src:` id. `{{image:<key>}}` in the text marks where each goes.
 */

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_TEXT = 60_000;

export const clipSchema = z.object({
  mode: z.enum(["ask", "source"]),
  space: z.string().min(1),
  title: z.string().max(200).default(""),
  text: z.string().min(1).max(MAX_TEXT),
  /** Where it came from; kept on the originals so they can be traced back. */
  pageUrl: z.string().max(2000).default(""),
  /** Continue a conversation (ask only). */
  conversationId: z.string().optional(),
  /**
   * ask with `turn: false`: only kept in that conversation, no turn (a demonstration's pick,
   * remote/demos.ts; it is organized when the demonstration stops).
   */
  turn: z.boolean().default(true),
  /** 仅私下 for now, without waiting for a plugin that does not answer. */
  unseen: z.boolean().optional(),
  browser: browserOrigin.optional(),
  diagnostic: diagnosticSchema.optional(),
  images: z
    .array(z.object({ key: z.string().regex(/^[\w-]{1,40}$/), title: z.string().max(200).default(""), data: z.string().min(1) }))
    .max(20)
    .default([]),
});
export type ClipInput = z.infer<typeof clipSchema>;

/** PNG, JPEG or WebP by their first bytes; anything else is refused (the data comes from outside). */
export function imageExt(buf: Buffer): ".png" | ".jpg" | ".webp" | null {
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return ".png";
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return ".jpg";
  if (buf.length > 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return ".webp";
  return null;
}

async function storeImage(app: App, buf: Buffer, name: string) {
  mkdirSync(app.filesDir, { recursive: true });
  if (!await hasStoredFile(app, name)) {
    writeFileSync(join(app.filesDir, name), buf);
    markStoredFileAdded(name);
  }
}

type ImageLink = { key: string; title: string; name: string; sourceId: string };

function imageText(body: string, images: ImageLink[]) {
  const link = (img: ImageLink) => `![${img.title}](omem-file:${img.name})\n（截图材料 src:${img.sourceId}）`;
  const byKey = new Map(images.map((i) => [i.key, i]));
  // A key the text names without an image is dropped; an image the text never names goes at the end.
  const used = new Set<string>();
  let text = body.replace(/\{\{image:([\w-]+)\}\}/g, (_, key: string) => {
    const img = byKey.get(key);
    if (!img) return "";
    used.add(key);
    return link(img);
  });
  const rest = images.filter((i) => !used.has(i.key));
  if (rest.length) text += `\n\n${rest.map(link).join("\n\n")}`;
  return text;
}

export async function saveClip(app: App, userId: string, input: ClipInput) {
  await getSpace(app, input.space);
  // Checked before any screenshot is kept: only into one of the sender's own conversations.
  if (input.mode === "ask" && !input.turn) await (await import("../../../adapters/remote/demos.ts")).noteTarget(app, userId, input.conversationId);
  const clip = newId("clip");
  const diagnostic = input.diagnostic;
  const pageUrl = diagnostic ? diagnosticUrl(input.pageUrl || diagnostic.page.url) : input.pageUrl;
  const clipTitle = diagnostic ? diagnosticText(input.title) : input.title;
  const meta = diagnostic ? { clip: { kind: "diagnostic" as const } } : undefined;
  // Reserve the fixed width of a source ID in the links until the diagnostic fits.
  const reservedId = diagnostic && input.images.length ? newId("s") : "";
  const images = input.images.map((img) => {
    const data = img.data.replace(/^data:[\w/+.-]+;base64,/, "");
    const buf = Buffer.from(data, "base64");
    const title = (diagnostic ? diagnosticText(img.title) : img.title).trim() || `截图 ${img.key}`;
    if (buf.length > MAX_IMAGE_BYTES) throw new HttpError(413, `截图「${title}」超过 15 MB`);
    const ext = imageExt(buf);
    if (!ext) throw new HttpError(400, `截图「${title}」不是 PNG、JPEG 或 WebP`);
    const name = `${sha256(buf).slice(0, 16)}${ext}`;
    return { key: img.key, title, buf, ext, name, sourceId: reservedId };
  });
  let appendix = "";
  if (diagnostic) {
    const prefix = imageText(input.text, images);
    appendix = "\n\n" + diagnosticMarkdown(diagnostic, MAX_TEXT - prefix.length - 2);
  }
  const by = { userId, unseen: input.unseen };
  for (const img of images) {
    await storeImage(app, img.buf, img.name);
    img.sourceId = (await bringIn(app, {
      spaceId: input.space,
      kind: "image",
      uri: `clip/${clip}/${img.key}${img.ext}`,
      title: img.title,
      text: `![${img.title}](omem-file:${img.name})`,
      mime: img.ext === ".jpg" ? "image/jpeg" : `image/${img.ext.slice(1)}`,
      meta: { original: img.name, clip: meta ? { ...meta.clip, id: clip } : clip, ...(pageUrl ? { pageUrl } : {}) },
    }, by)).id;
    await noteBrought(app, img.sourceId, userId);
  }
  const text = imageText(input.text, images) + appendix;
  const imageSources = images.map((i) => ({ key: i.key, sourceId: i.sourceId }));

  if (input.mode === "source") {
    const title = clipTitle.trim() || text.trim().split("\n")[0].replace(/^#+\s*/, "").slice(0, 60) || "网页上选中的内容";
    const note = await bringIn(app, {
      spaceId: input.space, title, text, kind: "note", uri: `clip/${clip}`,
      meta: pageUrl ? { ...meta, pageUrl } : meta,
    }, by);
    await noteBrought(app, note.id, userId);
    const run = await scheduleIngest(app, input.space, [note.id, ...images.map((i) => i.sourceId)]);
    return { mode: "source" as const, sourceId: note.id, imageSources, ingestRun: run?.id ?? null };
  }
  if (!input.turn) {
    const { notePick } = await import("../../../adapters/remote/demos.ts");
    const messageId = await notePick(app, userId, input.conversationId!, { title: clipTitle, text, pageUrl, kind: meta?.clip.kind });
    return { mode: "note" as const, conversationId: input.conversationId!, messageId, imageSources };
  }
  const browser = userId === OWNER ? input.browser : undefined;
  const r = await ask(app, { text, spaceId: input.space, conversationId: input.conversationId, userId,
    meta: browser ? { ...meta, browser } : meta });
  return { mode: "ask" as const, conversationId: r.conversationId, messageId: r.messageId, runId: r.runId, imageSources };
}
