import { planText } from "../../../../kernel/asks/actions/plan.ts";
import { seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { one } from "../../../../core/db.ts";
import { truncate, webLink } from "../../../../core/util.ts";
import type { Notification, NotifyNeed } from "../../../../kernel/asks/notify.ts";
import { resolveCitationsSync } from "../../../../kernel/channels/common.ts";
import { chatLink, citationUrl } from "../../../../kernel/channels/citations.ts";
import { extensions } from "../../../../kernel/modules/extension-points.ts";
import { artifactPath, artifactsByIds } from "../../../../kernel/agent/run/artifacts.ts";
import { namedCitations, paragraphs, refName, splitFlowProgress, type NoticeAnswered } from "../../../../context/items/item-notification.ts";
import { FEEDBACK } from "../../../../context/items/notice.ts";
import { mentionNotificationCard } from "../../../../loops/mentions/mention-card.ts";
import { currentBot } from "../bot-context.ts";
import { buildCard, cardText, uploadLark, type CardBlock, type CardButton } from "../messages/lark-send.ts";
import type { BrowserPrompt } from "../../../../kernel/agent/credentials/browser/challenge.ts";

export { prepareMentionOrigin } from "../../../../loops/mentions/mention-card.ts";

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
export async function itemDigestCard(app: App, n: Notification) {
  const title = async (id: string) => {
    const t = (await one<{ title: string }>(app.db, "select title from items where id = ?", id))?.title ?? id;
    return t.length > 14 ? t.slice(0, 13) + "…" : t;
  };
  const MAX = 8;
  const reopen: CardButton[] = await seqMap((n.digest?.closed ?? []).slice(0, MAX), async (id) => ({ text: `恢复 · ${await title(id)}`, value: `item:reopen:${id}` }));
  const keep: CardButton[] = await seqMap((n.digest?.soon ?? []).slice(0, MAX), async (id) => ({ text: `保留 · ${await title(id)}`, value: `item:keep:${id}` }));
  const more = (n.digest?.closed.length ?? 0) + (n.digest?.soon.length ?? 0) - reopen.length - keep.length;
  // Candidates the assistant made on its own (items/auto.ts): one row each, 留下 or 不要.
  const candidates = await seqMap((n.digest?.candidates ?? []).slice(0, 6), async (id) => [
    { text: `留下 · ${await title(id)}`, value: `item:take:${id}`, style: "primary" as const },
    { text: "不要", value: `item:drop:${id}` },
  ] as CardButton[]);
  // Nightly replay's suggestions (agents/replay.ts): adopt or ignore each one.
  const effect = async (id: string) => {
    const e = await one<{ effect: string; target_id: string | null }>(app.db, "select effect, target_id from replay_effects where id = ?", id);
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
      ...await seqMap(effects, async (id) => ({ buttons: await effect(id) })),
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
  for (const a of await artifactsByIds(app, n.images ?? [])) {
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

export async function notificationCard(app: App, n: Notification, images: CardImage[] = [], prompt?: BrowserPrompt) {
  if (prompt && n.browserLogin) {
    const minutes = Math.max(1, Math.ceil((prompt.until - Date.now()) / 60_000));
    const card = buildCard({ title: n.title, blocks: [
      { markdown: cardText(n.body) },
      { note: prompt.url ? `请在 ${minutes} 分钟内完成官方登录。登录会保存到你的凭据，助手会自动继续。` : "同意后，助手会接着做刚才的事。" },
      { buttons: [
        { text: prompt.url ? "同意并登录" : "同意并继续", value: "browser-allow", style: "primary", openOnCallback: prompt.url },
        { text: "拒绝", value: "browser-deny" },
      ] },
    ] });
    return { ...card, config: { ...card.config as object, enable_forward: false } };
  }
  if (n.digest) return itemDigestCard(app, n);
  if (n.entity === "item" && n.entityId) return itemNotificationCard(app, n, images);
  // 有人找你: its button opens the message itself in Feishu, then what the assistant looked up (mention-card.ts).
  const mention = await mentionNotificationCard(app, n, imageBlocks(images));
  if (mention) return mention;
  // A login card without a live link: the button gets one onto this card (bot/actions/kernel.ts).
  const buttons: CardButton[] = n.loginKind ? [{ text: "获取登录链接", value: "credential-login", style: "primary" }] : linkButton(app, n.link, n.linkText);
  return buildCard({
    title: n.title,
    ...(n.tone ? { color: n.tone === "warning" ? "orange" : "green" } : {}),
    blocks: [
      { markdown: await resolveCitationsSync(app, n.body, cite(n)) || " " },
      ...imageBlocks(images),
      ...(buttons.length ? [{ buttons }] : []),
    ],
  });
}

/**
 * An item's flow progress (loops/flows/store.ts progress): what happened in bold, what the stage said (the
 * long part folded), then where the flow stands and what comes next, always open. Its only button
 * opens the flow page: 已处理 / 忽略 would close or drop the whole item, not answer this card.
 */
export async function flowProgressCard(app: App, n: Notification, images: CardImage[] = []) {
  const { head, open, folded, tail, cut } = splitFlowProgress(await resolveCitationsSync(app, n.body, cite(n)), n.title);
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
async function originUrl(app: App, n: Notification): Promise<string | null> {
  for (const ref of n.sourceRefs ?? []) {
    if (!/^src:/.test(ref) || !/#L\d+/.test(ref) || !await refName(app, ref, n.userId)) continue;
    const url = await citationUrl(app, ref);
    if (url && /applink\.feishu\.cn\/client\/chat\/open/.test(url)) return url;
  }
  return null;
}

/**
 * An item notice (docs/v2/context/item-maintenance.md “事项通知”), in sections: the conclusion as the title and
 * its state as a tag; 要你做 with the next steps as buttons (decide / act); the text with its citations
 * named after the sentences they support; what the assistant already did (short, or folded); a line
 * of links (the message itself, the item, what the assistant looked up); and a feedback list instead of
 * 已处理 / 忽略. A notice from before (no `need`) is drawn the same way, its numbered citations named.
 */
export async function itemNotificationCard(app: App, n: Notification, images: CardImage[] = [], answered?: NoticeAnswered) {
  if (n.view === "flow") return flowProgressCard(app, n, images);
  if (n.view === "long-task") return await extensions("longTaskCards")[0]?.notice(app, n) ?? {};
  // A URL is a link once on the card: repeated, it keeps its words without the link.
  const urls = new Set<string>();
  const uniqueLinks = (markdown: string) => markdown.replace(/\[([^\]]*)\]\((https?:\/\/[^)]+)\)/g, (link, label: string, url: string) => {
    if (urls.has(url)) return label;
    urls.add(url);
    return link;
  });
  const resolve = async (md: string) => uniqueLinks(await resolveCitationsSync(app, await namedCitations(app, n, md), { ...cite(n), named: true }));
  const need = n.need;
  const blocks: CardBlock[] = [];
  // 要你做, and the steps that answer it.
  if ((need === "decide" || need === "act") && n.ask) {
    blocks.push(askBlock(cardText(n.ask), "warning", need === "decide" ? "要你定" : "要你做"));
    if (!answered && n.options?.some(o => o.send || o.plan)) {
      for (const [i, o] of n.options.entries()) {
        if (o.plan) blocks.push({ markdown: `**${cardText(o.label)}**\n${planText(o.plan)}` });
        const plan = o.send, who = plan?.invite;
        if (plan) {
          const join = !who ? "机器人已在群里" : who.mode === "ask" ? `先请${who.name}同意用自己的身份邀请主机器人`
            : `用${who.name}的身份邀请机器人`;
          const people = plan.mentions.map(m => "@" + m.name).join("　");
          blocks.push({ markdown: `**发到「[${cardText(plan.name)}](${chatLink(plan.chat)})」**${who?.external ? "（可能有外部成员）" : ""}\n${cardText(join)}，由机器人发送。${people ? "\n提醒 " + cardText(people) : ""}` });
          blocks.push({ markdown: cardText(plan.text) });
        }
        blocks.push({ buttons: [{ text: o.plan ? `确认 · ${truncate(o.label, 16)}` : plan ? !who ? "确认发送" : who.mode === "ask" ? "请成员代拉后发送" : "确认邀请并发送" : o.label,
          value: `item:opt:${i}:${n.id}`, style: i === 0 ? "primary" : "default" }] });
      }
    } else if (!answered && n.options?.length) blocks.push({ buttons: n.options.map((o, i) => ({ text: o.label, value: `item:opt:${i}`, style: i === 0 ? "primary" as const : "default" as const })) });
  }
  // The text: what fits a phone screen open, the rest folded, never cut.
  const ps = paragraphs(await resolve(n.body));
  const open: string[] = [], folded: string[] = [];
  for (const p of ps) (!folded.length && (open.length === 0 || open.join("\n\n").length + p.length <= NOTICE_OPEN) ? open : folded).push(p);
  if (open.length) blocks.push({ markdown: open.join("\n\n") });
  if (folded.length) blocks.push({ fold: { title: "更多情况", markdown: folded.join("\n\n") } });
  if (n.did) {
    const did = await resolve(n.did);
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
  add("打开原消息", await originUrl(app, n));
  const opened = [...urls].map((u) => u.replace(/&position=\d+$/, ""));
  for (const ref of n.sourceRefs ?? []) {
    if (!/^(src|msg):/.test(ref)) continue;
    const url = await citationUrl(app, ref);
    if (url && !opened.includes(url.replace(/&position=\d+$/, ""))) {
      const name = await refName(app, ref, n.userId);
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
