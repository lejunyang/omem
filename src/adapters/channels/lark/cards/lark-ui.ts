import type { App } from "../../../../core/app.ts";
import { truncate } from "../../../../core/util.ts";
import { readFileSync } from "node:fs";
import { changeText, chartMarksText, LOCAL_HOST, metricTone, viewText, type Tone, type ViewComponent } from "../../../../kernel/asks/ui-blocks.ts";
import type { CiteOptions } from "../../../../kernel/channels/citations.ts";
import { linkedText, linkTable, plainLabel, resolveView } from "./card-links.ts";
import { shortDay } from "../../../../kernel/charts/pen.ts";
import { asPicture, cardNote, cardTheme, cardUnit, chartElement, chartKey, drawChart } from "./card-charts.ts";
import { botOfChannel } from "../bot-context.ts";
import { cardText, larkClientFor, type CardBlock, type Target } from "../messages/lark-send.ts";
import { one } from "../../../../core/db.ts";

/**
 * Display components in a Feishu card (docs/v2/kernel/interactive-ui.md, “卡片里直接画”), drawn with the
 * card's own elements in one quiet style (docs/v2/adapters/lark-cards.md): metrics as tiles on a light grey
 * surface, a conclusion or risk on the same grey with a coloured icon, options side by side, tables
 * with a grey header, charts in the theme of report charts (card-charts.ts). Colour only marks values and
 * states, always with an arrow, icon or word beside it. A card takes at most five tables and five
 * charts; any beyond that are written out as text.
 */
const MAX_PER_CARD = 5;

/**
 * Callout tones: every callout sits on the same light grey, only its icon is coloured; the card header
 * takes colour from the first callout only when it asks for attention (warning, danger) and is plain
 * otherwise: in Feishu's card guidelines a grey header means expired, and a private chat should not
 * have every card highlighted.
 */
const TONE = {
  info: { icon: "info_filled", color: "blue", header: "default" },
  success: { icon: "succeed_filled", color: "green", header: "default" },
  warning: { icon: "warning_filled", color: "orange", header: "orange" },
  danger: { icon: "error_filled", color: "red", header: "red" },
  neutral: { icon: "info_filled", color: "grey", header: "default" },
} as const;

const isNum = (v: unknown) => typeof v === "number" || (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)));
const grey = (s: string) => `<font color='grey'>${s}</font>`;
const md = (content: string, more: Record<string, unknown> = {}) => ({ tag: "markdown", content, text_align: "left", ...more });

/** A short section title above a block (a table's, a chart's, a group of metrics'). */
function caption(title: string, unit?: string): CardBlock {
  return { element: md(`**${linkedText(title)}**${unit ? ` ${grey(`（${linkedText(unit)}）`)}` : ""}`, { margin: "8px 0px 0px 0px" }) };
}

function table(c: Extract<ViewComponent, { type: "table" }>): Record<string, unknown> {
  const numeric = c.columns.map((_, i) => c.rows.length > 0 && c.rows.every((r) => r[i] === null || r[i] === undefined || r[i] === "" || isNum(r[i])));
  // As many decimals as the column's values carry (up to 4), thousands separated.
  const decimals = c.columns.map((_, i) => (numeric[i] ? Math.min(4, Math.max(0, ...c.rows.map((r) => (r[i] === null || r[i] === undefined || r[i] === "" ? 0 : (String(Number(r[i])).split(".")[1] ?? "").length)))) : 0));
  return {
    tag: "table",
    page_size: Math.max(1, Math.min(10, c.rows.length)),
    row_height: "auto",
    ...(c.columns.length > 4 ? { freeze_first_column: true } : {}),
    header_style: { text_align: "left", background_style: "grey", bold: true },
    columns: c.columns.map((name, i) => ({
      name: `c${i}`,
      display_name: name,
      data_type: numeric[i] ? "number" : "text",
      ...(numeric[i] ? { horizontal_align: "right", format: { precision: decimals[i], separator: true } } : {}),
    })),
    rows: c.rows.map((r) => Object.fromEntries(c.columns.map((_, i) => [`c${i}`, r[i] === null || r[i] === undefined || r[i] === "" ? (numeric[i] ? null : "") : numeric[i] ? Number(r[i]) : String(r[i])]))),
    margin: "4px 0px 0px 0px",
  };
}

