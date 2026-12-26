import { seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { getRun, type Run } from "../run/runs.ts";
import { truncate } from "../../../core/util.ts";
import type { FirstLookInput, LookMessage, Outcome } from "./first-look.ts";
import { lookParts, type ProbeResult } from "./first-look.ts";

export function splitFirstLookText(text: string): { lead: string; more?: string } {
  if (text.length <= 120 || /[\r\n]/.test(text) || /^\s*[-*+]\s/.test(text)) return { lead: text };
  const end = text.search(/[。；]/) + 1;
  const more = end ? text.slice(end).trimStart() : "";
  return more ? { lead: text.slice(0, end), more } : { lead: text };
}

/** Grounds written as one long paragraph: one sentence per line on the card, so it reads as a list. */
export function evidenceLines(text: string) {
  const t = text.trim();
  if (t.length <= 80 || /[\r\n]/.test(t)) return t;
  const parts = t.split(/(?<=[。；])/).map((part) => part.trim()).filter(Boolean);
  return parts.length > 1 ? parts.map((part) => `- ${part}`).join("\n") : t;
}

export const OWNER_CONTINUED = "本人要求接着查";
const OUTCOME_TEXT: Record<string, string> = { answered: "答完了", escalate: "要接着查", owner: "要本人定", quiet: "不用处理" };

type ProbeSummary = Pick<ProbeResult, "name" | "ok" | "skipped" | "ms" | "timedOut" | "runId">;

/** What a first look found, line by line: its words, grounds, what was left to check, the probes' output. */
async function lookFindings(app: App, look: Run, input: FirstLookInput): Promise<string[]> {
  const outcome = (look.output.firstLookResult ?? look.output.firstLook) as Partial<Outcome> | undefined;
  const text = outcome?.text ?? look.output.answer;
  const saved = (look.output.stages as { probes?: { results?: ProbeSummary[] } } | undefined)?.probes?.results ?? [];
  const results: ProbeResult[] = [];
  let missing = input.probes.some((name) => !saved.some((result) => result.name === name));
  for (const result of saved) {
    const raw = result.runId ? await one<{ output: string | null }>(app.db, "select output from runs where kind = 'probe' and parent_id = ? and id = ?", look.id, result.runId) : undefined;
    const output = JSON.parse(raw?.output ?? "{}") as { stdout?: string; stderr?: string };
    const probeText = result.ok ? output.stdout : output.stderr || output.stdout;
    if (result.skipped || typeof probeText === "string") results.push({ ...result, description: "", direct: false, output: probeText?.trim() ?? "" });
    else missing = true;
  }
  return [
    typeof text === "string" && text ? `帮你回复的结论：\n${text}` : `帮你回复的结论见运行 ${look.id}`,
    outcome?.evidence ? `依据：\n${outcome.evidence}` : "",
    outcome?.next ? `还要查：${outcome.next}` : "",
    outcome?.reason ? `帮你回复的说明：${outcome.reason}` : "",
    results.length ? `预查结果：\n${lookParts().probesText(results, 2500)}` : "",
    missing ? `预查结果见帮你回复运行 ${look.id}` : "",
  ];
}

/** The last deep run a first look handed on that ended with words: its id and what it said. */
export async function deepAnswerOf(app: App, look: Run): Promise<{ runId: string; answer: string } | null> {
  const id = (look.output.deep as { runId?: string } | undefined)?.runId;
  if (!id) return null;
  const row = await one<{ status: string; output: string | null }>(app.db, "select status, output from runs where id = ?", id);
  if (row?.status !== "done") return null;
  const answer = (JSON.parse(row.output ?? "{}") as { answer?: unknown }).answer;
  return typeof answer === "string" && answer.trim() ? { runId: id, answer: answer.trim() } : null;
}

/**
 * The deep run's task when the owner asks for more from a first-look card: what the first look (and a
 * deep run before, if any) found, and the direction the owner wrote on the card, if any.
 */
export async function continuedMaterial(app: App, look: Run, input: FirstLookInput, messages: LookMessage[], direction = ""): Promise<string> {
  const before = await deepAnswerOf(app, look);
  return [
    direction
      ? `${OWNER_CONTINUED}：本人看了帮你回复的结论，在卡片上写了要查的方向：\n${direction}\n\n照这个方向查；下面已经查到的不用重查，在它的基础上补。`
      : `${OWNER_CONTINUED}：本人看了帮你回复的结论，请继续核对和补查。`,
    input.listen ? `要接着查的原消息：\n${messages.map((message) => `- ${message.sender}（飞书消息 ${message.id}）：${truncate(message.text, 1500)}`).join("\n")}` : "",
    ...await lookFindings(app, look, input),
    before ? `上一轮接着查（运行 ${before.runId}）的结论：\n${truncate(before.answer, 3000)}` : "",
  ].filter(Boolean).join("\n\n");
}

/**
 * Someone @-s the bot about messages a first look already looked at (the topic's root, a quoted
 * message, the topic's other messages): what that look and its deep run found, so the turn builds on
 * them instead of starting over. Only the looks done for this person (what they found is theirs); of
 * the last week, newest first, at most three.
 */
export async function earlierLooksContext(app: App, chatId: string, messageIds: string[], userId: string): Promise<string> {
  const ids = [...new Set(messageIds.filter(Boolean))].slice(0, 30);
  if (!chatId || !ids.length) return "";
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const rows = await all<{ id: string; input: string }>(app.db, "select id, input from runs where kind = 'first-look' and status = 'done' and created_at >= ? and input like ? order by created_at desc limit 200", since, `%${chatId}%`);
  const looks = rows.filter((row) => {
    const input = JSON.parse(row.input) as FirstLookInput;
    return input.chat?.id === chatId && input.userId === userId && input.messages.some((message) => ids.includes(message.id));
  }).slice(0, 3);
  const parts = await seqMap(looks, async ({ id }) => {
    const look = await getRun(app, id);
    const input = look.input as unknown as FirstLookInput;
    const deep = await deepAnswerOf(app, look);
    const when = new Date(look.createdAt).toLocaleString("zh-CN", { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: app.config.timezone });
    return [`### 帮你回复 ${when}（运行 ${look.id}，结果：${OUTCOME_TEXT[String(look.output.outcome)] ?? String(look.output.outcome ?? "?")}）`, ...await lookFindings(app, look, input), deep ? `接着查（运行 ${deep.runId}）的结论：\n${truncate(deep.answer, 3000)}` : ""].filter(Boolean).join("\n\n");
  });
  return parts.length ? `## 这件事之前已经查过的\n\n帮你回复（和它交出去接着查的）已经看过这里的消息。先读下面查到的，在这个基础上补齐还没查的；结论有变化时说明哪里变了，不要从头再查一遍。\n\n${parts.join("\n\n")}` : "";
}
