import { seqFilter, seqFlatMap, seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { nameForOthers } from "../../../core/users.ts";
import { truncate } from "../../../core/util.ts";
import { classify } from "../../../kernel/modules/context-classes.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { extensions } from "../../../kernel/modules/extension-points.ts";
import { itemAccess } from "../../items/access.ts";
import { getItem } from "../../items/store.ts";
import type { Reading } from "../jobs/ingest-follow.ts";
import type { IngestInput } from "../jobs/ingest-schedule.ts";
import { batchPeople, chatOpenItems, chatProfile, lastFindings, mistakeLine, profileMistakes, type ProfileFact } from "../profiles.ts";
import { getSource } from "../store.ts";
import { chatIdOf } from "./chat-brief.ts";
import { activeReadingPace } from "./reading-pace.ts";
import { itemsFollowing } from "../../../loops/flows/follow/index.ts";

/**
 * What 整理 is given about a chat besides its new lines (docs/v2/context/source-findings.md): the chat's
 * profile and what it still lacks (purpose, kind), the people of this batch with the subject to write
 * them under (those with no profile yet too), what was once written wrong about the chat or them, the
 * open items the chat is tied to and the last findings of the chat, each as the run's person may see
 * them in the run's spaces; for a document or a
 * meeting record, the items whose follow-up reads it (loops/flows/follow/index.ts itemsFollowing: the follow-up
 * takes 整理's findings for what 整理 read, so it must know the item to name it). Each part is capped
 * and left out when empty; the whole is capped too, so a busy space does not crowd out the task.
 */

const LIMITS = { chatFacts: 12, people: 8, personFacts: 4, mistakes: 3, items: 10, findings: 10, perChat: 3500, total: 9000 };
const GAP_WORDS: Record<string, string> = { purpose: "用途（purpose）", kind: "类型（kind）" };

const factLine = (f: ProfileFact) => `${f.id} [${f.aspect}${f.topic ? `：${truncate(f.topic, 30)}` : ""}] ${truncate(f.text, 120)}${f.itemId ? `（事项 ${f.itemId}）` : ""} ${f.refs.slice(0, 2).join(" ")}`;

/** 轻判按类别汇集整批背景，方便方案优先保留每个群的画像和发言人。 */
export async function ingestPrecheckContext(app: App, reading: Reading[], opts: {
  userId: string; scope: string[] | null; readingTiers?: IngestInput["readingTiers"]; copyLines?: IngestInput["copyLines"];
}) {
  const { userId, scope, readingTiers, copyLines } = opts;
  const chat: string[] = [], people = [`本人是${await nameForOthers(app, userId)}`], items: string[] = [], findings: string[] = [], pace: string[] = [];
  for (const { sourceId, from, to } of reading) {
    const source = await getSource(app, sourceId);
    const title = `「${truncate(source.title, 40)}」`;
    const choice = readingTiers?.[sourceId];
    if (choice) {
      const condition = choice.condition ?? (source.kind === "chat" && (await activeReadingPace(app, sourceId))?.condition);
      pace.push(`${title}档位 ${choice.tier}（${choice.reason}）${condition ? `，临时条件「${condition}」` : ""}`);
    }
    const id = chatIdOf(source);
    if (!id) continue;
    if (contextActive("people")) {
      const profile = (await chatProfile(app, id, userId, scope)).facts.filter(f => f.aspect === "kind" || f.aspect === "purpose");
      if (profile.length) chat.push(`${title}群画像 ${profile.map(f => truncate(f.text, 120)).join("，")}`);
      const speakers = await batchPeople(app, sourceId, from, { userId, scope, speakers: { to, lines: copyLines?.[sourceId] } }, LIMITS.people);
      if (speakers.length) people.push(`${title}发言人 ${speakers.map(p =>
        [p.name ?? p.id, ...p.facts.slice(0, 2).map(f => truncate(f.text, 100))].join(" ")).join("、")}`);
    }
    if (contextActive("items")) {
      const linked = [...await chatOpenItems(app, id, userId), ...await seqFlatMap(extensions("ingestItemsFollowing"), async f => await f(app, sourceId, userId))];
      const open = await seqFilter(await seqMap([...new Set(linked.map(i => i.id))], key => getItem(app, key)), async i => !classify("items", i).length && (!scope || scope.includes(i.spaceId)) && await itemAccess(app, userId, i, "read"));
      if (open.length) items.push(`${title}未结事项\n${open.slice(0, LIMITS.items).map(i =>
        `- ${truncate(i.title, 60)}（${i.status}${i.waitingOn ? `，等${i.waitingOn}` : ""}）${truncate(i.detail, 100)}`).join("\n")}`);
    }
    const recent = await lastFindings(app, { chat: id }, userId, 5, scope);
    if (recent.length) findings.push(`${title}最近的整理结果\n${recent.map(f => `- ${truncate(f.summary, 120)}`).join("\n")}`);
  }
  return { chat: chat.join("\n"), people: people.join("\n"), items: items.join("\n"), findings: findings.join("\n"), pace: pace.join("\n") };
}

async function chatContext(app: App, sourceId: string, chat: string, from: number, userId: string, scope: string[] | null): Promise<string> {
  const parts: string[] = [];
  const profile = await chatProfile(app, chat, userId, scope);
  if (profile.facts.length) parts.push(`群画像：\n${profile.facts.slice(0, LIMITS.chatFacts).map((f) => `- ${factLine(f)}`).join("\n")}`);
  const gaps = ["purpose", "kind"].filter((a) => !profile.facts.some((f) => f.aspect === a));
  if (gaps.length) parts.push(`这个群还没有${gaps.map((a) => GAP_WORDS[a]).join("和")}：这批看得出就用 update_profile 补上（subject chat:${chat}）。`);
  const people = await batchPeople(app, sourceId, from, { userId, scope }, LIMITS.people);
  if (people.length) parts.push(`这批里的人（update_profile 的 subject 照抄，record_findings 的 people 用 open_id；还没有画像的也列出）：\n${people.map((p) => {
    const head = `- ${p.name ?? p.id} ${p.subject}（${p.subject !== `person:${p.id}` ? `open_id ${p.id}，` : ""}发言 ${p.said} 条${p.mentioned ? `，被 @ ${p.mentioned} 次` : ""}）`;
    return p.facts.length ? `${head}\n${p.facts.slice(0, LIMITS.personFacts).map((f) => `  - ${factLine(f)}`).join("\n")}` : `${head}：还没有画像`;
  }).join("\n")}`);
  const names = new Map(people.map((p) => [p.subject, p.name]));
  const mistakes = await profileMistakes(app, [`chat:${chat}`, ...people.map((p) => p.subject)], userId, scope, LIMITS.mistakes);
  if (mistakes.length) parts.push(`以前记错过的（别再这样记）：\n${mistakes.map((m) => `- ${mistakeLine(m, names.get(m.subject))}`).join("\n")}`);
  const items = [...new Map([...await chatOpenItems(app, chat, userId), ...await itemsFollowing(app, sourceId, userId)].map((i) => [i.id, i])).values()].slice(0, LIMITS.items);
  if (items.length) parts.push(`这个群已关联的开着的事项：\n${items.map((i) => `- ${i.id}「${truncate(i.title, 60)}」`).join("\n")}`);
  const findings = await lastFindings(app, { chat }, userId, LIMITS.findings, scope);
  if (findings.length) parts.push(`这个群最近的整理结果（新的在前）：\n${findings.map((f) => `- ${f.id} [${f.kind}] ${truncate(f.summary, 120)}${f.itemId ? `（事项 ${f.itemId}）` : ""}${f.topic ? `（话题「${truncate(f.topic, 30)}」）` : ""} ${f.refs.slice(0, 2).join(" ")}`).join("\n")}`);
  if (!parts.length) return "";
  return truncate(parts.join("\n"), LIMITS.perChat);
}

/** The block for an ingest task, or "" when none of its sources is a chat or a document an item follows. */
export async function ingestChatContext(app: App, sourceIds: string[], starts: Record<string, number | undefined>, opts: { userId: string; scope: string[] | null }): Promise<string> {
  const { userId } = opts;
  const blocks: string[] = [];
  let used = 0;
  for (const id of sourceIds) {
    const s = await one<{ uri: string; kind: string; title: string; deleted_at: string | null }>(app.db, "select uri, kind, title, deleted_at from sources where id = ?", id);
    if (!s || s.deleted_at) continue;
    const chat = s.kind === "chat" ? /^lark:(oc_[\w-]+)/.exec(s.uri)?.[1] : undefined;
    const followed = chat || s.kind === "chat" ? [] : (await itemsFollowing(app, id, userId)).slice(0, LIMITS.items);
    const text = chat ? await chatContext(app, id, chat, starts[id] ?? 1, userId, opts.scope)
      : followed.length ? `正在跟进这份材料的事项（新内容对上其中一件就带它的 item_id）：\n${followed.map((i) => `- ${i.id}「${truncate(i.title, 60)}」`).join("\n")}` : "";
    if (!text) continue;
    if (used + text.length > LIMITS.total) {
      blocks.push(`（还有群的背景没有列出，需要时用 read_profile / read_findings 读）`);
      break;
    }
    used += text.length;
    blocks.push(`### 材料 ${id}「${truncate(s.title, 40)}」\n${text}`);
  }
  return blocks.length ? `\n\n## 群的背景与在跟的事项（宿主按已有的整理结果、画像和事项列出，供判断这批材料；有疑问用 read_source 回材料）\n${blocks.join("\n\n")}` : "";
}