/** Value size by length, so a long figure still fits a third of a phone. */
const valueSize = (s: string) => (s.length <= 6 ? "heading-1" : s.length <= 10 ? "heading-2" : "heading-3");

/** Metric tiles: label, the figure, its change (arrow and colour by whether that way is good) and basis. */
function metrics(c: Extract<ViewComponent, { type: "metric" }>): CardBlock[] {
  const out: CardBlock[] = [];
  if (c.title) out.push(caption(c.title));
  const n = c.items.length;
  const perRow = n <= 3 ? n : n === 4 ? 2 : 3;
  for (let i = 0; i < n; i += perRow) {
    const row = c.items.slice(i, i + perRow);
    out.push({
      element: {
        tag: "column_set",
        flex_mode: row.length === 2 ? "bisect" : "stretch",
        horizontal_spacing: "8px",
        margin: i ? "0px 0px 0px 0px" : "4px 0px 0px 0px",
        columns: row.map((m) => {
          const value = `${m.value}`;
          const tone = metricTone(m);
          const change = m.change ? `<font color='${tone === "good" ? "green" : tone === "bad" ? "red" : "grey"}'>${linkedText(changeText(m))}</font>` : "";
          const foot = [change, m.note ? grey(linkedText(m.note)) : ""].filter(Boolean).join(" ");
          return {
            tag: "column",
            width: "weighted",
            weight: 1,
            background_style: "grey-50",
            padding: "12px 12px 12px 12px",
            vertical_spacing: "2px",
            vertical_align: "top",
            elements: [
              md(grey(linkedText(m.label)), { text_size: "notation" }),
              md(`**${linkedText(value)}**${m.unit ? ` ${grey(linkedText(m.unit.trim()))}` : ""}`, { text_size: valueSize(value + (m.unit ?? "")) }),
              ...(foot ? [md(foot, { text_size: "notation" })] : []),
            ],
          };
        }),
      },
    });
  }
  if (c.note) out.push({ note: linkedText(c.note) });
  return out;
}

function callout(c: Extract<ViewComponent, { type: "callout" }>): CardBlock {
  const t = TONE[c.tone];
  const text = c.text;
  return {
    element: {
      tag: "interactive_container",
      behaviors: [],
      width: "fill",
      height: "auto",
      corner_radius: "8px",
      has_border: false,
      background_style: "grey-50",
      padding: "10px 12px 10px 12px",
      vertical_spacing: "4px",
      margin: "4px 0px 0px 0px",
      elements: c.title
        ? [md(`**${linkedText(c.title)}**`, { icon: { tag: "standard_icon", token: t.icon, color: t.color } }), md(text)]
        : [md(text, { icon: { tag: "standard_icon", token: t.icon, color: t.color } })],
    },
  };
}

/** Options side by side (two or three to a row), each on a light surface: what it is, what speaks for it, what it costs. */
function compare(c: Extract<ViewComponent, { type: "compare" }>): CardBlock[] {
  const out: CardBlock[] = [];
  if (c.title) out.push(caption(c.title));
  const perRow = c.items.length === 4 ? 2 : Math.min(3, c.items.length);
  for (let i = 0; i < c.items.length; i += perRow) {
    out.push({
      element: {
        tag: "column_set",
        flex_mode: "stretch",
        horizontal_spacing: "8px",
        margin: "4px 0px 0px 0px",
        columns: c.items.slice(i, i + perRow).map((it) => ({
          tag: "column",
          width: "weighted",
          weight: 1,
          background_style: "grey-50",
          padding: "12px 12px 12px 12px",
          vertical_spacing: "4px",
          vertical_align: "top",
          elements: [
            md(`**${linkedText(it.title)}**`),
            ...(it.summary ? [md(linkedText(it.summary), { text_size: "notation" })] : []),
            ...(it.pros.length ? [md(it.pros.map((p) => `<font color='green'>＋</font> ${linkedText(p)}`).join("\n"), { text_size: "notation" })] : []),
            ...(it.cons.length ? [md(it.cons.map((p) => `<font color='red'>－</font> ${linkedText(p)}`).join("\n"), { text_size: "notation" })] : []),
          ],
        })),
      },
    });
  }
  return out;
}

