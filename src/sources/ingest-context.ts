import type { App } from "../core/app.ts";
import { one } from "../core/db.ts";
import { OWNER } from "../core/users.ts";
import { truncate } from "../core/util.ts";
import { chatOpenItems, chatProfile, lastFindings, speakerProfiles, speakersOf, type ProfileFact } from "./profiles.ts";
import { itemsFollowing } from "../flows/follow.ts";

/**
 * What 整理 is given about a chat besides its new lines (docs/v2/source-findings.md): the chat's
 * profile, the profiles of who wrote in this batch, the open items the chat is tied to and the last
 * findings of the chat, each as the run's person may see them in the run's spaces; for a document or a
 * meeting record, the items whose follow-up reads it (flows/follow.ts itemsFollowing: the follow-up
 * takes 整理's findings for what 整理 read, so it must know the item to name it). Each part is capped
 * and left out when empty; the whole is capped too, so a busy space does not crowd out the task.
 */

const LIMITS = { chatFacts: 12, people: 8, personFacts: 4, items: 10, findings: 10, perChat: 3500, total: 9000 };

const factLine = (f: ProfileFact) => `${f.id} [${f.aspect}${f.topic ? `：${truncate(f.topic, 30)}` : ""}] ${truncate(f.text, 120)} ${f.refs.slice(0, 2).join(" ")}`;

function chatContext(app: App, sourceId: string, chat: string, from: number, userId: string, scope: string[] | null): string {
  const parts: string[] = [];
  const profile = chatProfile(app, chat, userId, scope);
  if (profile.facts.length) parts.push(`群画像：\n${profile.facts.slice(0, LIMITS.chatFacts).map((f) => `- ${factLine(f)}`).join("\n")}`);
  const people = speakerProfiles(app, speakersOf(app, sourceId, from), userId, scope).slice(0, LIMITS.people);
  if (people.length) parts.push(`这批发言人的画像：\n${people.map((p) => `- ${p.name ?? p.id}（${p.id}）\n${p.facts.slice(0, LIMITS.personFacts).map((f) => `  - ${factLine(f)}`).join("\n")}`).join("\n")}`);
  const items = [...new Map([...chatOpenItems(app, chat, userId), ...itemsFollowing(app, sourceId, userId)].map((i) => [i.id, i])).values()].slice(0, LIMITS.items);
  if (items.length) parts.push(`这个群已关联的开着的事项：\n${items.map((i) => `- ${i.id}「${truncate(i.title, 60)}」`).join("\n")}`);
  const findings = lastFindings(app, { chat }, userId, LIMITS.findings, scope);
  if (findings.length) parts.push(`这个群最近的整理结果（新的在前）：\n${findings.map((f) => `- ${f.id} [${f.kind}] ${truncate(f.summary, 120)}${f.itemId ? `（事项 ${f.itemId}）` : ""}${f.topic ? `（话题「${truncate(f.topic, 30)}」）` : ""} ${f.refs.slice(0, 2).join(" ")}`).join("\n")}`);
  if (!parts.length) return "";
  return truncate(parts.join("\n"), LIMITS.perChat);
}

/** The block for an ingest task, or "" when no chat in it has anything on record yet. */
export function ingestChatContext(app: App, sourceIds: string[], starts: Record<string, number | undefined>, opts: { userId?: string | null; scope: string[] | null }): string {
  const userId = opts.userId ?? OWNER;
  const blocks: string[] = [];
  let used = 0;
  for (const id of sourceIds) {
    const s = one<{ uri: string; kind: string; title: string; deleted_at: string | null }>(app.db, "select uri, kind, title, deleted_at from sources where id = ?", id);
    if (!s || s.deleted_at) continue;
    const chat = s.kind === "chat" ? /^lark:(oc_[\w-]+)/.exec(s.uri)?.[1] : undefined;
    const followed = chat || s.kind === "chat" ? [] : itemsFollowing(app, id, userId).slice(0, LIMITS.items);
    const text = chat ? chatContext(app, id, chat, starts[id] ?? 1, userId, opts.scope)
      : followed.length ? `正在跟进这份原件的事项（新内容对上其中一件就带它的 item_id）：\n${followed.map((i) => `- ${i.id}「${truncate(i.title, 60)}」`).join("\n")}` : "";
    if (!text) continue;
    if (used + text.length > LIMITS.total) {
      blocks.push(`（还有群的背景没有列出，需要时用 read_profile / read_findings 读）`);
      break;
    }
    used += text.length;
    blocks.push(`### 原件 ${id}「${truncate(s.title, 40)}」\n${text}`);
  }
  return blocks.length ? `\n\n## 群的背景与在跟的事项（宿主按已有的整理结果、画像和事项列出，供判断这批材料；有疑问用 read_source 回原件）\n${blocks.join("\n\n")}` : "";
}
