import type { App } from "../../../core/app.ts";
import { one, run } from "../../../core/db.ts";
import { now, sha256, stableJson } from "../../../core/util.ts";
import type { AgentSpec } from "../prompt/specs.ts";
import type { runRole } from "../run/runner.ts";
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

/** A handover runs in this conversation's lane. Once it takes the backend session, a guest cannot
 * resume it and read what the rule's tools return. Keep the guest's turn count for the notice. */
export function takeGuestSession(app: App, threadId: string) {
  const [last] = personSessions(app, getThread(app, threadId));
  if (!last?.session) return;
  savePersonSession(app, threadId, { ...last, session: null });
  const [profileId, , , model, effort] = last.key.split("|");
  return { resumeSessionId: last.session, profileId, model: model || undefined, effort: effort || undefined };
}