/** Feishu's `text_tag` colours inside card Markdown, by tone. */
const TAG: Record<Tone, string> = { info: "blue", success: "green", warning: "orange", danger: "red", neutral: "neutral" };
const tagMd = (text: string, tone: Tone = "neutral") => `<text_tag color='${TAG[tone]}'>${linkedText(text.slice(0, 12))}</text_tag>`;

/**
 * Entries one under another: the tag, then the title in bold (a link when it opens somewhere), the
 * line under it in grey. Short entries share one Markdown element; entries with a line each take one,
 * on hairlines, so they read as separate items on a phone.
 */
function list(c: Extract<ViewComponent, { type: "list" }>): CardBlock[] {
  const line = (i: (typeof c.items)[number]) => {
    const title = `**${i.url ? `[${cardText(plainLabel(i.title))}](${i.url})` : linkedText(i.title)}**`;
    return `${i.tag ? `${tagMd(i.tag, i.tone)} ` : ""}${title}`;
  };
  const out: CardBlock[] = c.title ? [caption(c.title)] : [];
  if (!c.items.some((i) => i.text)) return [...out, { element: md(c.items.map(line).join("\n")) }];
  c.items.forEach((i, n) => {
    const text = i.text ? `\n${grey(i.text)}` : "";
    out.push({ element: md(`${line(i)}${text}`, n ? { margin: "4px 0px 0px 0px" } : {}) });
  });
  return out;
}

const IMAGE_MAX = 10 * 1024 * 1024;
/** A view's image in a card: its `img_key`, or why it could not be uploaded. */
export type CardImage = { key: string } | { error: string };
/** A file the host stored for a view (agents/tools.ts `show` with `path`), served on omem's own pages. */
export const STORED_IMAGE = /^\/api\/files\/([a-f0-9]{16}\.[a-z0-9]+)$/;

/**
 * Each image a view shows, uploaded with the bot that will post the card: a web address is fetched
 * (never this machine's own addresses, whose API trusts local requests), a file the host stored is read
 * from disk (`app`). A failure keeps its reason, which the card says in place of the picture. A chart with
 * more to point out than the card's own component can place is drawn here too (`chartKey`); when that
 * fails the component draws it and the marks go under it in words.
 */
export async function cardImages(view: ViewComponent[], bot?: string | null, app?: App): Promise<Map<string, CardImage>> {
  const out = new Map<string, CardImage>();
  for (const c of view) {
    if (c.type === "chart" && app && asPicture(c)) {
      try { out.set(chartKey(c), { key: await uploadPicture(await drawChart(app, c), bot) }); } catch (e) { console.warn(`[omem] 图表“${c.title}”没画成图片，改用卡片自带的图表：${(e as Error).message}`); }
      continue;
    }
    if (c.type !== "image" || !c.url || out.has(c.url)) continue;
    try {
      out.set(c.url, { key: await uploadPicture(await imageBytes(c.url, app), bot) });
    } catch (e) {
      out.set(c.url, { error: truncate((e as Error).message || "上传失败", 80) });
    }
  }
  return out;
}

