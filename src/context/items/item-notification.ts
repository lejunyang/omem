import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import type { Notification, NotifyNeed } from "../../kernel/asks/notify.ts";
import { resolveCitationsSync } from "../../kernel/channels/common.ts";
import { citationUrl } from "../../kernel/channels/citations.ts";
import { buildCard, cardText, uploadLark, type CardBlock, type CardButton } from "../../adapters/channels/lark/messages/lark-send.ts";
import { refName } from "./work/evidence.ts";
import { FEEDBACK } from "./notice.ts";
import { truncate } from "../../core/util.ts";
import { mentionNotificationCard } from "../../loops/mentions/mention-card.ts";
import { artifactPath, artifactsByIds } from "../../kernel/agent/run/artifacts.ts";
import { currentBot } from "../../adapters/channels/lark/bot-context.ts";
import { webLink } from "../../core/util.ts";
import { PROGRESS_TAIL } from "../../loops/flows/store.ts";
import { longTaskCard } from "../../loops/supervise/long-task-card.ts";

/** What a page link's button says: where it goes, in the owner's words. */
const linkLabel = (link: string) => /^#\/items\/[^/?]+\/flow\b/.test(link) ? "打开流程页" : /^#\/(?:items|work)\//.test(link) ? "打开事项" : /^#\/runs\//.test(link) ? "看运行记录" : "打开链接";

/** Page links (#/...) open from Feishu once the web address is configured (config.webUrl). */
function linkButton(app: App, link: string | null, text = link ? linkLabel(link) : "打开链接"): CardButton[] {
  if (!link) return [];
  try {
    const url = new URL(webLink(app, link));
    if (url.protocol === "https:" || url.protocol === "http:") return [{ text, url: url.href }];
  } catch { /* Internal routes and invalid URLs cannot be opened from Feishu. */ }
  return [];
}

/** The daily item digest: per-item buttons to reopen what closed by itself or keep what closes soon. */
export function itemDigestCard(app: App, n: Notification) {
  const title = (id: string) => {
    const t = one<{ title: string }>(app.db, "select title from items where id = ?", id)?.title ?? id;
    return t.length > 14 ? t.slice(0, 13) + "…" : t;
  };
  const MAX = 8;
  const reopen: CardButton[] = (n.digest?.closed ?? []).slice(0, MAX).map((id) => ({ text: `恢复 · ${title(id)}`, value: `item:reopen:${id}` }));
  const keep: CardButton[] = (n.digest?.soon ?? []).slice(0, MAX).map((id) => ({ text: `保留 · ${title(id)}`, value: `item:keep:${id}` }));
  const more = (n.digest?.closed.length ?? 0) + (n.digest?.soon.length ?? 0) - reopen.length - keep.length;
  // Candidates the assistant made on its own (items/auto.ts): one row each, 留下 or 不要.
  const candidates = (n.digest?.candidates ?? []).slice(0, 6).map((id) => [
    { text: `留下 · ${title(id)}`, value: `item:take:${id}`, style: "primary" as const },
    { text: "不要", value: `item:drop:${id}` },
  ] as CardButton[]);
  // Nightly replay's suggestions (agents/replay.ts): adopt or ignore each one.
  const effect = (id: string) => {
    const e = one<{ effect: string; target_id: string | null }>(app.db, "select effect, target_id from replay_effects where id = ?", id);
    const what = e?.effect === "level" ? "降为仅检索" : e?.effect === "rule" ? "改回一般关注" : e?.effect === "import" ? "建事项导入" : "采纳";
    const target = e?.target_id ? (e.target_id.length > 10 ? e.target_id.slice(0, 9) + "…" : e.target_id) : "";
    return [
      { text: `采纳 · ${what}${target ? ` ${target}` : ""}`, value: `replay:adopt:${id}` },
      { text: "忽略", value: `replay:ignore:${id}` },
    ] as CardButton[];
  };
  const effects = (n.digest?.effects ?? []).slice(0, 6);
  return buildCard({
    title: n.title,
    color: "grey",
    blocks: [
      { markdown: n.body || " " },
      ...(reopen.length ? [{ buttons: reopen }] : []),
      ...(keep.length ? [{ buttons: keep }] : []),
      ...(more > 0 ? [{ note: `另有 ${more} 件，在网页“事项”里处理` }] : []),
      ...candidates.map((buttons) => ({ buttons })),
      ...effects.map((id) => ({ buttons: effect(id) })),
      ...((n.digest?.effects?.length ?? 0) > effects.length ? [{ note: `另有 ${(n.digest?.effects?.length ?? 0) - effects.length} 条复盘建议，在网页“Agent”页处理` }] : []),
    ],
  });
}

