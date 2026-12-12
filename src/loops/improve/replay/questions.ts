import { attachmentText } from "../../../kernel/agent/run/attachments.ts";
import type { App } from "../../../core/app.ts";
import { allProfiles, type AgentProfile, type ReplayAxis } from "../../../core/config.ts";
import { modelFamily } from "../../../kernel/agent/backends/families.ts";
import { all, one } from "../../../core/db.ts";
import { userName } from "../../../core/users.ts";
import { json, truncate, localStamp } from "../../../core/util.ts";
import { backendAvailable } from "../../../kernel/agent/backends/availability.ts";
import { sourceOf } from "../../../kernel/agent/backends/capacity.ts";
import { normalizeModel } from "../../../kernel/agent/backends/models.ts";
import { resolveRunProfile } from "../../../kernel/agent/run/runner.ts";

/** Turns of the conversation before the question an arm is shown. */
export const CONTEXT_TURNS = 8;

export const AXIS_LABEL: Record<ReplayAxis, string> = {
  R1: "深检索（先列说法、scan 穷举）",
  R2: "加上相关和可访问的空间",
  R3: "交给研究档案",
  S1: "只看重点和仅检索的材料",
  S2: "连忽略的材料一起看",
  M1: "去掉原运行碰过的记忆",
  M2: "不带任何记忆",
  M3: "去掉存量整理写的经验",
  W1: "不看 Wiki 页面",
  W2: "先读 Wiki 页面",
  A1: "模型降一档",
  A2: "模型升一档",
  K1: "加挂一个候选技能",
};
export const VERDICT_LABEL: Record<string, string> = { win: "变体胜", loss: "基线胜", tie: "持平", void: "作废（泄题）", failed: "没跑完" };

// ------------------------------------------------------------------ the judge

export const JUDGE_NOT_CHOSEN = "先给 replay-judge 选模型：在 Agent 页打开内置角色 replay-judge 设置默认 AI；没选之前夜间复盘不运行。";

/** The AI the owner chose for replay-judge; nothing is assumed when there is no choice. */
export function judgeChoice(app: App, role: "replay-judge" | "eval-judge" = "replay-judge"): { chosen: boolean; profile?: AgentProfile; error?: string } {
  const agent = app.config.agents.roles[role];
  const byBackend = app.config.agents.roleModels[role] ?? {};
  if (!agent && !Object.values(byBackend).some((m) => m.model)) return { chosen: false };
  try {
    const profile = resolveRunProfile(app, { actor: { role } });
    if (!backendAvailable(profile, app.home)) return { chosen: true, profile, error: `${role} 选的后端 ${profile.id} 现在不可用` };
    return { chosen: true, profile };
  } catch (e) {
    return { chosen: true, error: (e as Error).message };
  }
}

// The maker when the name is a known one (families.ts, shared with code review); else the name's first word, so two unknown models of one line still count as the same.
const family = (p: { id: string; model?: string | null }) => modelFamily({ profile: p.id, model: p.model }) ?? normalizeModel(p.model ?? "").split(/[-.\d]/).find(Boolean) ?? "";
/** Judge and arm on the same backend account or model family: allowed, but the owner is told (a model favours its own style). */
export function sameFamily(app: App, a: AgentProfile, b: { id: string; model?: string | null }) {
  const pb = allProfiles(app.config).find((p) => p.id === b.id);
  if (a.id === b.id) return true;
  if (pb && sourceOf(a) === sourceOf(pb)) return true;
  const fa = family(a);
  return !!fa && fa === family(b);
}

// ------------------------------------------------------------------ questions

export type RunRow = { id: string; kind: string; space_id: string | null; status: string; input: string; output: string; ai: string | null; error: string | null; created_at: string; started_at: string | null; finished_at: string | null };
export type Question = {
  run: RunRow;
  kind: "ask" | "agent";
  spec: string | null;
  spaceId: string;
  asOf: string;
  question: string;
  asker?: string;
  answer: string;
  answerAt?: string;
  /** Earlier turns answered by this configuration, never the original answers. */
  dialogue?: string;
  /** The conversation before the question (ask runs). */
  context: string;
  conversationId: string | null;
  /** What the owner did afterwards: the next words, emoji. */
  reaction: { said?: string; emoji: string[] };
};