async function imageBytes(url: string, app?: App): Promise<Buffer> {
  let image: Buffer;
  const stored = STORED_IMAGE.exec(url);
  if (stored) {
    const { storedPath } = await import("../../../../kernel/db/stored-files.ts");
    const file = app ? await storedPath(app, stored[1]) : null;
    if (!file) throw new Error("图片文件不见了");
    image = readFileSync(file);
  } else {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw new Error("地址不对");
    }
    if (!/^https?:$/.test(u.protocol)) throw new Error("地址不是 http(s)");
    if (LOCAL_HOST.test(u.hostname)) throw new Error("地址只有生成它的那台机器能打开");
    const res = await fetch(u, { redirect: "error", signal: AbortSignal.timeout(15_000) }).catch((e: Error) => {
      throw new Error(e.name === "TimeoutError" ? "下载超时" : `下载失败：${e.message}`);
    });
    if (!res.ok) throw new Error(`下载失败（HTTP ${res.status}）`);
    if (!/^image\//.test(res.headers.get("content-type") ?? "")) throw new Error("地址打开的不是图片");
    if (Number(res.headers.get("content-length") ?? 0) > IMAGE_MAX) throw new Error("图片超过 10MB");
    image = Buffer.from(await res.arrayBuffer());
  }
  return image;
}
async function uploadPicture(image: Buffer, bot?: string | null): Promise<string> {
  if (image.length > IMAGE_MAX) throw new Error("图片超过 10MB");
  let d: any;
  try {
    d = await larkClientFor(bot).im.image.create({ data: { image_type: "message", image } });
  } catch (e) {
    throw new Error(`上传到飞书失败：${(e as Error).message}`);
  }
  const key = (d?.image_key ?? d?.data?.image_key ?? null) as string | null;
  if (!key) throw new Error(`上传到飞书失败${d?.msg ? `：${d.msg}` : ""}`);
  return key;
}

/**
 * Images are uploaded before the card is built (`cardImages`), since a card shows only `img_key`s;
 * one that could not be uploaded says so and why, without an address nobody can open.
 */
function image(c: Extract<ViewComponent, { type: "image" }>, keys?: Map<string, CardImage>): CardBlock[] {
  const got = c.url ? keys?.get(c.url) : undefined;
  if (got && "key" in got) return [{ image: got.key, alt: c.alt ?? (c.caption && plainLabel(c.caption)) }, ...(c.caption ? [{ note: linkedText(c.caption) }] : [])];
  const error = got && "error" in got ? got.error : null;
  const what = c.caption ?? c.alt;
  // A web address others can open stays a link, unless it could not even be downloaded.
  let open = false;
  try {
    open = !!c.url && /^https?:$/.test(new URL(c.url).protocol) && !LOCAL_HOST.test(new URL(c.url).hostname) && !error?.startsWith("下载");
  } catch { /* not an address */ }
  const label = open ? `[${cardText(plainLabel(what ?? "看图片"))}](${c.url})` : what ? linkedText(what) : "";
  return [{ markdown: `${grey(`图片没传上来${error ? `（${cardText(error)}）` : ""}`)}${label ? `\n${label}` : ""}` }];
}

/** Decide what the card can show before resolving references. Hidden cells must not join a share. */
function visibleComponents(view: ViewComponent[], linked?: boolean, images?: Map<string, CardImage>) {
  let tables = 0, charts = 0;
  const shown: ViewComponent[] = [];
  for (const c of view) {
    if (c.type === "page" && linked) continue;
    if (c.type === "chart" && images?.has(chartKey(c))) { shown.push({ type: "image", url: chartKey(c), alt: plainLabel(c.title) }); continue; }
    if (c.type === "markdown" || c.type === "page" || (c.type === "table" && ++tables > MAX_PER_CARD) || (c.type === "chart" && ++charts > MAX_PER_CARD)) {
      shown.push({ type: "markdown", text: truncate(viewText([c]), 3000) });
    } else if (c.type === "table") {
      shown.push({ ...c, rows: c.rows.map(row => row.slice(0, c.columns.length)) });
    } else if (c.type === "list") {
      shown.push({ ...c, items: c.items.map(i => i.url ? { ...i, title: plainLabel(i.title) } : i) });
    } else shown.push(c);
  }
  return shown;
}

/**
 * A view's components as card blocks. A card cannot run an interactive page: with a link to open
 * (`linked`, the caller adds the button) the page is left out, otherwise it is named in a line.
 * `images`: the `img_key` of each image's address (`cardImages`).
 */
