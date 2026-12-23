import type { App } from "../../../core/app.ts";
import { one, run } from "../../../core/db.ts";
import { HttpError, now, sha256, stableJson, truncate } from "../../../core/util.ts";
import type { AgentSpec } from "../prompt/specs.ts";
import { callList } from "../run/run-calls.ts";
import { runRole } from "../run/runner.ts";
import { replyOf } from "../types.ts";
import { sessionForTurn } from "./live.ts";
import { personSessions, savePersonSession } from "./person-sessions.ts";
import { chatSettings, getThread } from "./threads.ts";

/**
 * A topic group has one guest conversation per topic. The notice is said once for the group: another
 * topic of the same group and profile that already answered, and has not gone idle, has said it.
 */
function noticedInChat(app: App, threadId: string) {
  const own = one<{ channel: string; external_id: string }>(app.db, "select channel, external_id from conversations where id = ?", threadId)!;
  const chat = own.external_id.split("#")[0];
  const idleHours = chatSettings(app, own.channel, chat.slice(chat.lastIndexOf(":") + 1)).idleHours ?? app.config.sessions.idleHours;
  const since = idleHours > 0 ? new Date(Date.now() - idleHours * 3_600_000).toISOString() : "";
  return !!one(app.db, `select 1 from conversations where channel = ? and id <> ? and status = 'active' and agent_turns > 0
    and updated_at > ? and (external_id = ? or substr(external_id, 1, ?) = ?) limit 1`,
    own.channel, threadId, since, chat, chat.length + 1, chat + "#");
}

/** The guest run holds the question and reply. Only backend continuity belongs in the conversation. */
export function guestSession(app: App, threadId: string, senderId: string, userId: string, spec: AgentSpec, spaces: string[]) {
  const thread = getThread(app, threadId);
  const space = spaces[0];
  const { person, mine, maxTurns } = sessionForTurn(app, thread, senderId, userId, space);
  // The backend remembers earlier instructions and tool results, including materials no longer granted.
  const scope = sha256(stableJson([spec, spaces]));
  const [profileId, , , model, effort] = mine?.key.split("|") ?? [];
  const resumeSessionId = mine?.session && mine.turns < maxTurns && mine.key.endsWith(`|${scope}`) ? mine.session : undefined;
  return {
    first: thread.agentTurns === 0 && (spec.guest?.noticeEvery === "topic" || !noticedInChat(app, threadId)),
    resume: { persistSession: !!person, ...(resumeSessionId && { resumeSessionId, profileId, model: model || undefined, effort: effort || undefined }) },
    save({ ai, sessionId }: Pick<Awaited<ReturnType<typeof runRole>>, "ai" | "sessionId">) {
      const turns = resumeSessionId && sessionId === resumeSessionId ? mine!.turns + 1 : 1;
      if (person) {
        const key = [ai.profile, spec.name, spec.cwd, ai.model, ai.effort, person, scope].join("|");
        savePersonSession(app, threadId, { person, key, cwd: spec.cwd ?? null, session: sessionId ?? null, turns, state: { space } });
      }
      run(app.db, "update conversations set updated_at = ?, agent_turns = ? where id = ?", now(), turns, threadId);
    },
  };
}

const FINISH = "上一轮查到一半就停了，群里还没有看到答复。接着做：还缺关键的一步就查完，不缺就不再查。然后写出完整的答复，只写给提问的人看的内容。";
/**
 * 访客看到的只有最后那段答复。有的模型查到一半就结束这一轮，或者把工具调用当文字写出来：在同一个会话里让它接着写完。
 * 还是没有就算没答成，不把半截话发出去。
 */
export async function runGuestAnswer(app: App, input: Parameters<typeof runRole>[1]) {
  let r = await runRole(app, input);
  for (let again = 0; again < 2 && r.unfinished && r.sessionId && input.persistSession; again++) {
    input.onEvent?.({ type: "status", text: "没有写出答复就停了：在同一会话里让它接着写完" });
    r = await runRole(app, { ...input, task: FINISH, resumeSessionId: r.sessionId, profileId: r.ai.profile, model: r.ai.model, effort: r.ai.effort });
  }
  if (r.unfinished || !replyOf(r).trim()) throw new HttpError(502, "AI 没有写出答复就停了");
  return r;
}

/** One guest exchange for whoever takes over: the question, the names and outcomes of its queries, the answer.
 * Never a query's arguments, stdout or tool results. */
export function guestTurnText(app: App, turn: { id: string; input: string; output: string }, answerMax = 800) {
  const { guestSpec, senderName, text } = JSON.parse(turn.input);
  const { verdict, answer } = JSON.parse(turn.output);
  const calls = callList(app, turn.id).map(call => {
    const command = call.name === "run_protected_command" && (call.args as { command?: string })?.command;
    const name = (command || call.name).split(/\s/)[0];
    return `${name}（${call.isError || call.code ? "失败" : "完成"}）`;
  });
  return [
    `${truncate(senderName, 60)} 问：${truncate(text, 500)}`,
    calls.length ? `查询：${truncate(calls.join("、"), 300)}` : "",
    answer ? `${guestSpec} 回答：${truncate(answer, answerMax)}`
      : verdict === "refuse" ? "门卫已拒绝" : verdict === "ignore" ? "门卫已忽略" : `${guestSpec} 尚未回答`,
  ].filter(Boolean).join("\n");
}

/** A handover runs in this conversation's lane. Once it takes the backend session, a guest cannot
 * resume it and read what the rule's tools return. Keep the guest's turn count for the notice. */
export function takeGuestSession(app: App, threadId: string) {
  const [last] = personSessions(app, getThread(app, threadId));
  if (!last?.session) return;
  savePersonSession(app, threadId, { ...last, session: null });
  const [profileId, , , model, effort] = last.key.split("|");
  return { resumeSessionId: last.session, profileId, model: model || undefined, effort: effort || undefined };
}