/** A past run as a question to replay; null when it is not one (a wake-up, a coordination turn, a group batch…). */
export function questionOf(app: App, r: RunRow): Question | null {
  const input = json<Record<string, any>>(r.input, {});
  const output = json<Record<string, any>>(r.output, {});
  if (input.coordinate || input.wake || input.handoff || input.consultOf !== undefined || input.silent || input.meeting) return null;
  const emoji = all<{ emoji: string }>(app.db, "select emoji from feedback where run_id = ? and removed_at is null and on_bot = 1 and actor_kind != 'bot'", r.id).map((x) => x.emoji);
  if (r.kind === "ask") {
    const ids: string[] = input.messageIds ?? (input.messageId ? [input.messageId] : []);
    if (!ids.length || !input.conversationId) return null;
    type Message = { role: string; text: string; meta: string; created_at: string };
    const userMessage = (m: Message) => {
      const meta = json<Record<string, unknown>>(m.meta, {});
      return m.role === "user" && !meta.wake && !meta.command && !meta.itemStepApproval && typeof meta.speaker !== "string";
    };
    const speaker = (m: Message) => {
      const meta = json<Record<string, unknown>>(m.meta, {});
      if (meta.wake) return "唤醒";
      if (m.role !== "user") return "助理";
      return (typeof meta.asker === "string" && meta.asker) || (typeof meta.speaker === "string" && meta.speaker) || userName(app, typeof meta.userId === "string" ? meta.userId : null);
    };
    const textOf = (m: Message) => m.text + attachmentText(app, json<Record<string, unknown>>(m.meta, {}).attachments).replace("本人随消息", "随消息");
    const initial = all<Message>(app.db, "select role, text, meta, created_at from messages where conversation_id = ? and id in (select value from json_each(?)) order by created_at, rowid", input.conversationId, JSON.stringify(ids));
    if (!initial.length || !initial.every(userMessage)) return null;
    const steered = Array.isArray(output.steered) ? output.steered : [];
    const msgs = steered.length ? all<Message>(app.db, "select role, text, meta, created_at from messages where conversation_id = ? and id in (select value from json_each(?)) order by created_at, rowid", input.conversationId, JSON.stringify([...ids, ...steered])).filter(userMessage) : initial;
    const asOf = msgs[0].created_at;
    const before = all<Message>(
      app.db,
      "select role, text, meta, created_at from messages where conversation_id = ? and created_at < ? and json_extract(meta, '$.command') is null order by created_at desc, rowid desc limit ?",
      input.conversationId, asOf, CONTEXT_TURNS * 2,
    );
    const context: string[] = [];
    let left = 32_000;
    for (const m of before) {
      const label = `${speaker(m)}（${localStamp(m.created_at, app.config.timezone)}）：`;
      const text = textOf(m);
      if (left <= label.length + 1) break;
      context.unshift(label + truncate(text, left - label.length - 1));
      left -= context[0].length + 1;
    }
    const reply = one<{ text: string; created_at: string }>(app.db, "select text, created_at from messages where run_id = ? and conversation_id = ? and role = 'assistant' and coalesce(json_extract(meta, '$.interim'), 0) = 0 order by created_at desc, rowid desc limit 1", r.id, input.conversationId);
    const answer = String(output.answer ?? reply?.text ?? "");
    const answerAt = reply?.created_at ?? r.finished_at ?? undefined;
    const after = answerAt ? one<{ text: string; role: string }>(app.db, `select text, role from messages where conversation_id = ? and created_at >= ? and created_at < ?
      and json_extract(meta, '$.command') is null and json_extract(meta, '$.wake') is null and run_id is not ? and id not in (select value from json_each(?))
      and ((role = 'assistant' and coalesce(json_extract(meta, '$.interim'), 0) = 0) or (role = 'user' and coalesce(json_extract(meta, '$.userId'), 'owner') = 'owner'
        and json_extract(meta, '$.asker') is null and json_extract(meta, '$.speaker') is null and json_extract(meta, '$.itemStepApproval') is null))
      order by created_at, rowid limit 1`, input.conversationId, answerAt, new Date(Date.parse(answerAt) + 6 * 3600_000).toISOString(), r.id, JSON.stringify([...ids, ...steered])) : undefined;
    const asker = speaker(msgs[0]);
    const mixed = msgs.some((m) => speaker(m) !== asker);
    return {
      run: r, kind: "ask", spec: null, spaceId: r.space_id ?? "personal", asOf, asker,
      question: msgs.map((m) => mixed ? `${speaker(m)}：${textOf(m)}` : textOf(m)).join("\n"), answer, answerAt, conversationId: input.conversationId,
      context: context.join("\n"), reaction: { said: after?.role === "user" ? after.text : undefined, emoji },
    };
  }
  if (r.kind === "agent") {
    if (!input.spec || input.spec === "assistant" || typeof input.task !== "string") return null;
    return { run: r, kind: "agent", spec: input.spec, spaceId: r.space_id ?? "personal", asOf: r.created_at, question: input.task, answer: String(output.answer ?? ""), context: "", conversationId: input.threadId ?? null, reaction: { emoji } };
  }
  return null;
}

/** How long a kind of run usually takes (p75 of the last 14 days, at least 8 runs). */
export function p75(app: App, kind: string): number | null {
  const ms = all<{ ms: number }>(app.db, "select (julianday(finished_at) - julianday(started_at)) * 86400000 ms from runs where kind = ? and status = 'done' and started_at is not null and finished_at > ?", kind, new Date(Date.now() - 14 * 86400_000).toISOString()).map((r) => r.ms).sort((a, b) => a - b);
  return ms.length >= 8 ? ms[Math.floor(ms.length * 0.75)] : null;
}

export type AI = { profile: string; model?: string; effort?: string };