/** A card's screenshot: Feishu's key for the uploaded image and what it shows. */
export type CardImage = { key: string; alt: string };
const uploaded = new Map<string, string>();
/** Upload the notification's screenshots with the bot sending it (keys are per app); one that fails is left out. */
export async function cardImages(app: App, n: Pick<Notification, "images">): Promise<CardImage[]> {
  const out: CardImage[] = [];
  for (const a of artifactsByIds(app, n.images ?? [])) {
    if (a.kind !== "image") continue;
    const cacheKey = `${currentBot()}:${a.id}`;
    try {
      let key = uploaded.get(cacheKey);
      if (!key) {
        const c = await uploadLark(artifactPath(app, a));
        if (!("image" in c)) continue;
        key = String(c.image);
        uploaded.set(cacheKey, key);
      }
      out.push({ key, alt: a.caption || a.name });
    } catch (e) {
      console.warn(`[omem] 通知卡片的截图 ${a.id} 没传上飞书：${(e as Error).message}`);
    }
  }
  return out;
}
const imageBlocks = (images: CardImage[]) => images.flatMap((i) => [{ image: i.key, alt: i.alt }, ...(i.alt ? [{ note: i.alt }] : [])]);

/**
 * A notification a run sent cites what that run read: a citation with no address outside omem (a
 * working file, a run's notes) opens as a read-only share of the cited part (channels/citations.ts),
 * instead of being left as its bare label.
 */
const cite = (n: Pick<Notification, "runId">) => (n.runId ? { runId: n.runId } : {});

export function notificationCard(app: App, n: Notification, images: CardImage[] = []) {
  if (n.digest) return itemDigestCard(app, n);
  if (n.entity === "item" && n.entityId) return itemNotificationCard(app, n, images);
  // 有人找你: its button opens the message itself in Feishu, then what the assistant looked up (mention-card.ts).
  const mention = mentionNotificationCard(app, n, imageBlocks(images));
  if (mention) return mention;
  const buttons = linkButton(app, n.link);
  return buildCard({
    title: n.title,
    ...(n.tone ? { color: n.tone === "warning" ? "orange" : "green" } : {}),
    blocks: [
      { markdown: resolveCitationsSync(app, n.body, cite(n)) || " " },
      ...imageBlocks(images),
      ...(buttons.length ? [{ buttons }] : []),
    ],
  });
}

