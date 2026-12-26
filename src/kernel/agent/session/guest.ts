import type { App } from "../../../core/app.ts";
import { one, run, withinTx } from "../../../core/db.ts";
import { now, sha256, stableJson, truncate } from "../../../core/util.ts";
import type { AgentSpec } from "../prompt/specs.ts";
import { callList } from "../run/run-calls.ts";
import type { runRole } from "../run/runner.ts";
import { sessionForTurn } from "./live.ts";
import { personSessions, savePersonSession } from "./person-sessions.ts";
import { chatSettings, getThread } from "./threads.ts";

/**
 * A topic group has one guest conversation per topic. The notice is said once for the group: another
 * topic of the same group and profile that already answered, and has not gone idle, has said it.
 */
async function noticedInChat(app: App, threadId: string) {
  const own = (await one<{ channel: string; external_id: string }>(app.db, "select channel, external_id from conversations where id = ?", threadId))!;
  const chat = own.external_id.split("#")[0];
  const idleHours = (await chatSettings(app, own.channel, chat.slice(chat.lastIndexOf(":") + 1))).idleHours ?? app.config.sessions.idleHours;
  const since = idleHours > 0 ? new Date(Date.now() - idleHours * 3_600_000).toISOString() : "";
  return !!await one(app.db, `select 1 from conversations where channel = ? and id <> ? and status = 'active' and agent_turns > 0
    and updated_at > ? and (external_id = ? or substr(external_id, 1, ?) = ?) limit 1`,
    own.channel, threadId, since, chat, chat.length + 1, chat + "#");
}

/** The guest run holds the question and reply. Only backend continuity belongs in the conversation. */
export async function guestSession(app: App, threadId: string, senderId: string, userId: string, spec: AgentSpec, spaces: string[]) {
  const thread = await getThread(app, threadId);
  const space = spaces[0];
  const { person, mine, maxTurns } = await sessionForTurn(app, thread, senderId, userId, space);
  // The backend remembers earlier instructions and tool results, including materials no longer granted.
  const scope = sha256(stableJson([spec, spaces]));
  const [profileId, , , model, effort] = mine?.key.split("|") ?? [];
  const resumeSessionId = mine?.session && mine.turns < maxTurns && mine.key.endsWith(`|${scope}`) ? mine.session : undefined;
  return {
    first: thread.agentTurns === 0 && (spec.guest?.noticeEvery === "topic" || !await noticedInChat(app, threadId)),
    resume: { persistSession: !!person, ...(resumeSessionId && { resumeSessionId, profileId, model: model || undefined, effort: effort || undefined }) },
    async save({ ai, sessionId }: Pick<Awaited<ReturnType<typeof runRole>>, "ai" | "sessionId">) {
      const turns = resumeSessionId && sessionId === resumeSessionId ? mine!.turns + 1 : 1;
      if (person) {
        const key = [ai.profile, spec.name, spec.cwd, ai.model, ai.effort, person, scope].join("|");
        await savePersonSession(app, threadId, { person, key, cwd: spec.cwd ?? null, session: sessionId ?? null, turns, state: { space } });
      }
      await run(app.db, "update conversations set updated_at = ?, agent_turns = ? where id = ?", now(), turns, threadId);
    },
  };
}

/** 查数的小助手先查到的数据（src/kernel/agent/session/guest-answer.ts）发出去时，前面写的话。 */
export const FACTS_FIRST = "先放查到的数据，原因还在看：";
/** 数据已经发出去、答复最后没写出来：说一声，不让人一直等着。 */
export const NO_CAUSE = "原因这次没查出来，要请人接着看。";

/** One guest exchange for whoever takes over: the question, the names and outcomes of its queries, the answer.
 * Never a query's arguments, stdout or tool results. */
export async function guestTurnText(app: App, turn: { id: string; input: string; output: string }, answerMax = 800) {
  const { guestSpec, senderName, text } = JSON.parse(turn.input);
  const { verdict, answer } = JSON.parse(turn.output);
  const calls = (await callList(app, turn.id)).map(call => {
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
export async function takeGuestSession(app: App, threadId: string) {
  return withinTx(app.db, async () => {
    const [last] = await personSessions(app, await getThread(app, threadId));
    if (!last?.session) return;
    await savePersonSession(app, threadId, { ...last, session: null });
    const [profileId, , , model, effort] = last.key.split("|");
    return { resumeSessionId: last.session, profileId, model: model || undefined, effort: effort || undefined };
  });
}
