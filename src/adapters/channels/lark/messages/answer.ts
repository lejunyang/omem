import type { App } from "../../../../core/app.ts";
import { larkCardMarkdown } from "../cards/lark-markdown.ts";
import { answerDocument } from "../docs/answer-document.ts";
import { auditRefused, pastAudit } from "./audit.ts";
import { buildCard, larkClient, larkErrorText, replyTargetGone, sendLark, updateLarkCard, type CardButton, type Target } from "./lark-send.ts";

// Leave room under 30 KB for escaping, mentions and Feishu's own formatting.
const CARD_BYTES = 28_000;
const TEXT_BYTES = 120_000;

function tooManyTables(markdown: string) {
  let fence = "", tables = 0;
  for (const line of markdown.split("\n")) {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (mark?.startsWith(fence) && line.trim() === mark) fence = "";
    } else if (mark) fence = mark;
    else if (line.includes("|") && line.trim().replace(/^\||\|$/g, "").split("|").every(c => /^:?-+:?$/.test(c.trim())) && ++tables > 4) return true;
  }
  return false;
}

function rejectedCard(e: unknown) {
  const error = larkErrorText(e);
  return /\b230025\b|card table number over limit|element exceeds the limit/i.test(error) ||
    (/\b230099\b/.test(error) && !/card action is lock/i.test(error));
}

/** What an answer's card carries besides its text. `posted` hears which message it is and the text in it; an answer sent as a file or as text has no card. */
export type AnswerExtras = { buttons?: CardButton[]; posted: (messageId: string, markdown: string) => unknown };

export function cardFor(markdown: string, note?: string, buttons?: CardButton[]) {
  return buildCard({ blocks: [{ markdown }, ...(buttons ? [{ buttons }] : []), ...(note ? [{ note }] : [])] });
}

// The answer itself has already arrived. A failed status update must not resend the file or text.
async function closeCard(id: string, status: string, note?: string, at = "") {
  try {
    await updateLarkCard(id, cardFor(at + status, note));
  } catch (e) {
    if (replyTargetGone(e)) return;
    await updateLarkCard(id, cardFor(status)).catch(() => console.warn("[omem] 回答已送达，飞书进度卡未能更新"));
  }
}

async function post(to: Target, cardId: string | null, markdown: string, note?: string, buttons?: CardButton[]) {
  if (cardId) {
    try {
      await updateLarkCard(cardId, cardFor(markdown, note, buttons));
      return cardId;
    } catch (e) {
      if (rejectedCard(e) || auditRefused(e)) throw e;
      // The original message may have been recalled. Reply at the original address.
      if (replyTargetGone(e)) cardId = null;
    }
  }
  const sent = await (buttons ? sendLark({ ...to, purpose: "answer" }, { card: cardFor(markdown, note, buttons) }) : sendLark(to, { markdown, note }));
  if (cardId) await closeCard(cardId, "完整回答已另发。", note);
  return sent.messageId;
}

async function upload(markdown: string, name: string): Promise<string | undefined> {
  const file = Buffer.from(markdown);
  if (file.length > 30 * 1024 * 1024) return;
  const response = await larkClient().im.file.create({ data: { file_type: "stream", file_name: name, file } });
  return response?.file_key ?? response?.data?.file_key;
}

// Count escaped UTF-8 bytes, splitting only between code points. Use one UUID per part
// so an ambiguous network failure doesn't cause the earlier parts to be posted again.
function* textParts(text: string) {
  let part = "", size = 0;
  for (const c of text) {
    const bytes = c.charCodeAt(0) < 32 || c === '"' || c === "\\" ? 6 : Buffer.byteLength(c);
    if (size + bytes > TEXT_BYTES) {
      yield part;
      part = "";
      size = 0;
    }
    part += c;
    size += bytes;
  }
  if (part) yield part;
}

async function sendText(to: Target, text: string) {
  let first = "", index = 0;
  for (const part of textParts(text)) {
    const uuid = to.uuid && `${to.uuid}-text-${index++}`;
    const sent = await sendLark({ ...to, uuid }, { text: part });
    first ||= sent.messageId;
  }
  return first;
}

/** Only final conversation answers use this path. Interactive cards and tool sends keep their own contracts. */
export function deliverAnswer(app: App, to: Target, cardId: string | null, answer: string, note?: string, extras?: AnswerExtras) {
  return pastAudit(app, to, answer || "（没有回答）", (markdown, stage) =>
    deliver(app, stage && to.uuid ? { ...to, uuid: `${to.uuid}-${stage}` } : to, cardId, markdown, note, extras));
}

async function deliver(app: App, to: Target, cardId: string | null, markdown: string, note?: string, extras?: AnswerExtras) {
  const show = async (body: string) => {
    const id = await post(to, cardId, body, note, extras?.buttons);
    await extras?.posted(id, body);
    return id;
  };
  const bytes = Buffer.byteLength(markdown);
  if (markdown.length <= 20_000 && bytes <= CARD_BYTES && !tooManyTables(markdown)
    && Buffer.byteLength(JSON.stringify(larkCardMarkdown(cardFor(markdown, note, extras?.buttons)))) <= CARD_BYTES) {
    try {
      return await show(markdown);
    } catch (e) {
      if (!rejectedCard(e)) throw e;
    }
  }

  const url = to.runId && to.chatId && await answerDocument(app, to.runId, to.chatId, markdown);
  const at = markdown.match(/^<at\b[^>]+><\/at>\s*/)?.[0] ?? "";
  if (url) {
    const link = `${at}[打开完整回答](${url})`;
    try {
      return await show(link);
    } catch (e) {
      if (!rejectedCard(e)) throw e;
      const id = await sendText(to, url);
      if (cardId) await closeCard(cardId, "已发送完整回答的文档链接。");
      return id;
    }
  }

  const file = await upload(markdown, `omem-${to.runId ?? "answer"}.md`).catch(() => undefined);
  let id: string | undefined;
  if (file) {
    try {
      id = (await sendLark({ ...to, uuid: to.uuid && `${to.uuid}-file` }, { file })).messageId;
    } catch (e) {
      // Retry an uncertain send with the same UUID. Only a definitive refusal warrants a second format.
      if (!/\b(230025|230027|230011|230001|99991672)\b/.test(larkErrorText(e))) throw e;
    }
  }
  const sent = id || await sendText(to, markdown);
  if (cardId) {
    const status = id ? "完整回答已作为 Markdown 文件发送。" : "完整回答已另发为文字消息。";
    await closeCard(cardId, status, note, at);
  }
  return sent;
}