/** Paragraphs of a markdown body; a code block with blank lines in it stays one paragraph. */
function paragraphs(markdown: string): string[] {
  const out: string[] = [];
  for (const p of markdown.trim().split(/\n\s*\n/)) {
    const open = out.length && ((out.at(-1)!.match(/```/g) ?? []).length % 2 === 1);
    if (open) out[out.length - 1] += `\n\n${p}`;
    else if (p.trim()) out.push(p);
  }
  return out;
}

/** Shown open on a progress card; what a stage said past this goes into a closed fold, never cut. */
const FLOW_OPEN = 900;

/**
 * An item's flow progress (loops/flows/store.ts progress): what happened in bold, what the stage said (the
 * long part folded), then where the flow stands and what comes next, always open. Its only button
 * opens the flow page: 已处理 / 忽略 would close or drop the whole item, not answer this card.
 */
export function flowProgressCard(app: App, n: Notification, images: CardImage[] = []) {
  const ps = paragraphs(resolveCitationsSync(app, n.body, cite(n)));
  const tailAt = ps.findIndex((p, i) => i > 0 && p.startsWith(PROGRESS_TAIL[0]));
  const head = ps[0] ?? n.title, middle = ps.slice(1, tailAt < 0 ? undefined : tailAt), tail = tailAt < 0 ? [] : ps.slice(tailAt);
  const open: string[] = [], folded: string[] = [];
  for (const p of middle) (!folded.length && open.join("\n\n").length + p.length <= FLOW_OPEN ? open : folded).push(p);
  // Nothing fits: the first paragraph still shows, cut at a line, and the whole goes into the fold.
  const cut = !open.length && folded.length > 0;
  if (cut) open.push(folded[0].split("\n").reduce((a, l) => a.length + l.length > FLOW_OPEN ? a : a ? `${a}\n${l}` : l, "") || folded[0].slice(0, FLOW_OPEN) + "…");
  return buildCard({
    title: n.title,
    color: n.tone === "warning" ? "orange" : n.tone === "done" ? "green" : "blue",
    blocks: [
      { markdown: [head, ...open].join("\n\n") },
      ...(folded.length ? [{ fold: { title: cut ? "展开全文" : "更多情况", markdown: folded.join("\n\n") } }] : []),
      ...imageBlocks(images),
      ...(tail.length ? [{ markdown: tail.join("\n\n") }] : []),
      ...((b) => b.length ? [{ buttons: b.map((x) => ({ ...x, style: "primary" as const })) }] : [])(linkButton(app, n.link, "打开流程页")),
    ],
  });
}

export { refName } from "./work/evidence.ts";

const CITED = /\[([^\]\n]*)\]\(((?:src|mem|msg):[^)\s]+)\)|(?<![\w/:.#(\[-])((?:src|mem|msg):[A-Za-z0-9_-]{6,}(?:#L\d+(?:-L?\d+)?)?)/g;
/** A label that says nothing about what is cited: empty, a number, a footnote mark. */
const BARE_LABEL = /^\s*[(（[]?\s*\d{0,3}\s*[)）\]]?\s*$/;

/**
 * A notice's text with its citations named for the reader: numbers (`[1](src:…)`) and bare references
 * become who said it where or which document (refName); the long quote an older notice pasted after
 * one (`原话：[1](src:…) 「…」`) goes, since the link opens the original. Citations outside the
 * notice's own evidence keep their words without a link (they may be old history of the item).
 */
export function namedCitations(app: App, n: Pick<Notification, "sourceRefs" | "userId">, text: string): string {
  const own = new Set(n.sourceRefs ?? []);
  return text
    .replace(/原话[:：]\s*(\[[^\]\n]*\]\((?:src|mem|msg):[^)\s]+\))\s*「[^」\n]*」/g, "$1")
    .replace(/原话[:：]\s*/g, "")
    .replace(/(\]\((?:src|mem|msg):[^)\s]+\))\s*「[^」\n]{30,}」/g, "$1")
    .replace(CITED, (all, label: string | undefined, ref: string | undefined, bare: string | undefined) => {
      const r = (ref ?? bare)!;
      if (own.size && !own.has(r) && !own.has(r.replace(/#.*$/, ""))) return label && !BARE_LABEL.test(label) ? label : "";
      const name = refName(app, r, n.userId);
      if (!name) return label && !BARE_LABEL.test(label) ? label : "原文";
      const words = label && !BARE_LABEL.test(label) ? label : name;
      return `[${words.replace(/[[\]]/g, " ")}](${r})`;
    });
}

const NEED_TAG: Record<NotifyNeed, { text: string; tone: "warning" | "success" | "neutral" | "info" }> = {
  decide: { text: "要你定", tone: "warning" },
  act: { text: "要你做", tone: "warning" },
  result: { text: "办好了", tone: "success" },
  fyi: { text: "知会", tone: "neutral" },
};

/** Shown open on a notice card (about a phone screen with the rest); what is past it goes into a fold. */
const NOTICE_OPEN = 420;
/** What the assistant did, open up to this long; longer is folded. */
const DID_OPEN = 160;

/** A light grey block with an icon and a bold heading: what is asked of the owner (as lark-ui.ts draws a callout). */
function askBlock(text: string, tone: "warning" | "info", head = "要你做"): CardBlock {
  return {
    element: {
      tag: "interactive_container", behaviors: [], width: "fill", height: "auto", corner_radius: "8px", has_border: false,
      background_style: "grey-50", padding: "10px 12px 10px 12px", vertical_spacing: "4px", margin: "4px 0px 0px 0px",
      elements: [
        { tag: "markdown", content: `**${head}**`, icon: { tag: "standard_icon", token: tone === "warning" ? "warning_filled" : "info_filled", color: tone === "warning" ? "orange" : "blue" } },
        { tag: "markdown", content: text },
      ],
    },
  };
}

/** The message the notice is about, opened in its chat (the first chat line it cites). */
function originUrl(app: App, n: Notification): string | null {
  for (const ref of n.sourceRefs ?? []) {
    if (!/^src:/.test(ref) || !/#L\d+/.test(ref) || !refName(app, ref, n.userId)) continue;
    const url = citationUrl(app, ref);
    if (url && /applink\.feishu\.cn\/client\/chat\/open/.test(url)) return url;
  }
  return null;
}

/** Notice cards answered on Feishu: what was chosen, shown in place of the buttons. */
export type NoticeAnswered = { by?: string; said: string };

/**
 * An item notice (docs/v2/context/item-maintenance.md “事项通知”), in sections: the conclusion as the title and
 * its state as a tag; 要你做 with the next steps as buttons (decide / act); the text with its citations
 * named after the sentences they support; what the assistant already did (short, or folded); a line
 * of links (the message itself, the item, what the assistant looked up); and a feedback list instead of
 * 已处理 / 忽略. A notice from before (no `need`) is drawn the same way, its numbered citations named.
 */
export function itemNotificationCard(app: App, n: Notification, images: CardImage[] = [], answered?: NoticeAnswered) {
  if (n.view === "flow") return flowProgressCard(app, n, images);
  if (n.view === "long-task") return longTaskCard(app, n);
  // A URL is a link once on the card: repeated, it keeps its words without the link.
  const urls = new Set<string>();
  const uniqueLinks = (markdown: string) => markdown.replace(/\[([^\]]*)\]\((https?:\/\/[^)]+)\)/g, (link, label: string, url: string) => {
    if (urls.has(url)) return label;
    urls.add(url);
    return link;
  });
  const resolve = (md: string) => uniqueLinks(resolveCitationsSync(app, namedCitations(app, n, md), { ...cite(n), named: true }));
  const need = n.need;
  const blocks: CardBlock[] = [];
  // 要你做, and the steps that answer it.
  if ((need === "decide" || need === "act") && n.ask) {
    blocks.push(askBlock(cardText(n.ask), "warning", need === "decide" ? "要你定" : "要你做"));
    if (!answered && n.options?.length) blocks.push({ buttons: n.options.map((o, i) => ({ text: o.label, value: `item:opt:${i}`, style: i === 0 ? "primary" as const : "default" as const })) });
  }
  // The text: what fits a phone screen open, the rest folded, never cut.
  const ps = paragraphs(resolve(n.body));
  const open: string[] = [], folded: string[] = [];
  for (const p of ps) (!folded.length && (open.length === 0 || open.join("\n\n").length + p.length <= NOTICE_OPEN) ? open : folded).push(p);
  if (open.length) blocks.push({ markdown: open.join("\n\n") });
  if (folded.length) blocks.push({ fold: { title: "更多情况", markdown: folded.join("\n\n") } });
  if (n.did) {
    const did = resolve(n.did);
    blocks.push(did.length <= DID_OPEN ? { markdown: `**助手已经做了**　${did}` } : { fold: { title: "助手已经做了", markdown: did } });
  }
  blocks.push(...imageBlocks(images));
  // Where to look: the message itself, the item, what the assistant looked up; and evidence the text
  // did not cite where it says so (an older notice kept it apart), by name. Each URL once.
  const links: { text: string; url: string }[] = [];
  const add = (text: string, url: string | null | undefined) => {
    if (!url || urls.has(url) || links.length >= 6) return;
    urls.add(url);
    links.push({ text, url });
  };
  add("打开原消息", originUrl(app, n));
  const opened = [...urls].map((u) => u.replace(/&position=\d+$/, ""));
  for (const ref of n.sourceRefs ?? []) {
    if (!/^(src|msg):/.test(ref)) continue;
    const url = citationUrl(app, ref);
    if (url && !opened.includes(url.replace(/&position=\d+$/, ""))) {
      const name = refName(app, ref, n.userId);
      if (name) add(name, url);
    }
  }
  // The notice's own link first (a flow page, a document) unless it is the item or the run, added below.
  for (const b of linkButton(app, n.link)) if (!/^#\/(?:items|work)\/[^/?#]+$|^#\/runs\//.test(n.link ?? "")) add(b.text, b.url);
  for (const b of linkButton(app, `#/items/${n.entityId}`)) add("打开事项", b.url);
  if (n.runId) for (const b of linkButton(app, `#/runs/${n.runId}`)) add("看助手查到的", b.url);
  if (links.length) blocks.push({ element: { tag: "markdown", content: links.map((l) => `[${cardText(l.text).replace(/[[\]]/g, " ")} →](${l.url})`).join("　　"), text_size: "notation" } });
  if (answered) blocks.push({ note: cardText(`${answered.by ? `${answered.by}　` : ""}${answered.said}`) });
  else {
    // Feedback on the notice; settling the item only where the notice is a nudge to finish it.
    const settles = !n.plain && need !== "fyi";
    const options = FEEDBACK.filter((f) => f.plain || settles).map((f) => ({ text: f.text, value: f.value }));
    const own = need === "decide" || need === "act";
    blocks.push({ form: { name: "notice", fields: [
      { type: "select", name: "feedback", placeholder: "这条提醒怎么样", options },
      ...(own ? [{ type: "input" as const, name: "text", placeholder: "也可以写你要助手接着做的" }] : []),
    ], submit: "提交" } });
  }
  return buildCard({
    title: n.title,
    ...(need ? { tag: answered ? { text: "已处理", tone: "neutral" as const } : NEED_TAG[need] } : { color: "blue" }),
    summary: truncate(need === "decide" || need === "act" ? `${NEED_TAG[need].text}：${n.ask ?? n.title}` : n.title, 60),
    blocks,
  });
}