export async function viewCardBlocks(app: App, view: ViewComponent[], opts: { linked?: boolean; images?: Map<string, CardImage>; cite?: CiteOptions } = {}): Promise<CardBlock[]> {
  const out: CardBlock[] = [];
  for (const c of await resolveView(app, visibleComponents(view, opts.linked, opts.images), opts.cite ?? {})) {
    if (c.type === "table") {
      if (c.title) out.push(caption(c.title));
      out.push({ element: linkTable(table(c)) });
      if (c.note) out.push({ note: linkedText(c.note) });
    } else if (c.type === "chart") {
      out.push(caption(c.title, cardUnit(c)));
      out.push({ element: chartElement(c, cardTheme(app, c)) });
      const note = [asPicture(c) ? chartMarksText({ ...c, partial: undefined }, shortDay) : "", cardNote(c)].filter(Boolean).join("。");
      if (note) out.push({ note: linkedText(note) });
    } else if (c.type === "metric") out.push(...metrics(c));
    else if (c.type === "callout") out.push(callout(c));
    else if (c.type === "compare") out.push(...compare(c));
    else if (c.type === "heading") out.push({ element: md(`**${linkedText(c.text)}**`, { text_size: "heading", margin: "8px 0px 0px 0px" }) });
    else if (c.type === "timeline")
      out.push({ markdown: c.items.map((i) => `${grey(linkedText(i.time))}　**${linkedText(i.title)}**${i.text ? `\n${linkedText(i.text)}` : ""}`).join("\n") });
    else if (c.type === "list") out.push(...list(c));
    else if (c.type === "fields") out.push({ fields: c.items.map((f) => ({ label: linkedText(f.label), value: linkedText(f.value) })) });
    else if (c.type === "fold") out.push({ fold: { title: linkedText(c.title), markdown: c.text, open: c.open } });
    else if (c.type === "image") out.push(...image(c, opts.images));
    else if (c.type === "markdown") out.push({ markdown: c.text });
  }
  return out;
}

/**
 * Whether a card shows all of a view as the web would (`images`: from `cardImages`): no interactive page,
 * no tables or charts beyond what a card takes, no long Markdown cut short, every image uploaded. Then a
 * link to the web page has nothing more to show.
 */
export function viewFullyDrawn(view: ViewComponent[], images?: Map<string, CardImage>): boolean {
  let tables = 0, charts = 0;
  for (const c of view) {
    if (c.type === "page") return false;
    if (c.type === "table" && ++tables > MAX_PER_CARD) return false;
    if (c.type === "chart" && !images?.has(chartKey(c)) && ++charts > MAX_PER_CARD) return false;
    if (c.type === "markdown" && c.text.length > 3000) return false;
    if (c.type === "image" && !(c.url && images?.get(c.url) && "key" in images.get(c.url)!)) return false;
  }
  return true;
}

/** The header colour of a view's card: orange or red when its first callout asks for attention, plain otherwise. */
export function viewColor(view: ViewComponent[]): string {
  const first = view.find((c) => c.type === "callout");
  return first?.type === "callout" ? TONE[first.tone].header : "default";
}

/** What the chat list shows for a view's card: its title and the first conclusion or figure. */
export function viewSummary(title: string, view: ViewComponent[]): string | undefined {
  const first = view.find((c) => c.type === "callout" || c.type === "metric");
  const lead = first?.type === "callout" ? (first.title ?? first.text) : first?.type === "metric" ? `${first.items[0].label} ${first.items[0].value}${first.items[0].unit?.trim() ?? ""}` : "";
  const s = [title, plainLabel(lead).replace(/\s+/g, " ").trim()].filter(Boolean).join("：");
  return s ? truncate(s, 60) : undefined;
}

/** Where a view shown in a Feishu conversation goes: its chat, or the topic it was asked in. */
export async function viewTarget(app: App, conversationId: string): Promise<Target | null> {
  const t = await one<{ channel: string; external_id: string | null; last: string | null; topic: string | null }>(app.db, "select channel, external_id, json_extract(settings, '$.lastTopicId') topic, json_extract(settings, '$.lastMessageId') last from conversations where id = ?", conversationId);
  if (!t?.external_id || !(t.channel === "lark" || t.channel.startsWith("lark:"))) return null;
  const bot = botOfChannel(t.channel);
  const [chatId, topic] = t.external_id.split("#");
  // chatId and the conversation: where it still goes if the message replied to was recalled (lark-send.ts).
  return (t.topic ?? topic) && t.last ? { replyTo: t.last, inThread: true, bot, chatId, conversationId } : { chatId, bot };
}
